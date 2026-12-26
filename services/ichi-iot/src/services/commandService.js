import { createHash, randomUUID } from "node:crypto";
import { ichiDeviceIdPattern } from "../mqtt/deviceTopics.js";
import { HttpError } from "../utils/httpError.js";
import { logger } from "../utils/logger.js";
import { writeDeviceState } from "./deviceStateWriter.js";
import { validateVirtualPinValue } from "./virtualPinService.js";
import { publishDeviceEvent, realtimeCommand } from "./deviceEvents.js";
import { publicStateFields } from "./telemetryReadService.js";

const durable = { writeConcern: { w: "majority" } };
const active = { $in: ["pending", "sent"] };
const publicFields = [
  "commandId",
  "deviceId",
  "virtualPin",
  "value",
  "actualValue",
  "status",
  "attempts",
  "createdAt",
  "updatedAt",
  "sentAt",
  "acknowledgedAt",
  "error",
  "expiresAt",
];

function serialize(command) {
  const result = Object.fromEntries(
    publicFields.map((key) => [key, command[key]]),
  );
  if (result.status === "queued") result.status = "pending";
  result.attempts ??= 0;
  return result;
}

function authorizationVersion(device) {
  if (!device?.tokenHash || device.mqttRevocationPending || device.mqttPaused) return null;
  return createHash("sha256").update(device.tokenHash).digest("hex");
}

export function createCommandService(
  { Command, Device, Datastream, DeviceState },
  deviceAuth,
  limits,
  publisher,
  mqttReady,
  events,
) {
  let timer;
  let running;
  let lastWarning = 0;
  const deliveries = new Set();

  function publishCommand(command, event = "device:command") {
    if (command && events)
      publishDeviceEvent(
        events,
        event,
        command.deviceId,
        realtimeCommand(serialize(command)),
      );
  }

  function deviceQuery(deviceId) {
    return Device.findOne({ deviceId, deletedAt: null })
      .select("ownerId mqttPaused +tokenHash +mqttRevocationPending")
      .read("primary")
      .lean();
  }

  async function owned(ownerId, deviceId) {
    const device = await deviceQuery(deviceId);
    if (!device || String(device.ownerId) !== ownerId)
      throw new HttpError(404, "Device not found.");
    return device;
  }

  function findStream({ deviceId, virtualPin, datastreamId }) {
    return Datastream.findOne({
      deviceId,
      virtualPin,
      deletedAt: null,
      ...(datastreamId && { _id: datastreamId }),
    })
      .read("primary")
      .lean();
  }

  async function stillAuthorized(command) {
    return Boolean(
      command.authorizationVersion &&
      command.authorizationVersion ===
        authorizationVersion(await deviceQuery(command.deviceId)),
    );
  }

  async function completeState(command) {
    const identity = {
      deviceId: command.deviceId,
      virtualPin: command.virtualPin,
    };
    let state;
    if (await stillAuthorized(command)) {
      const stream = await findStream(command);
      if (
        stream &&
        !validateVirtualPinValue(stream, command.actualValue, "output")
      ) {
        await writeDeviceState(DeviceState, identity, {
          value: command.actualValue,
          timestamp: command.acknowledgedAt,
          receivedAt: command.acknowledgedAt,
          deviceTimestamp: null,
          messageId: command.commandId,
        });
        if (events)
          state = await DeviceState.findOne({
            ...identity,
            messageId: command.commandId,
            timestamp: command.acknowledgedAt,
          })
            .select(publicStateFields)
            .lean();
      }
    }
    await Command.updateOne(
      { _id: command._id, statePending: true },
      { $unset: { statePending: 1 } },
      { ...durable, timestamps: false },
    );
    if (state)
      publishDeviceEvent(events, "device:state", command.deviceId, {
        states: [state],
      });
  }

  function finish(query, fields) {
    return Command.findOneAndUpdate(
      query,
      { $set: fields, $unset: { nextAttemptAt: 1 } },
      { ...durable, returnDocument: "after" },
    ).lean();
  }

  function send(handle, command) {
    return handle.send(command.deviceId, {
      commandId: command.commandId,
      virtualPin: command.virtualPin,
      value: command.value,
      expiresAt: command.expiresAt.toISOString(),
    });
  }

  async function recordDelivery(command, delivery) {
    if (!(await delivery)) return;
    const now = new Date();
    const sent = await Command.findOneAndUpdate(
      { _id: command._id, status: "pending", expiresAt: { $gt: now } },
      { $set: { status: "sent", sentAt: now } },
      { ...durable, returnDocument: "after" },
    ).lean();
    publishCommand(sent);
  }

  async function dispatch(candidate) {
    if (!mqttReady()) return;
    const handle = await publisher.open(candidate.expiresAt).catch(() => null);
    if (!handle) return;
    try {
      const submitted = await deviceAuth.withLock(
        candidate.deviceId,
        async () => {
          if (!mqttReady()) return;
          const query = {
            _id: candidate._id,
            status: active,
            nextAttemptAt: { $lte: new Date() },
            expiresAt: { $gt: new Date() },
            attempts: { $lt: limits.maxAttempts },
          };
          const command = await Command.findOne(query)
            .select("+authorizationVersion +datastreamId")
            .read("primary")
            .lean();
          if (!command) return;
          const authorized = await stillAuthorized(command);
          const stream = authorized && (await findStream(command));
          if (
            !stream ||
            validateVirtualPinValue(stream, command.value, "output")
          ) {
            publishCommand(
              await finish(query, {
                status: "failed",
                error: authorized
                  ? "Datastream changed."
                  : "Device authorization changed.",
              }),
            );
            return;
          }

          const now = Date.now();
          const attempted = await Command.updateOne(
            { ...query, expiresAt: { $gt: new Date(now) } },
            {
              $inc: { attempts: 1 },
              $set: { nextAttemptAt: new Date(now + limits.retryMs) },
            },
            durable,
          );
          if (
            !attempted.modifiedCount ||
            !mqttReady() ||
            Date.now() >= command.expiresAt
          )
            return;
          // Publish while the credential lock is held. Release it before waiting
          // for PUBACK so an execution ACK can arrive first.
          return { delivery: send(handle, command) };
        },
      );

      if (submitted) await recordDelivery(candidate, submitted.delivery);
    } finally {
      await handle.close();
    }
  }

  function ignoreBusy(error) {
    if (!(error instanceof HttpError) || error.status !== 409) throw error;
  }

  async function tick() {
    const now = new Date();
    const overdue = {
      status: { $in: ["queued", "pending", "sent"] },
      expiresAt: { $lte: now },
    };
    const expired = await Command.find(overdue)
      .sort({ expiresAt: 1 })
      .select("_id")
      .limit(32)
      .lean();
    for (const { _id } of expired) {
      publishCommand(
        await finish(
          { ...overdue, _id },
          {
            status: "expired",
            error: "Execution ACK timed out.",
          },
        ),
      );
    }

    const repair = await Command.find({ statePending: true })
      .select("+authorizationVersion +datastreamId")
      .limit(16)
      .read("primary")
      .lean();
    for (const command of repair) {
      await deviceAuth
        .withLock(command.deviceId, () => completeState(command))
        .catch(ignoreBusy);
    }
    if (!mqttReady()) return;

    const due = await Command.find({
      status: active,
      nextAttemptAt: { $lte: now },
      expiresAt: { $gt: now },
      attempts: { $lt: limits.maxAttempts },
    })
      .sort({ nextAttemptAt: 1 })
      .limit(8)
      .read("primary")
      .lean();
    const results = await Promise.allSettled(
      due.map((command) => dispatch(command).catch(ignoreBusy)),
    );
    const failure = results.find(({ status }) => status === "rejected");
    if (failure) throw failure.reason;
  }

  return {
    async create(ownerId, deviceId, input) {
      await owned(ownerId, deviceId);
      return deviceAuth.withLock(deviceId, async () => {
        const version = authorizationVersion(await owned(ownerId, deviceId));
        if (!version || !ichiDeviceIdPattern.test(deviceId)) {
          throw new HttpError(409, "Device is not authorized for MQTT.");
        }
        const stream = await findStream({
          deviceId,
          virtualPin: input.virtualPin,
        });
        if (!stream) throw new HttpError(404, "Datastream not found.");
        const issue = validateVirtualPinValue(stream, input.value, "output");
        if (issue) throw new HttpError(400, issue);
        const now = Date.now();
        const expiresAt =
          input.expiresAt ?? new Date(now + (input.ttlMs ?? limits.ttlMs));
        if (expiresAt.getTime() <= now || expiresAt.getTime() > now + 120000)
          throw new HttpError(
            400,
            "Command expiry must be within the next 120 seconds.",
          );
        const recent = await Command.countDocuments({
          deviceId,
          createdAt: { $gte: new Date(now - 60000) },
        }).read("primary");
        if (recent >= limits.perMinute)
          throw new HttpError(429, "Device command rate limit exceeded.");

        const command = new Command({
          commandId: randomUUID(),
          deviceId,
          virtualPin: input.virtualPin,
          value: input.value,
          expiresAt,
          nextAttemptAt: new Date(now),
          authorizationVersion: version,
          datastreamId: stream._id,
        });
        // The device lock already protects the validated token and stream.
        // Reserve the first attempt in the initial insert, before publishing.
        const handle = mqttReady() ? await publisher.open(expiresAt).catch(() => null) : null;
        if (handle) {
          command.attempts = 1;
          command.nextAttemptAt = new Date(Date.now() + limits.retryMs);
        }
        try {
          await command.save(durable);
          publishCommand(command);
          if (handle) {
            const delivery = recordDelivery(command, send(handle, command))
              .finally(() => handle.close())
              .catch(() => logger.warn("Ichi command delivery awaits retry"))
              .finally(() => deliveries.delete(delivery));
            deliveries.add(delivery);
          }
        } catch (error) {
          if (handle) await handle.close();
          throw error;
        }
        return serialize(command);
      });
    },

    async list(
      ownerId,
      deviceId,
      { virtualPin, status, from, to, offset, limit },
    ) {
      await owned(ownerId, deviceId);
      const query = { deviceId };
      if (virtualPin) query.virtualPin = virtualPin;
      if (status)
        query.status =
          status === "pending" ? { $in: ["pending", "queued"] } : status;
      if (from || to)
        query.createdAt = {
          ...(from && { $gte: from }),
          ...(to && { $lte: to }),
        };
      const rows = await Command.find(query)
        .sort({ createdAt: -1, _id: -1 })
        .skip(offset)
        .limit(limit + 1)
        .lean();
      return {
        data: rows.slice(0, limit).map(serialize),
        pagination: { offset, limit, hasMore: rows.length > limit },
      };
    },

    async get(ownerId, deviceId, commandId) {
      await owned(ownerId, deviceId);
      const command = await Command.findOne({ deviceId, commandId }).lean();
      if (!command) throw new HttpError(404, "Command not found.");
      return serialize(command);
    },

    async acknowledge(deviceId, ack) {
      const command = await Command.findOne({
        deviceId,
        commandId: ack.commandId,
      })
        .select("+authorizationVersion +statePending +datastreamId")
        .read("primary")
        .lean();
      if (!command || (ack.virtualPin && ack.virtualPin !== command.virtualPin))
        return;
      if (
        !command.statePending &&
        (!["pending", "sent"].includes(command.status) || !command.attempts)
      )
        return;

      await deviceAuth.withLock(deviceId, async () => {
        if (!(await stillAuthorized(command))) return;
        if (command.statePending) {
          await completeState(command);
          return;
        }
        const stream = await findStream(command);
        if (!stream || validateVirtualPinValue(stream, command.value, "output"))
          return;
        const success = ack.status === "acknowledged";
        if (success && validateVirtualPinValue(stream, ack.value, "output"))
          return;

        const now = new Date();
        const updated = await finish(
          { _id: command._id, status: active, expiresAt: { $gt: now } },
          success
            ? {
                status: ack.status,
                actualValue: ack.value,
                acknowledgedAt: now,
                statePending: true,
              }
            : { status: ack.status, error: ack.error },
        );
        publishCommand(updated);
        publishCommand(updated, "device:ack");
        if (success && updated) await completeState({ ...command, ...updated });
      });
    },

    start() {
      if (timer) return;
      timer = setInterval(() => {
        running ??= tick()
          .catch(() => {
            if (Date.now() - lastWarning < 10000) return;
            lastWarning = Date.now();
            logger.warn("Ichi command processing is temporarily unavailable");
          })
          .finally(() => {
            running = undefined;
          });
      }, 200);
      timer.unref();
    },

    async stop() {
      clearInterval(timer);
      timer = undefined;
      await running;
      await Promise.all(deliveries);
    },
  };
}

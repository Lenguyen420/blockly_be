import { presenceCredentialVersion } from "../mqtt/presenceProtocol.js";
import { logger } from "../utils/logger.js";
import { publishPresenceChange } from "./presenceEvents.js";

const durable = { writeConcern: { w: "majority" }, timestamps: false };
const maximumClockLeadMs = 5000;
const batchSize = 100;

export const clearedPresence = {
  presenceSessionId: 1,
  presenceStartedAt: 1,
  presenceSequence: 1,
  presenceSignalAt: 1,
  presenceClosed: 1,
  presenceExpiresAt: 1,
};

export function createPresenceService(
  Device,
  locks,
  { intervalMs, timeoutMs },
  events,
) {
  const telemetryWriteIntervalMs = Math.min(5000, Math.floor(intervalMs / 4));
  let timer;
  let running;
  let lastWarning = 0;

  function authorized(deviceId) {
    return {
      deviceId,
      deletedAt: null,
      tokenHash: { $type: "string" },
      mqttRevocationPending: { $ne: true },
      mqttPaused: { $ne: true },
    };
  }

  async function ingest(deviceId, packet) {
    const receivedAt = new Date();
    const online = packet.status !== "offline";
    if (packet.startedAt.getTime() - receivedAt.getTime() > maximumClockLeadMs)
      return;
    const expiresAt =
      online &&
      new Date(
        Math.min(packet.sentAt.getTime(), receivedAt.getTime()) + timeoutMs,
      );
    if (
      online &&
      (packet.sentAt < packet.startedAt ||
        packet.sentAt.getTime() - receivedAt.getTime() > maximumClockLeadMs ||
        expiresAt <= receivedAt)
    )
      return;

    return locks.withLock(deviceId, async () => {
      const identity = authorized(deviceId);
      const previous = await Device.findOne(identity)
        .select(
          "deviceId ownerId status lastSeen +tokenHash +presenceStartedAt +presenceSessionId +presenceSequence +presenceSignalAt +presenceClosed",
        )
        .read("primary")
        .lean();
      if (
        !previous ||
        presenceCredentialVersion(previous.tokenHash) !==
          packet.credentialVersion
      )
        return;

      const start = packet.startedAt.getTime();
      const knownStart = previous.presenceStartedAt?.getTime();
      const newSession = knownStart === undefined || start > knownStart;
      const sameSession =
        start === knownStart && packet.sessionId === previous.presenceSessionId;
      if (
        !newSession &&
        (!sameSession ||
          previous.presenceClosed ||
          (online &&
            (packet.sequence <= previous.presenceSequence ||
              packet.sentAt < previous.presenceSignalAt)))
      )
        return;

      const status = online ? "online" : "offline";
      const $set = {
        status,
        presenceStartedAt: packet.startedAt,
        presenceSessionId: packet.sessionId,
        presenceClosed: !online,
      };
      if (online) {
        if (expiresAt.getTime() <= Date.now()) return;
        $set.presenceSequence = packet.sequence;
        $set.presenceSignalAt = packet.sentAt;
        $set.presenceExpiresAt = expiresAt;
      }
      const result = await Device.updateOne(
        { ...identity, tokenHash: previous.tokenHash },
        online
          ? { $set, $max: { lastSeen: receivedAt } }
          : {
              $set,
              $unset: {
                presenceExpiresAt: 1,
                presenceSequence: 1,
                presenceSignalAt: 1,
              },
            },
        durable,
      );
      if (result.matchedCount) {
        const lastSeen =
          online && (!previous.lastSeen || previous.lastSeen < receivedAt)
            ? receivedAt
            : previous.lastSeen;
        publishPresenceChange(
          events,
          previous,
          status,
          packet.status,
          lastSeen,
        );
      }
    });
  }

  async function touchTelemetry(deviceId, receivedAt) {
    // The telemetry writer already holds the per-device lock and uses the
    // original receipt time on redelivery. Telemetry never extends a heartbeat lease.
    await Device.updateOne(
      {
        ...authorized(deviceId),
        $or: [
          { lastSeen: null },
          {
            lastSeen: {
              $lte: new Date(receivedAt.getTime() - telemetryWriteIntervalMs),
            },
          },
        ],
      },
      { $max: { lastSeen: receivedAt } },
      durable,
    );
  }

  async function expire() {
    const overdue = {
      status: "online",
      presenceExpiresAt: { $lte: new Date() },
      deletedAt: null,
    };
    const records = await Device.find(overdue)
      .sort({ presenceExpiresAt: 1, _id: 1 })
      .limit(batchSize)
      .select("deviceId +presenceExpiresAt")
      .read("primary")
      .lean();
    for (const record of records) {
      await locks
        .withLock(record.deviceId, async () => {
          const previous = await Device.findOneAndUpdate(
            {
              _id: record._id,
              ...overdue,
              presenceExpiresAt: record.presenceExpiresAt,
            },
            { $set: { status: "offline" }, $unset: { presenceExpiresAt: 1 } },
            {
              ...durable,
              returnDocument: "before",
              projection: "deviceId ownerId status lastSeen",
            },
          ).lean();
          publishPresenceChange(
            events,
            previous,
            "offline",
            "heartbeat-timeout",
          );
        })
        .catch((error) => {
          if (error.status !== 409) throw error;
        });
    }
  }

  function sweep() {
    running ??= expire()
      .catch(() => {
        if (Date.now() - lastWarning < 10000) return;
        lastWarning = Date.now();
        logger.warn(
          "Ichi presence timeout processing is temporarily unavailable",
        );
      })
      .finally(() => {
        running = undefined;
      });
  }

  return {
    ingest,
    touchTelemetry,
    start() {
      if (timer) return;
      timer = setInterval(
        sweep,
        Math.max(200, Math.min(5000, Math.floor(timeoutMs / 4))),
      );
      timer.unref();
      sweep();
    },
    async stop() {
      clearInterval(timer);
      timer = undefined;
      await running;
    },
  };
}

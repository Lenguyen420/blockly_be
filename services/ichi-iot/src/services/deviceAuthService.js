import { createHash, randomBytes } from "node:crypto";
import { ichiDeviceIdPattern } from "../mqtt/deviceTopics.js";
import { HttpError } from "../utils/httpError.js";
import { logger } from "../utils/logger.js";
import { publishPresenceChange } from "./presenceEvents.js";
import { clearedPresence } from "./presenceService.js";

const durable = { writeConcern: { w: "majority" } };
const pendingChange = {
  $set: { mqttRevocationPending: true, status: "offline", mqttPaused: false },
  $unset: { tokenHash: 1, mqttPausePending: 1, ...clearedPresence },
};
const revoked = {
  $set: { mqttRevocationPending: false },
  $unset: { tokenHash: 1, mqttPaused: 1, mqttPausePending: 1 },
};
const unavailable = () =>
  new HttpError(503, "Ichi MQTT credential synchronization is unavailable.");

export function createDeviceAuthService(Device, broker, presenceEvents) {
  // Local deployment runs one Ichi process. The pending flag survives restarts.
  const inFlight = new Set();
  let timer;
  let reconciliation;

  async function withLock(deviceId, operation) {
    if (inFlight.has(deviceId))
      throw new HttpError(
        409,
        "A device credential operation is already in progress.",
      );
    inFlight.add(deviceId);
    try {
      return await operation();
    } finally {
      inFlight.delete(deviceId);
    }
  }

  async function removePending(identity) {
    try {
      await broker.removeDevice(identity.deviceId);
      await Device.updateOne(identity, revoked, durable);
    } catch {
      throw unavailable();
    }
  }

  async function markPending(identity) {
    const previous = await Device.findOneAndUpdate(identity, pendingChange, {
      ...durable,
      returnDocument: "before",
      projection: "deviceId ownerId status lastSeen mqttPaused",
    }).lean();
    publishPresenceChange(
      presenceEvents,
      previous,
      "offline",
      "credentials-changed",
    );
    return previous;
  }

  async function getOwned(ownerId, deviceId) {
    const identity = { ownerId, deviceId, deletedAt: null };
    const device = await Device.findOne(identity)
      .select("deviceId status lastSeen mqttPaused +tokenHash +mqttRevocationPending +mqttPausePending")
      .read("primary")
      .lean();
    if (!device) throw new HttpError(404, "Device not found.");
    if (!ichiDeviceIdPattern.test(deviceId)) {
      throw new HttpError(
        409,
        "Device ID is not eligible for MQTT provisioning.",
      );
    }
    return { identity, device };
  }

  async function changeToken(ownerId, deviceId, rotate) {
    await getOwned(ownerId, deviceId);
    return withLock(deviceId, async () => {
      const { identity, device } = await getOwned(ownerId, deviceId);
      if (!broker?.ready) throw unavailable();
      if (device.mqttPaused) throw new HttpError(409, "Resume MQTT before rotating the token.");
      if (device.mqttRevocationPending) {
        throw new HttpError(
          409,
          "A previous credential change is awaiting revocation.",
        );
      }
      if (rotate !== Boolean(device.tokenHash)) {
        throw new HttpError(
          409,
          rotate
            ? "Device has no token to rotate."
            : "Device already has a token. Rotate it instead.",
        );
      }

      const began = await markPending({
        ...identity,
        mqttRevocationPending: { $ne: true },
        tokenHash: device.tokenHash ?? null,
      });
      if (!began)
        throw new HttpError(
          409,
          "Device credentials changed. Retry the request.",
        );
      try {
        await broker.removeDevice(deviceId);
        const token = randomBytes(32).toString("base64url");
        const tokenHash = `sha256:${createHash("sha256").update(token).digest("hex")}`;
        const staged = await Device.updateOne(
          { ...identity, mqttRevocationPending: true },
          { $set: { tokenHash } },
          durable,
        );
        if (!staged.matchedCount) throw unavailable();
        await broker.createDevice(deviceId, token);
        const result = await Device.updateOne(
          { ...identity, mqttRevocationPending: true, tokenHash },
          { $set: { mqttRevocationPending: false } },
          durable,
        );
        if (!result.matchedCount) throw unavailable();
        return { deviceId, username: deviceId, token };
      } catch {
        // An ambiguous database write or broker reply must never yield a token.
        // Re-assert pending if the final MongoDB write might have committed.
        await markPending(identity).catch(() => {});
        await removePending(identity).catch(() => {});
        throw unavailable();
      }
    });
  }

  async function applyPause(identity) {
    await broker.setDevicePaused(identity.deviceId, true);
    const result = await Device.updateOne(identity, { $unset: { mqttPausePending: 1 } }, durable);
    if (!result.matchedCount) throw unavailable();
  }

  async function setPaused(ownerId, deviceId, paused) {
    await getOwned(ownerId, deviceId);
    return withLock(deviceId, async () => {
      const { identity, device } = await getOwned(ownerId, deviceId);
      if (!broker?.ready) throw unavailable();
      if (device.mqttRevocationPending || !device.tokenHash) throw new HttpError(409, "An issued device token is required.");
      if (Boolean(device.mqttPaused) === paused && !device.mqttPausePending) return { deviceId, mqttPaused: paused };
      const filter = { ...identity, tokenHash: device.tokenHash };
      // Fail closed until the broker confirms the requested policy.
      const staged = await Device.updateOne(filter, {
        $set: { mqttPaused: true, mqttPausePending: true, status: "offline", presenceClosed: true },
        $unset: { presenceExpiresAt: 1 },
      }, durable);
      if (!staged.matchedCount) throw unavailable();
      try {
        if (paused) {
          await applyPause(filter);
          publishPresenceChange(presenceEvents, { ...device, ownerId }, "offline", "mqtt-paused");
        } else {
          await broker.setDevicePaused(deviceId, false);
          const result = await Device.updateOne(filter, {
            $set: { mqttPaused: false }, $unset: { mqttPausePending: 1 },
          }, durable);
          if (!result.matchedCount) throw unavailable();
          publishPresenceChange(presenceEvents, { ...device, ownerId }, "offline", "mqtt-resumed");
        }
      } catch {
        publishPresenceChange(presenceEvents, { ...device, ownerId }, "offline", "mqtt-paused");
        throw unavailable();
      }
      return { deviceId, mqttPaused: paused };
    });
  }

  async function reconcile() {
    if (!broker?.ready) return;
    for await (const { deviceId } of Device.find({
      $or: [{ mqttRevocationPending: true }, { mqttPausePending: true }],
      deviceId: ichiDeviceIdPattern,
    })
      .select("deviceId")
      .lean()
      .cursor()) {
      if (!broker.ready) return;
      if (inFlight.has(deviceId)) continue;
      await withLock(deviceId, async () => {
        if (await Device.exists({ deviceId, mqttRevocationPending: true })) {
          await removePending({ deviceId });
        } else if (await Device.exists({ deviceId, mqttPausePending: true, mqttPaused: true, deletedAt: null })) {
          await applyPause({ deviceId, mqttPausePending: true, mqttPaused: true });
        }
      }).catch(() => logger.warn("Ichi MQTT policy synchronization is pending"));
    }
  }

  return {
    setPaused,
    async status(ownerId, deviceId) {
      const { device } = await getOwned(ownerId, deviceId);
      const state = device.mqttRevocationPending ? "pending" : device.tokenHash ? "issued" : "unissued";
      return { state, brokerReady: Boolean(broker?.ready) };
    },
    issue: (ownerId, deviceId) => changeToken(ownerId, deviceId, false),
    rotate: (ownerId, deviceId) => changeToken(ownerId, deviceId, true),

    async revoke(ownerId, deviceId) {
      await getOwned(ownerId, deviceId);
      await withLock(deviceId, async () => {
        const { identity } = await getOwned(ownerId, deviceId);
        if (!broker) throw unavailable();
        await markPending(identity);
        await removePending(identity);
      });
    },

    withLock,
    async revokeDeleted(ownerId, deviceId) {
      if (broker && ichiDeviceIdPattern.test(deviceId)) {
        await removePending({ ownerId, deviceId, deletedAt: { $ne: null } });
      }
    },
    startRecovery() {
      if (!broker || timer) return;
      timer = setInterval(() => {
        reconciliation ??= reconcile()
          .catch(() => logger.warn("Ichi MQTT reconciliation is unavailable"))
          .finally(() => {
            reconciliation = undefined;
          });
      }, 3000);
      timer.unref();
    },
    async stopRecovery() {
      clearInterval(timer);
      timer = undefined;
      await reconciliation;
    },
  };
}

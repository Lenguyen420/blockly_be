import { randomUUID } from "node:crypto";
import { guestIdPattern } from "./guestSessions.js";
import { HttpError } from "../utils/httpError.js";
import { publishPresenceChange } from "./presenceEvents.js";
import { clearedPresence } from "./presenceService.js";
import { publishDeviceEvent } from "./deviceEvents.js";

const publicFields = [
  "deviceId",
  "name",
  "boardType",
  "ownerId",
  "projectId",
  "status",
  "mqttPaused",
  "firmwareVersion",
  "lastSeen",
  "createdAt",
  "updatedAt",
];
const projection = Object.fromEntries([
  ...publicFields.map((field) => [field, 1]),
  ["presenceExpiresAt", 1],
  ["_id", 0],
]);

function publicDevice(device, now = new Date()) {
  const result = Object.fromEntries(
    publicFields.map((field) => [field, device[field]]),
  );
  result.status =
    device.status === "online" && device.presenceExpiresAt > now
      ? "online"
      : "offline";
  return result;
}

function requireDevice(device) {
  if (!device) throw new HttpError(404, "Device not found.");
  return device;
}

export function createDeviceService(
  { Device, Datastream, DeviceState, Telemetry, TelemetryReceipt, Command },
  deviceAuth,
  presenceEvents,
  guestQuota,
) {
  async function getOwned(ownerId, deviceId) {
    return requireDevice(
      await Device.findOne({ ownerId, deviceId, deletedAt: null })
        .select(projection)
        .read("primary")
        .lean(),
    );
  }

  return {
    async create(ownerId, { status, lastSeen, ...input }, deviceId = `ichi-${randomUUID()}`) {
      const record = { ...input, deviceId, ownerId };
      if (!guestQuota || !guestIdPattern.test(ownerId))
        return publicDevice(await Device.create(record));

      const occupied = await Device.find({ ownerId, guestSlot: { $exists: true } })
        .select("guestSlot -_id").read("primary").lean();
      const used = new Set(occupied.map(({ guestSlot }) => guestSlot));
      const available = guestQuota - used.size;
      for (let guestSlot = 0, tried = 0; guestSlot < guestQuota && tried < available; guestSlot++) {
        if (used.has(guestSlot)) continue;
        tried++;
        try {
          return publicDevice(await Device.create({ ...record, guestSlot }));
        } catch (error) {
          if (error.code !== 11000 || !error.keyPattern?.guestSlot) throw error;
        }
      }
      throw new HttpError(409, "Guest device quota reached.");
    },

    async list(ownerId, { limit, offset, search, status, ...filters }) {
      const query = { ...filters, ownerId, deletedAt: null };
      const now = new Date();
      const online = { status: "online", presenceExpiresAt: { $gt: now } };
      if (status === "online") Object.assign(query, online);
      if (status === "offline") query.$nor = [online];
      if (search) {
        const literal = search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const pattern = new RegExp(literal, "i");
        query.$or = [{ name: pattern }, { deviceId: pattern }];
      }

      const devices = await Device.find(query)
        .select(projection)
        .sort({ createdAt: -1, deviceId: 1 })
        .skip(offset)
        .limit(limit + 1)
        .lean();

      return {
        data: devices
          .slice(0, limit)
          .map((device) => publicDevice(device, now)),
        pagination: { limit, offset, hasMore: devices.length > limit },
      };
    },

    async get(ownerId, deviceId) {
      return publicDevice(await getOwned(ownerId, deviceId));
    },

    pendingRemovals(ownerId) {
      return Device.find({ ownerId, deletedAt: { $ne: null }, cleanupCompletedAt: null })
        .select("deviceId name -_id").sort({ deletedAt: -1 }).read("primary").lean();
    },

    async getStatus(ownerId, id) {
      const { deviceId, status, lastSeen, mqttPaused } = publicDevice(
        await getOwned(ownerId, id),
      );
      return { deviceId, status, lastSeen: lastSeen ?? null, mqttPaused: Boolean(mqttPaused) };
    },

    async summary(ownerId) {
      const [result] = await Device.aggregate([
        { $match: { ownerId, deletedAt: null } },
        {
          $group: {
            _id: null,
            total: { $sum: 1 },
            online: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      { $eq: ["$status", "online"] },
                      { $gt: ["$presenceExpiresAt", new Date()] },
                    ],
                  },
                  1,
                  0,
                ],
              },
            },
          },
        },
      ]);
      const { total, online } = result ?? { total: 0, online: 0 };
      return { total, online, offline: total - online };
    },

    async patch(ownerId, deviceId, { status, lastSeen, ...input }) {
      if (!Object.keys(input).length)
        return publicDevice(await getOwned(ownerId, deviceId));
      const changed = requireDevice(
        await Device.findOneAndUpdate(
          { ownerId, deviceId, deletedAt: null },
          { $set: input },
          { returnDocument: "after", runValidators: true },
        )
          .select(projection)
          .lean(),
      );
      return publicDevice(changed);
    },

    async remove(ownerId, deviceId) {
      const identity = { ownerId, deviceId };
      if (!deviceAuth) return remove();
      requireDevice(await Device.exists(identity));
      return deviceAuth.withLock(deviceId, remove);

      async function remove() {
        const deleted = await Device.findOneAndUpdate(
          { ...identity, deletedAt: null },
          {
            $set: {
              deletedAt: new Date(),
              status: "offline",
              mqttRevocationPending: true,
            },
            $unset: { tokenHash: 1, ...clearedPresence },
          },
          { returnDocument: "before", writeConcern: { w: "majority" } },
        )
          .select("+cleanupCompletedAt +mqttRevocationPending")
          .lean();
        publishPresenceChange(presenceEvents, deleted, "offline", "deleted");
        if (deleted)
          publishDeviceEvent(
            presenceEvents,
            "device:deleted",
            deviceId,
            {},
            deleted.ownerId,
          );
        const tombstone = requireDevice(
          deleted ??
            (await Device.findOne(identity)
              .select("+cleanupCompletedAt +mqttRevocationPending")
              .lean()),
        );
        if (deleted || tombstone.mqttRevocationPending) {
          await deviceAuth?.revokeDeleted(ownerId, deviceId);
        }
        if (tombstone.cleanupCompletedAt) return;

        // A failed cleanup leaves the device hidden. Repeating DELETE retries the remaining work.
        const cleanup = await Promise.allSettled([
          Datastream.deleteMany({ deviceId }).exec(),
          DeviceState.deleteMany({ deviceId }).exec(),
          Telemetry.deleteMany({ "meta.deviceId": deviceId }).exec(),
          TelemetryReceipt.deleteMany({ deviceId }).exec(),
          Command.deleteMany({ deviceId }).exec(),
        ]);
        if (cleanup.some(({ status }) => status === "rejected")) {
          throw new HttpError(
            503,
            "Device was disabled, but data cleanup is incomplete. Retry DELETE.",
          );
        }
        const completed = new Date();
        await Device.updateOne(
          { ...identity, cleanupCompletedAt: null },
          {
            $set: {
              cleanupCompletedAt: completed,
              ...(guestIdPattern.test(ownerId) && { guestPurgeAt: new Date(completed.getTime() + 86400000) }),
            },
            $unset: { guestSlot: "" },
          },
        );
      }
    },
  };
}

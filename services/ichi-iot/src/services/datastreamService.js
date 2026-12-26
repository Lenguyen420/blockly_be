import { HttpError } from "../utils/httpError.js";
import { publishDeviceEvent } from "./deviceEvents.js";
import {
  datastreamConfigIssues,
  legacyDirection,
  normalizeDataType,
  normalizeDirection,
  validateVirtualPinValue,
  virtualPinPattern,
} from "./virtualPinService.js";

const publicFields = [
  "deviceId",
  "virtualPin",
  "name",
  "dataType",
  "direction",
  "unit",
  "min",
  "max",
  "defaultValue",
  "createdAt",
  "updatedAt",
];
const projection = Object.fromEntries([
  ...publicFields.map((field) => [field, 1]),
  ["_id", 0],
]);

function serialize(stream) {
  const data = Object.fromEntries(
    publicFields.map((key) => [key, stream[key]]),
  );
  data.dataType = normalizeDataType(data.dataType);
  data.direction = normalizeDirection(data.direction);
  return data;
}

function requireDatastream(stream) {
  if (!stream) throw new HttpError(404, "Datastream not found.");
  return stream;
}

function validateConfig(stream) {
  const [issue] = datastreamConfigIssues(stream);
  if (issue) throw new HttpError(400, issue[1]);
}

export function createDatastreamService(
  { Device, Datastream, DeviceState },
  deviceAuth,
  events,
) {
  async function requireOwnedDevice(ownerId, deviceId) {
    if (!(await Device.exists({ ownerId, deviceId, deletedAt: null }))) {
      throw new HttpError(404, "Device not found.");
    }
  }

  async function mutate(ownerId, deviceId, operation) {
    await requireOwnedDevice(ownerId, deviceId);
    return deviceAuth.withLock(deviceId, async () => {
      await requireOwnedDevice(ownerId, deviceId);
      return operation();
    });
  }

  async function reconcileState(identity, stream) {
    try {
      const state = await DeviceState.findOne(identity).lean();
      if (state && validateVirtualPinValue(stream, state.value)) {
        const removed = await DeviceState.deleteOne({
          _id: state._id,
          timestamp: state.timestamp,
          value: { $eq: state.value },
        });
        if (removed.deletedCount)
          publishDeviceEvent(events, "device:state", identity.deviceId, {
            states: [],
            removedPins: [identity.virtualPin],
          });
      }
      await Datastream.updateOne(
        { _id: stream._id, __v: stream.__v, deletedAt: null },
        { $set: { stateCleanupPending: false } },
        { timestamps: false },
      );
    } catch {
      throw new HttpError(
        503,
        "Datastream was updated, but state cleanup is incomplete. Retry PATCH.",
      );
    }
  }

  function announce(deviceId, virtualPin, action) {
    publishDeviceEvent(events, "device:datastream", deviceId, { virtualPin, action });
  }

  return {
    create(ownerId, deviceId, input, recordId) {
      return mutate(ownerId, deviceId, async () => {
        validateConfig(input);
        try {
          const saved = serialize(await Datastream.create({ ...input, deviceId, ...(recordId && { _id: recordId }) }));
          announce(deviceId, saved.virtualPin, "created");
          return saved;
        } catch (error) {
          if (error.code === 11000) {
            throw new HttpError(
              409,
              "Virtual Pin already exists on this device.",
            );
          }
          throw error;
        }
      });
    },

    async list(
      ownerId,
      deviceId,
      { limit, offset, search, virtualPin, dataType, direction },
    ) {
      await requireOwnedDevice(ownerId, deviceId);
      const query = {
        deviceId,
        deletedAt: null,
        virtualPin: virtualPin ?? virtualPinPattern,
      };
      if (search) {
        const literal = search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const pattern = new RegExp(literal, "i");
        query.$or = [{ name: pattern }, { virtualPin: pattern }];
      }
      if (dataType)
        query.dataType =
          dataType === "float" ? { $in: ["float", "number"] } : dataType;
      if (direction)
        query.direction = { $in: [direction, legacyDirection(direction)] };
      const rows = await Datastream.find(query)
        .select(projection)
        .sort({ virtualPin: 1 })
        .skip(offset)
        .limit(limit + 1)
        .lean();
      return {
        data: rows.slice(0, limit).map(serialize),
        pagination: { limit, offset, hasMore: rows.length > limit },
      };
    },

    async get(ownerId, deviceId, virtualPin) {
      await requireOwnedDevice(ownerId, deviceId);
      const stream = await Datastream.findOne({
        deviceId,
        virtualPin,
        deletedAt: null,
      })
        .select(projection)
        .lean();
      return serialize(requireDatastream(stream));
    },

    patch(ownerId, deviceId, virtualPin, input) {
      return mutate(ownerId, deviceId, async () => {
        const identity = { deviceId, virtualPin };
        const stream = requireDatastream(
          await Datastream.findOne({ ...identity, deletedAt: null }).select(
            "+stateCleanupPending",
          ),
        );
        for (const [field, value] of Object.entries(input)) {
          stream.set(field, value === null ? undefined : value);
        }
        validateConfig(stream);
        const reconcile =
          stream.stateCleanupPending ||
          stream.isModified(["dataType", "direction", "min", "max"]);
        if (reconcile) stream.stateCleanupPending = true;
        try {
          await stream.save();
        } catch (error) {
          if (
            error.name === "VersionError" ||
            error.name === "DocumentNotFoundError"
          ) {
            throw new HttpError(
              409,
              "Datastream changed during the update. Retry PATCH.",
            );
          }
          throw error;
        }
        try {
          if (reconcile) await reconcileState(identity, stream);
          return serialize(stream);
        } finally {
          announce(deviceId, virtualPin, "updated");
        }
      });
    },

    remove(ownerId, deviceId, virtualPin, recordId) {
      return mutate(ownerId, deviceId, async () => {
        const identity = { deviceId, virtualPin };
        const match = recordId ? { ...identity, _id: recordId } : identity;
        const hidden = await Datastream.findOneAndUpdate(
          { ...match, deletedAt: null },
          { $set: { deletedAt: new Date() }, $inc: { __v: 1 } },
          { returnDocument: "after", projection: { _id: 1 } },
        ).lean();
        const tombstone = requireDatastream(
          hidden ??
            (await Datastream.findOne({
              ...match,
              deletedAt: { $ne: null },
            })
              .select("_id")
              .lean()),
        );
        try {
          const removed = await DeviceState.deleteOne(identity);
          if (removed.deletedCount)
            publishDeviceEvent(events, "device:state", deviceId, {
              states: [],
              removedPins: [virtualPin],
            });
          await Datastream.deleteOne({
            _id: tombstone._id,
            deletedAt: { $ne: null },
          });
        } catch {
          throw new HttpError(
            503,
            "Datastream was hidden, but state cleanup is incomplete. Retry DELETE.",
          );
        } finally {
          if (hidden) announce(deviceId, virtualPin, "deleted");
        }
      });
    },
  };
}

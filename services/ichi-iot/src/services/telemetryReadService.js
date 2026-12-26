import { HttpError } from "../utils/httpError.js";

const fields = "value timestamp receivedAt deviceTimestamp messageId";
export const publicStateFields = `deviceId virtualPin ${fields} -_id`;

export function createTelemetryReadService({ Device, DeviceState, Telemetry }) {
  async function authorize(ownerId, deviceId) {
    if (!(await Device.exists({ ownerId, deviceId, deletedAt: null }))) {
      throw new HttpError(404, "Device not found.");
    }
  }

  return {
    async listState(ownerId, deviceId) {
      await authorize(ownerId, deviceId);
      return DeviceState.find({ deviceId })
        .select(publicStateFields)
        .sort({ virtualPin: 1 })
        .lean();
    },

    async getState(ownerId, deviceId, virtualPin) {
      await authorize(ownerId, deviceId);
      const state = await DeviceState.findOne({ deviceId, virtualPin })
        .select(publicStateFields)
        .lean();
      if (!state) throw new HttpError(404, "Virtual Pin state not found.");
      return state;
    },

    async history(ownerId, deviceId, { virtualPin, from, to, limit, offset }) {
      await authorize(ownerId, deviceId);
      const query = { "meta.deviceId": deviceId };
      if (virtualPin) query["meta.virtualPin"] = virtualPin;
      if (from || to)
        query.timestamp = {
          ...(from && { $gte: from }),
          ...(to && { $lte: to }),
        };
      const rows = await Telemetry.find(query)
        .select(`meta ${fields} -_id`)
        .sort({ timestamp: -1, _id: -1 })
        .skip(offset)
        .limit(limit + 1)
        .lean();
      return {
        data: rows
          .slice(0, limit)
          .map(({ meta, ...entry }) => ({ ...meta, ...entry })),
        pagination: { limit, offset, hasMore: rows.length > limit },
      };
    },
  };
}

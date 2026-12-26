import { Schema } from "mongoose";
import {
  channelValueField,
  deviceIdField,
  modelOptions,
  virtualPinField,
} from "./fields.js";

const metadataSchema = new Schema(
  { deviceId: deviceIdField, virtualPin: virtualPinField },
  { _id: false, strict: "throw" },
);

export const telemetryTimeSeries = {
  timeField: "timestamp",
  metaField: "meta",
  granularity: "seconds",
};

export const telemetrySchema = new Schema(
  {
    meta: { type: metadataSchema, required: true },
    timestamp: { type: Date, required: true },
    deviceTimestamp: Date,
    receivedAt: Date,
    messageId: { type: String, maxlength: 128 },
    value: channelValueField,
  },
  modelOptions("ichi_telemetry"),
);

telemetrySchema.index({
  "meta.deviceId": 1,
  "meta.virtualPin": 1,
  timestamp: -1,
});
telemetrySchema.index({ "meta.deviceId": 1, timestamp: -1 });

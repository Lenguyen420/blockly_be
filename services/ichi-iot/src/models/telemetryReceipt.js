import { Schema } from "mongoose";
import { deviceIdField, modelOptions } from "./fields.js";

export const telemetryReceiptSchema = new Schema(
  {
    deviceId: deviceIdField,
    messageId: { type: String, required: true, maxlength: 128 },
    fingerprint: { type: String, required: true },
    receivedAt: { type: Date, required: true },
    expiresAt: { type: Date, required: true },
    complete: { type: Boolean, default: false },
  },
  modelOptions("ichi_telemetry_receipts"),
);

telemetryReceiptSchema.index({ deviceId: 1, messageId: 1 }, { unique: true });
telemetryReceiptSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

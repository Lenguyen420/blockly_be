import { Schema } from "mongoose";
import {
  channelValueField,
  deviceIdField,
  modelOptions,
  virtualPinField,
} from "./fields.js";

export const commandSchema = new Schema(
  {
    commandId: { type: String, required: true, trim: true, maxlength: 100 },
    deviceId: deviceIdField,
    virtualPin: virtualPinField,
    value: channelValueField,
    status: {
      type: String,
      required: true,
      enum: ["queued", "pending", "sent", "acknowledged", "failed", "expired"],
      default: "pending",
    },
    sentAt: { type: Date, default: null },
    acknowledgedAt: { type: Date, default: null },
    error: { type: String, trim: true, maxlength: 500, default: null },
    expiresAt: { type: Date, required: true },
    actualValue: { ...channelValueField, required: false },
    attempts: { type: Number, min: 0, default: 0 },
    nextAttemptAt: { type: Date, select: false },
    authorizationVersion: { type: String, select: false },
    datastreamId: { type: Schema.Types.ObjectId, select: false },
    statePending: { type: Boolean, select: false },
  },
  { ...modelOptions("ichi_commands"), timestamps: true },
);

commandSchema.index({ commandId: 1 }, { unique: true });
commandSchema.index({ deviceId: 1, createdAt: -1 });
commandSchema.index({ status: 1, expiresAt: 1 });
commandSchema.index({ status: 1, nextAttemptAt: 1 });
commandSchema.index(
  { statePending: 1 },
  { partialFilterExpression: { statePending: true } },
);

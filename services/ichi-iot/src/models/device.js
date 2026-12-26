import { Schema } from "mongoose";
import { deviceIdField, modelOptions } from "./fields.js";

function hideTokenHash(_document, record) {
  delete record.tokenHash;
  return record;
}

export const deviceSchema = new Schema(
  {
    deviceId: deviceIdField,
    name: { type: String, required: true, trim: true, maxlength: 100 },
    boardType: { type: String, required: true, trim: true, maxlength: 64 },
    ownerId: { type: String, required: true, trim: true, maxlength: 100 },
    guestSlot: { type: Number, select: false },
    guestPurgeAt: { type: Date, select: false },
    projectId: { type: String, trim: true, maxlength: 100, default: null },
    tokenHash: {
      type: String,
      select: false,
      match: [/^sha256:[a-f0-9]{64}$/, "Device token hash format is invalid."],
    },
    status: {
      type: String,
      enum: ["online", "offline"],
      default: "offline",
      required: true,
    },
    firmwareVersion: { type: String, trim: true, maxlength: 64, default: "" },
    lastSeen: { type: Date, default: null },
    deletedAt: { type: Date, default: null },
    cleanupCompletedAt: { type: Date, default: null, select: false },
    mqttRevocationPending: { type: Boolean, default: false, select: false },
    mqttPaused: { type: Boolean, default: false },
    mqttPausePending: { type: Boolean, select: false },
    presenceSessionId: { type: String, select: false },
    presenceStartedAt: { type: Date, select: false },
    presenceSequence: { type: Number, select: false },
    presenceSignalAt: { type: Date, select: false },
    presenceClosed: { type: Boolean, select: false },
    presenceExpiresAt: { type: Date, select: false },
  },
  {
    ...modelOptions("ichi_devices"),
    timestamps: true,
    toObject: { transform: hideTokenHash },
    toJSON: { transform: hideTokenHash },
  },
);

deviceSchema.index({ deviceId: 1 }, { unique: true });
deviceSchema.index({ guestPurgeAt: 1 }, { expireAfterSeconds: 0 });
deviceSchema.index({ ownerId: 1, guestSlot: 1 }, {
  name: "ichi_guest_device_slot",
  unique: true,
  partialFilterExpression: { guestSlot: { $type: "number" } },
});
deviceSchema.index(
  { tokenHash: 1 },
  {
    name: "ichi_device_token_hash_unique",
    unique: true,
    partialFilterExpression: { tokenHash: { $type: "string" } },
  },
);
deviceSchema.index({ ownerId: 1, projectId: 1 });
deviceSchema.index({ ownerId: 1, deletedAt: 1, createdAt: -1, deviceId: 1 });
deviceSchema.index({
  ownerId: 1,
  deletedAt: 1,
  status: 1,
  presenceExpiresAt: 1,
});
deviceSchema.index({ status: 1, presenceExpiresAt: 1, _id: 1 });
deviceSchema.index(
  { mqttRevocationPending: 1, deviceId: 1 },
  { partialFilterExpression: { mqttRevocationPending: true } },
);

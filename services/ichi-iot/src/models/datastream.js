import { Schema } from "mongoose";
import { deviceIdField, modelOptions, virtualPinField } from "./fields.js";
import {
  datastreamConfigIssues,
  datastreamDirections,
  datastreamTypes,
  normalizeDataType,
  normalizeDirection,
  virtualPinPattern,
} from "../services/virtualPinService.js";

export const datastreamSchema = new Schema(
  {
    deviceId: deviceIdField,
    virtualPin: { ...virtualPinField, match: virtualPinPattern },
    name: { type: String, required: true, trim: true, maxlength: 100 },
    dataType: {
      type: String,
      required: true,
      enum: datastreamTypes,
    },
    direction: {
      type: String,
      required: true,
      enum: datastreamDirections,
    },
    unit: { type: String, trim: true, maxlength: 24 },
    min: Number,
    max: Number,
    defaultValue: Schema.Types.Mixed,
    deletedAt: { type: Date, default: null, select: false },
    stateCleanupPending: { type: Boolean, default: false, select: false },
  },
  {
    ...modelOptions("ichi_datastreams"),
    timestamps: true,
    optimisticConcurrency: true,
  },
);

datastreamSchema.index({ deviceId: 1, virtualPin: 1 }, { unique: true });

datastreamSchema.pre("validate", function () {
  this.dataType = normalizeDataType(this.dataType);
  this.direction = normalizeDirection(this.direction);
  for (const [field, reason] of datastreamConfigIssues(this)) {
    this.invalidate(field, reason);
  }
});

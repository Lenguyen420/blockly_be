import { Schema } from "mongoose";
import {
  channelValueField,
  deviceIdField,
  modelOptions,
  virtualPinField,
} from "./fields.js";
import { virtualPinPattern } from "../services/virtualPinService.js";

export const deviceStateSchema = new Schema(
  {
    deviceId: deviceIdField,
    virtualPin: { ...virtualPinField, match: virtualPinPattern },
    value: channelValueField,
    timestamp: { type: Date, required: true },
    deviceTimestamp: Date,
    receivedAt: Date,
    messageId: { type: String, maxlength: 128 },
  },
  modelOptions("ichi_device_states"),
);

deviceStateSchema.index({ deviceId: 1, virtualPin: 1 }, { unique: true });

import { Schema } from "mongoose";

export const deviceIdField = {
  type: String,
  required: true,
  trim: true,
  maxlength: 100,
};

export const virtualPinField = {
  type: String,
  required: true,
  match: /^V(?:0|[1-9]\d*)$/,
  maxlength: 16,
};

export function isChannelValue(value) {
  return (
    Number.isFinite(value) ||
    typeof value === "boolean" ||
    (typeof value === "string" && value.length <= 300)
  );
}

export const channelValueField = {
  type: Schema.Types.Mixed,
  required: true,
  validate: {
    validator: isChannelValue,
    message:
      "Value must be a finite number, boolean or string up to 300 characters.",
  },
};

export function modelOptions(collection) {
  return { collection, strict: "throw", autoCreate: false, autoIndex: false };
}

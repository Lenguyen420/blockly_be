import { isChannelValue } from "../models/fields.js";

export const virtualPinPattern =
  /^V(?:[0-9]|[1-9][0-9]|1[0-9]{2}|2[0-4][0-9]|25[0-5])$/;
export const datastreamTypes = ["integer", "float", "boolean", "string"];
export const datastreamDirections = ["input", "output", "bidirectional"];

const legacyDirections = new Map([
  ["read", "input"],
  ["write", "output"],
  ["read-write", "bidirectional"],
]);

export function normalizeDataType(dataType) {
  return dataType === "number" ? "float" : dataType;
}

export function normalizeDirection(direction) {
  return legacyDirections.get(direction) ?? direction;
}

export function legacyDirection(direction) {
  for (const [legacy, current] of legacyDirections) {
    if (current === direction) return legacy;
  }
}

export function canBindDatastreamWidget(type, stream) {
  const dataType = normalizeDataType(stream.dataType);
  const direction = normalizeDirection(stream.direction);
  switch (type) {
    case "switch": case "button": return dataType === "boolean" && direction !== "input";
    case "slider": return ["integer", "float"].includes(dataType) && direction !== "input";
    case "text-input": return dataType === "string" && direction !== "input";
    case "gauge": case "line-chart": return ["integer", "float"].includes(dataType) && direction !== "output";
    case "led": return dataType === "boolean" && direction !== "output";
    case "value": case "terminal": return direction !== "output";
    default: return false;
  }
}

// A null result means the value can be used on this pin. Direction is optional
// for values that are already stored, such as defaults and the latest state.
export function validateVirtualPinValue(datastream, value, direction) {
  const channelDirection = normalizeDirection(datastream.direction);
  if (
    direction !== undefined &&
    ((direction !== "input" && direction !== "output") ||
      (channelDirection !== "bidirectional" && channelDirection !== direction))
  ) {
    return `Virtual Pin does not allow ${direction} values.`;
  }

  const type = normalizeDataType(datastream.dataType);
  const matchesType =
    (type === "integer" && Number.isSafeInteger(value)) ||
    (type === "float" && typeof value === "number") ||
    (type === "boolean" && typeof value === "boolean") ||
    (type === "string" && typeof value === "string");
  if (!matchesType || !isChannelValue(value)) {
    return `Value must match the datastream data type (${type}).`;
  }
  if (
    typeof value === "number" &&
    (value < (datastream.min ?? -Infinity) ||
      value > (datastream.max ?? Infinity))
  ) {
    return "Value must be within the datastream range.";
  }
  return null;
}

export function datastreamConfigIssues(datastream) {
  const { min, max, defaultValue } = datastream;
  const dataType = normalizeDataType(datastream.dataType);
  const numeric = dataType === "integer" || dataType === "float";
  const issues = [];
  for (const [key, bound] of [
    ["min", min],
    ["max", max],
  ]) {
    if (bound == null) continue;
    if (!numeric) {
      issues.push([key, "Only numeric datastreams have range bounds."]);
    } else if (
      !Number.isFinite(bound) ||
      (dataType === "integer" && !Number.isSafeInteger(bound))
    ) {
      issues.push([key, `Range bounds must be valid ${dataType} values.`]);
    }
  }
  if (numeric && min != null && max != null && min > max) {
    issues.push(["max", "Maximum must be greater than or equal to minimum."]);
  }
  if (defaultValue !== undefined) {
    const error = validateVirtualPinValue(datastream, defaultValue);
    if (error) issues.push(["defaultValue", `Invalid default value. ${error}`]);
  }
  return issues;
}

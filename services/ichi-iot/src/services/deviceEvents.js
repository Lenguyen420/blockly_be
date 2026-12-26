import { logger } from "../utils/logger.js";

export function publishDeviceEvent(events, event, deviceId, data, ownerId) {
  if (!events) return;
  try {
    events.emit("device.realtime", { event, deviceId, data, ownerId });
  } catch {
    logger.warn("An Ichi realtime listener failed");
  }
}

export function realtimeCommand({ error, ...command }) {
  // Device-provided diagnostic text is available through the authorized REST API.
  return command;
}

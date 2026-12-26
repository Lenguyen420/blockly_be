import { logger } from "../utils/logger.js";

export function publishPresenceChange(
  events,
  previous,
  status,
  reason,
  lastSeen = previous?.lastSeen,
) {
  const connectionChange = reason === "mqtt-paused" || reason === "mqtt-resumed" ||
    (reason === "credentials-changed" && previous?.mqttPaused);
  if (!events || !previous || (status === previous.status && !connectionChange)) return;
  try {
    events.emit("device.status.changed", {
      deviceId: previous.deviceId,
      ownerId: previous.ownerId,
      status,
      lastSeen: lastSeen ?? null,
      reason,
      mqttPaused: reason === "mqtt-paused",
    });
  } catch {
    logger.warn("An Ichi device presence listener failed");
  }
}

import { connect } from "mqtt";
import debug from "debug";
import { logger } from "../utils/logger.js";

export function createMqttClient(
  { url, username, password },
  { telemetrySession = false, receiveMaximum = 1 } = {},
) {
  // MQTT debug packets may contain credentials. Keep application diagnostics below.
  debug.enable(`${debug.namespaces ?? ""},-mqttjs:*,-mqtt-packet:*`);
  const client = connect(url, {
    username,
    password,
    manualConnect: true,
    connectTimeout: 5000,
    reconnectPeriod: 2000,
    reconnectOnConnackError: true,
    log: () => {},
    ...(telemetrySession && {
      protocolVersion: 5,
      clientId: "ichi-telemetry-service",
      clean: false,
      resubscribe: false,
      properties: {
        sessionExpiryInterval: 86400,
        receiveMaximum,
        maximumPacketSize: 131072,
      },
    }),
  });

  client.on("connect", () => logger.info("MQTT connected"));
  client.on("offline", () => logger.warn("MQTT offline"));
  client.on("error", (error) =>
    logger.warn("MQTT connection error", {
      errorType: error.name,
      code: error.code,
    }),
  );

  return client;
}

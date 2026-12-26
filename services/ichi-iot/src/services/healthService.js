export function createHealthService(database, mqttClient, telemetry) {
  let shuttingDown = false;

  return {
    check() {
      const checks = {
        mongodb: database.readyState === 1 ? "up" : "down",
        mqtt:
          mqttClient.connected && (telemetry?.ready ?? true) ? "up" : "down",
      };
      const ready =
        !shuttingDown && Object.values(checks).every((check) => check === "up");

      return {
        service: "ichi-iot",
        status: ready ? "ok" : "unavailable",
        checks,
      };
    },
    stop() {
      shuttingDown = true;
    },
  };
}

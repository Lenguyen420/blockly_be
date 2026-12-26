import { EventEmitter, once } from "node:events";
import { createServer } from "node:http";
import { createApp } from "./app.js";
import { connectDatabase } from "./config/database.js";
import { loadEnvironment } from "./config/environment.js";
import { initializeModels } from "./models/index.js";
import { createMqttClient } from "./mqtt/client.js";
import { createCommandPublisher } from "./mqtt/commandPublisher.js";
import { attachTelemetrySubscriber } from "./mqtt/telemetrySubscriber.js";
import { createDynamicSecurity } from "./mqtt/dynamicSecurity.js";
import { createDeviceAuthService } from "./services/deviceAuthService.js";
import { createDeviceService } from "./services/deviceService.js";
import { createDatastreamService } from "./services/datastreamService.js";
import { createCommandService } from "./services/commandService.js";
import { createTelemetryIngest } from "./services/telemetryService.js";
import { createTelemetryReadService } from "./services/telemetryReadService.js";
import { createHealthService } from "./services/healthService.js";
import { createPresenceService } from "./services/presenceService.js";
import { createSocketServer } from "./socket/server.js";
import { logger } from "./utils/logger.js";
import { createGuestSessions } from "./services/guestSessions.js";
import { guestHttp } from "./routes/guestRouter.js";
import { createIchiUserVerifier } from "./middlewares/userAuth.js";

async function start() {
  const config = loadEnvironment();
  const database = await connectDatabase(
    config.mongoUri,
    config.mongoDnsServers,
  );
  let mqttClient;
  let mqttStarted = false;
  let mqttAdmin;
  let deviceAuth;
  let socketServer;
  let telemetry;
  let commands;
  let presence;
  let healthService;
  let closing;

  function shutdown(reason) {
    closing ??= close(reason);
    return closing;
  }

  async function close(reason) {
    healthService?.stop();
    logger.info("Shutdown started", { reason });
    const deadline = setTimeout(() => {
      logger.error("Shutdown deadline exceeded");
      process.exit(1);
    }, 10000);
    deadline.unref();

    try {
      // Socket.IO closes its clients and the shared HTTP listener.
      const results = await Promise.allSettled([
        socketServer?.close(),
        telemetry?.stop(),
        mqttStarted ? mqttClient.endAsync(!mqttClient.connected) : undefined,
        mqttAdmin?.close(),
        deviceAuth?.stopRecovery(),
        commands?.stop(),
        presence?.stop(),
      ]);
      await database.close();
      const failure = results.find(({ status }) => status === "rejected");
      if (failure) throw failure.reason;
      logger.info("Shutdown complete");
    } finally {
      clearTimeout(deadline);
    }
  }

  function stopOnSignal(signal) {
    void shutdown(signal).catch((error) => {
      process.exitCode = 1;
      logger.error("Shutdown failed", { errorType: error.name });
    });
  }

  try {
    const { models, telemetryStorage } = await initializeModels(
      database,
      config.retention,
    );
    logger.info("Ichi models initialized", { telemetryStorage });
    mqttClient = createMqttClient(config.mqtt, {
      telemetrySession: true,
      receiveMaximum: config.telemetryLimits.concurrency,
    });
    mqttAdmin =
      config.mqttAdmin && createDynamicSecurity(config.mqttAdmin, config.mqtt);
    const guest = await createGuestSessions(database.db, config.guest);
    const guestAccess = guest && guestHttp(guest, config.corsOrigins);
    const events = new EventEmitter();
    const verifyUser = createIchiUserVerifier(config.auth);
    deviceAuth = createDeviceAuthService(models.Device, mqttAdmin, events);
    presence = createPresenceService(
      models.Device,
      deviceAuth,
      config.presence,
      events,
    );
    const ingest = createTelemetryIngest(
      models,
      deviceAuth,
      config.telemetryLimits,
      config.retention.telemetrySeconds,
      presence.touchTelemetry,
      events,
      guest,
    );
    commands = createCommandService(
      models,
      deviceAuth,
      config.commandLimits,
      createCommandPublisher(config.mqtt),
      () => telemetry?.ready,
      events,
    );
    telemetry = attachTelemetrySubscriber(
      mqttClient,
      ingest,
      config.telemetryLimits,
      commands.acknowledge,
      presence.ingest,
    );
    healthService = createHealthService(database, mqttClient, telemetry);
    const devices = createDeviceService(models, deviceAuth, events, guest?.config.deviceQuota);
    const readings = createTelemetryReadService(models);
    const httpServer = createServer(
      createApp(
        healthService,
        config.corsOrigins,
        devices,
        config.auth,
        deviceAuth,
        createDatastreamService(models, deviceAuth, events),
        readings,
        commands,
        verifyUser,
        guest,
        guestAccess,
      ),
    );
    socketServer = createSocketServer(httpServer, config.corsOrigins, {
      verifyUser,
      verifyGuest: guestAccess?.verifySocket,
      Device: models.Device,
      devices,
      telemetry: readings,
      commands,
      events,
    });

    const listening = once(httpServer, "listening");
    httpServer.listen(config.port, config.host);
    await listening;
    mqttAdmin?.start();
    deviceAuth.startRecovery();
    mqttClient.connect();
    mqttStarted = true;
    commands.start();
    presence.start();
    process.once("SIGINT", stopOnSignal);
    process.once("SIGTERM", stopOnSignal);
    logger.info("HTTP listening", { host: config.host, port: config.port });
  } catch (error) {
    await shutdown("startup failure").catch((shutdownError) => {
      logger.error("Startup cleanup failed", { errorType: shutdownError.name });
    });
    throw error;
  }
}

start().catch((error) => {
  process.exitCode = 1;
  logger.error(
    error.code === "EADDRINUSE"
      ? "Port already in use. Set ICHI_PORT."
      : error.message,
    { code: error.code },
  );
});

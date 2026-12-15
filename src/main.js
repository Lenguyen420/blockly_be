import { pathToFileURL } from "node:url";
import cors from "cors";
import express from "express";
import helmet from "helmet";
import { corsOptions, protectBrowserWrites } from "./config/cors.js";
import connectDB from "./config/database.js";
import { loadEnvironment } from "./config/environment.js";
import healthController from "./controllers/healthController.js";
import errorMiddleware from "./middlewares/errorMiddleware.js";
import { createApiRateLimiter } from "./middlewares/rateLimit.js";
import { createStudioModels } from "./models/studioModels.js";
import appRouter from "./routers/appRouter.js";
import { DeviceService } from "./services/deviceService.js";
import { createFirmwareService } from "./services/firmwareService.js";
import {
  createDashboardService,
  createProjectService,
} from "./services/studioService.js";

export async function createApp(config = loadEnvironment()) {
  const connection = await connectDB(config.mongoUri, config.mongoDnsServers);
  try {
    const models = createStudioModels(connection);
    await Promise.all(Object.values(models).map((model) => model.init()));
    const firmware = createFirmwareService(config.firmware);
    const services = {
      projects: createProjectService(models.projects),
      devices: new DeviceService(models.devices),
      dashboards: createDashboardService(models.dashboards),
    };
    const app = express();
    app.disable("x-powered-by");
    if (config.trustProxyHops) app.set("trust proxy", config.trustProxyHops);
    app.locals.db = connection;
    app.locals.firmware = firmware;
    app.use(helmet());
    app.use(cors(corsOptions(config)));
    app.get("/livez", (_req, res) => res.json({ status: "ok" }));
    app.get("/readyz", healthController);
    if (config.protectBrowserWrites) {
      app.use("/api/v1", protectBrowserWrites(config.corsOrigins));
    }
    app.use(
      "/api/v1",
      createApiRateLimiter(),
      appRouter(services, firmware, config.corsOrigins),
    );
    app.use((_req, res) => {
      res.status(404).json({ statusCode: 404, message: "Không tìm thấy API." });
    });
    app.use(errorMiddleware);
    return app;
  } catch (error) {
    await connection.close().catch(() => {});
    throw error;
  }
}

export function listen(app, port, host) {
  return new Promise((resolve, reject) => {
    const server = app.listen(port, host, () => {
      server.off("error", reject);
      resolve(server);
    });
    server.once("error", reject);
  });
}

export async function closeApp(app, server) {
  const firmware = app.locals.firmware.close();
  try {
    if (server) {
      const timeout = setTimeout(() => server.closeAllConnections(), 10000);
      timeout.unref();
      try {
        await new Promise((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        });
      } finally {
        clearTimeout(timeout);
      }
    }
  } finally {
    await firmware;
    await app.locals.db.close();
  }
}

export async function bootstrap() {
  const config = loadEnvironment();
  const app = await createApp(config);
  let server;
  try {
    server = await listen(app, config.port, config.host);
  } catch (error) {
    await closeApp(app);
    throw error;
  }

  const host = config.host.includes(":") ? `[${config.host}]` : config.host;
  console.log(`[Server] API: http://${host}:${server.address().port}/api/v1`);
  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    try {
      await closeApp(app, server);
    } catch {
      process.exitCode = 1;
    }
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  return { app, server };
}

export function logStartupError(error) {
  console.error(
    error.code === "EADDRINUSE"
      ? "[Server] Cổng đang được sử dụng. Hãy chọn PORT khác."
      : `[Server] ${error.message}`,
  );
  process.exitCode = 1;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  bootstrap().catch(logStartupError);
}

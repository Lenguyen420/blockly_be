import cors from "cors";
import express from "express";
import helmet from "helmet";
import { once } from "node:events";
import { pathToFileURL } from "node:url";
import { corsOptions } from "./config/cors.js";
import errorMiddleware from "./middlewares/errorMiddleware.js";
import { createRateLimiter } from "./middlewares/rateLimit.js";
import { integerSetting } from "./resilience/config.js";
import firmwareRouter from "./routers/firmwareRouter.js";
import { createFirmwareService } from "./services/firmwareService.js";

export function createFirmwareWorker(
  service,
  { corsOrigins, trustProxyHops, rateLimit },
) {
  const app = express();
  app.disable("x-powered-by");
  if (trustProxyHops) app.set("trust proxy", trustProxyHops);
  const options = corsOptions({ corsOrigins });
  options.exposedHeaders.push("X-Guest-Token");
  app.use(helmet(), cors(options));
  app.get("/livez", (_req, res) => res.json({ status: "ok" }));
  app.get(["/readyz", "/api/v1/health"], (_req, res) => {
    res
      .set("Cache-Control", "no-store")
      .status(service.available ? 200 : 503)
      .json({
        status: service.available ? "ok" : "unavailable",
        service: "blockly-firmware",
      });
  });
  app.use(
    "/api/v1/firmware",
    createRateLimiter(rateLimit),
    firmwareRouter(service, corsOrigins, true),
  );
  app.use((_req, res) =>
    res.status(404).json({ statusCode: 404, message: "Không tìm thấy API." }),
  );
  app.use(errorMiddleware);
  return app;
}

async function start() {
  const service = createFirmwareService({
    enabled: process.env.KIDO_FIRMWARE_ENABLED !== "0",
    root: process.env.KIDO_COMPILER_ROOT,
    queueSize: integerSetting("KIDO_FIRMWARE_QUEUE_SIZE", 4, 0, 32),
    queueTimeoutMs: integerSetting(
      "KIDO_FIRMWARE_QUEUE_TIMEOUT_MS",
      120000,
      1000,
      300000,
    ),
    timeoutMs: integerSetting(
      "KIDO_FIRMWARE_TIMEOUT_MS",
      600000,
      10000,
      1800000,
    ),
  });
  if (service.available) await service.prepare();
  const app = createFirmwareWorker(service, {
    corsOrigins:
      process.env.CORS_ORIGINS || "https://kidocodeblockly.vercel.app",
    trustProxyHops: integerSetting("TRUST_PROXY_HOPS", 0, 0, 10),
    rateLimit: integerSetting("FIRMWARE_RATE_LIMIT_PER_MINUTE", 10, 1, 1000),
  });
  const port = integerSetting("PORT", 4001, 1, 65535);
  const server = app.listen(port, process.env.HOST || "0.0.0.0");
  await once(server, "listening");
  console.log(`[Firmware] API đang lắng nghe cổng ${port}`);
  let closing = false;
  function shutdown() {
    if (closing) return;
    closing = true;
    server.close();
    setTimeout(() => server.closeAllConnections(), 10000).unref();
    void service.close();
  }
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  start().catch((error) => {
    console.error("[Firmware]", error.message);
    process.exitCode = 1;
  });
}

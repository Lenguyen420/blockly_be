import cors from "cors";
import express from "express";
import helmet from "helmet";
import { healthController } from "./controllers/healthController.js";
import { errorHandler, notFound } from "./middlewares/errorHandler.js";
import { requestLogging } from "./middlewares/requestLogging.js";
import { requireIchiUser } from "./middlewares/userAuth.js";
import { guestHttp } from "./routes/guestRouter.js";
import { iotRouter } from "./routes/iotRouter.js";

export function createApp(
  healthService,
  origins,
  devices,
  auth,
  deviceAuth,
  datastreams,
  telemetry,
  commands,
  verifyUser,
  guest,
  guestAccess = guest && guestHttp(guest, origins),
) {
  const app = express();
  const health = healthController(healthService);

  app.disable("x-powered-by");
  if (guest) app.set("trust proxy", guest.config.proxyHops);
  app.use(
    helmet(),
    requestLogging,
    cors({
      origin: Array.from(origins),
      ...(guest && { credentials: true }),
      exposedHeaders: ["Location", "X-Request-Id"],
    }),
  );
  app.get("/health", health);
  const requireUser = requireIchiUser(auth, verifyUser);
  if (guestAccess) app.use("/api/v1/iot/guest", guestAccess.router);
  app.use(
    "/api/v1/iot",
    iotRouter(
      health,
      devices,
      guestAccess ? guestAccess.authenticate(requireUser) : requireUser,
      deviceAuth,
      datastreams,
      telemetry,
      commands,
      guest,
    ),
  );
  app.use(notFound, errorHandler);

  return app;
}

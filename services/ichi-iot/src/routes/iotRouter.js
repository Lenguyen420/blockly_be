import { Router } from "express";
import { guestDashboardRouter } from "./guestDashboardRouter.js";
import { guestProjectLinkRouter } from "./guestProjectLinkRouter.js";
import { deviceRouter } from "./deviceRouter.js";

export function iotRouter(
  health,
  devices,
  requireUser,
  deviceAuth,
  datastreams,
  telemetry,
  commands,
  guest,
) {
  const router = Router();
  router.get("/health", health);
  if (guest) {
    router.use("/dashboards", guestDashboardRouter(guest, requireUser, devices, datastreams));
    router.use("/project-links", guestProjectLinkRouter(guest, requireUser, devices, datastreams));
  }
  router.use(
    "/devices",
    deviceRouter(
      devices,
      requireUser,
      deviceAuth,
      datastreams,
      telemetry,
      commands,
    ),
  );
  return router;
}

import { json, Router } from "express";
import { deviceController } from "../controllers/deviceController.js";
import { deviceAuthController } from "../controllers/deviceAuthController.js";
import { datastreamRouter } from "./datastreamRouter.js";
import { telemetryController } from "../controllers/telemetryController.js";
import { commandController } from "../controllers/commandController.js";

export function deviceRouter(
  devices,
  requireUser,
  deviceAuth,
  datastreams,
  telemetry,
  commands,
) {
  const router = Router();
  const controller = deviceController(devices);
  const tokens = deviceAuthController(deviceAuth);
  const parseBody = json({ limit: "16kb" });

  router.use((_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });
  router.use(requireUser);
  router.route("/").get(controller.list).post(parseBody, controller.create);
  router.get("/summary", controller.summary);
  router.get("/pending-deletions", controller.pendingRemovals);
  router.get("/:id/status", controller.status);
  router.post("/:id/connection/pause", tokens.pause);
  router.post("/:id/connection/resume", tokens.resume);
  router.route("/:id/token").get(tokens.status).post(tokens.issue).delete(tokens.revoke);
  router.post("/:id/token/rotate", tokens.rotate);
  if (datastreams)
    router.use("/:id/datastreams", datastreamRouter(datastreams));
  if (telemetry) {
    const readings = telemetryController(telemetry);
    router.get("/:id/state", readings.listState);
    router.get("/:id/state/:virtualPin", readings.getState);
    router.get("/:id/telemetry", readings.history);
  }
  if (commands) {
    const command = commandController(commands);
    router
      .route("/:id/commands")
      .get(command.list)
      .post(parseBody, command.create);
    router.get("/:id/commands/:commandId", command.get);
  }
  router
    .route("/:id")
    .get(controller.get)
    .patch(parseBody, controller.patch)
    .delete(controller.remove);
  return router;
}

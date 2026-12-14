import { json, Router } from "express";
import { z } from "zod";
import { boards, extensions, templates } from "../config/studioCatalog.js";
import {
  deviceController,
  resourceController,
} from "../controllers/studioController.js";
import {
  dashboardCreate,
  dashboardPatch,
  deviceCreate,
  devicePatch,
  extensionsQuery,
  projectCreate,
  projectPatch,
  recordId,
} from "../dto/studio.dto.js";
import { HttpError } from "../utils/httpError.js";

function resourceRouter(service, schemas) {
  const router = Router();
  const controller = resourceController(service, schemas);
  router.route("/").get(controller.list).post(controller.create);
  router
    .route("/:id")
    .get(controller.get)
    .patch(controller.patch)
    .delete(controller.remove);
  return router;
}

function catalogRouter(items) {
  const router = Router();
  router.get("/", (_req, res) => res.json({ data: items }));
  router.get("/:id", (req, res) => {
    const entry = items.find(({ id }) => id === req.params.id);
    if (!entry) throw new HttpError(404, "Không tìm thấy mục danh mục.");
    res.json({ data: entry });
  });
  return router;
}

export default function studioRouter(services) {
  const router = Router();
  router.use("/boards", catalogRouter(boards));
  router.use("/templates", catalogRouter(templates));
  router.get("/extensions", (req, res) => {
    const { boardId } = extensionsQuery.parse(req.query);
    res.json({
      data: extensions.filter(
        ({ entry }) => !boardId || entry.boardIds.includes(boardId),
      ),
    });
  });
  router.use(
    "/projects",
    json({ limit: "4mb" }),
    resourceRouter(services.projects, {
      id: z.uuid(),
      create: projectCreate,
      patch: projectPatch,
    }),
  );
  router.use(json({ limit: "256kb" }));
  router.use(
    "/dashboards",
    resourceRouter(services.dashboards, {
      id: recordId,
      create: dashboardCreate,
      patch: dashboardPatch,
    }),
  );

  const devices = resourceRouter(services.devices, {
    id: recordId,
    create: deviceCreate,
    patch: devicePatch,
  });
  const iot = deviceController(services.devices);
  devices.get("/:id/history", iot.history);
  devices.route("/:id/telemetry").get(iot.telemetry).post(iot.report);
  devices.route("/:id/commands").get(iot.commands).post(iot.sendCommand);
  devices.post("/:id/snapshot", iot.snapshot);
  router.use("/devices", devices);
  return router;
}

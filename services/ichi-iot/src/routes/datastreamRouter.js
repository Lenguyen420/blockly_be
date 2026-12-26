import { json, Router } from "express";
import { datastreamController } from "../controllers/datastreamController.js";

export function datastreamRouter(datastreams) {
  const router = Router({ mergeParams: true });
  const controller = datastreamController(datastreams);
  const parseBody = json({ limit: "16kb" });
  router.route("/").get(controller.list).post(parseBody, controller.create);
  router
    .route("/:virtualPin")
    .get(controller.get)
    .patch(parseBody, controller.patch)
    .delete(controller.remove);
  return router;
}

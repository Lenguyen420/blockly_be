import robolabAuthRouter from "../robolab-auth/router.js";
import roboticsRouter from "./roboticsRouter.js";
import { Router } from "express";
import healthController from "../controllers/healthController.js";
import firmwareRouter from "./firmwareRouter.js";
import studioRouter from "./studioRouter.js";

export default function appRouter(services, firmware, corsOrigins) {
  const router = Router();
  router.get("/health", healthController);
  router.use("/firmware", firmwareRouter(firmware, corsOrigins));
  router.use("/robotics", roboticsRouter());
  router.use("/robolab", robolabAuthRouter(corsOrigins));
  router.use(studioRouter(services));
  return router;
}

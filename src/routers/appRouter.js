import { Router } from "express";
import healthController from "../controllers/healthController.js";
import firmwareRouter from "./firmwareRouter.js";
import studioRouter from "./studioRouter.js";

export default function appRouter(services, firmware, corsOrigins) {
  const router = Router();
  router.get("/health", healthController);
  router.use("/firmware", firmwareRouter(firmware, corsOrigins));
  router.use(studioRouter(services));
  return router;
}

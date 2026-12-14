import { Router } from "express";
import healthController from "../controllers/healthController.js";
import studioRouter from "./studioRouter.js";

export default function appRouter(services) {
  const router = Router();
  router.get("/health", healthController);
  router.use(studioRouter(services));
  return router;
}

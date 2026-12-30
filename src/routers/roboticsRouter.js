import { Router } from "express";
import { health, capabilities } from "../controllers/roboticsController.js";
export default function roboticsRouter() {
  const router = Router();
  router.get("/health", health);
  router.get("/capabilities", capabilities);
  return router;
}

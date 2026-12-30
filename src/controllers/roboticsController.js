import { roboticsHealth } from "../dto/robotics.dto.js";
import { roboticsStatus, roboticsCapabilities } from "../services/roboticsService.js";
export function health(req, res) {
  const data = roboticsHealth.parse(roboticsStatus(req.app.locals.db));
  res.set("Cache-Control", "no-store").status(data.status === "ok" ? 200 : 503).json(data);
}
export function capabilities(_req, res) {
  res.set("Cache-Control", "no-store").json({ data: roboticsCapabilities() });
}

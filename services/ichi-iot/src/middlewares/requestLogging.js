import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { logger } from "../utils/logger.js";

export function requestLogging(req, res, next) {
  const requestId = randomUUID();
  const startedAt = performance.now();
  res.locals.requestId = requestId;
  res.set("X-Request-Id", requestId);
  res.once("finish", () => {
    logger.info("HTTP request", {
      requestId,
      method: req.method,
      status: res.statusCode,
      durationMs: Math.round(performance.now() - startedAt),
    });
  });
  next();
}

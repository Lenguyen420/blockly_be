import { json, Router } from "express";

import { firmwareGuest } from "../middlewares/firmwareGuest.js";

const loopback = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const maxLogBytes = 256 * 1024;
const httpStatuses = { invalid_request: 400, busy: 409, unavailable: 503 };

function problem(res, status, code, message) {
  res.set("Cache-Control", "no-store").status(status).json({ code, message });
}

export default function firmwareRouter(
  service,
  corsOrigins,
  guestMode = false,
) {
  const router = Router();
  const origins = new Set(
    corsOrigins
      .split(",")
      .map((origin) => origin.trim())
      .filter(Boolean),
  );

  function checkOrigin(req, res, next) {
    const origin = req.get("Origin");
    const allowed = origin ? origins.has(origin) : loopback.has(req.ip);
    if (!allowed) {
      return problem(
        res,
        403,
        "forbidden",
        "Nguồn yêu cầu chưa được phép biên dịch firmware.",
      );
    }
    next();
  }

  const guards = [checkOrigin];
  if (guestMode) {
    guards.push(firmwareGuest());
    router.post("/guest-token", ...guards, (_req, res) =>
      res.json(res.locals.guest),
    );
  }

  router.post(
    "/compile",
    ...guards,
    (req, res, next) => {
      if (!service.available) {
        return problem(
          res,
          503,
          "unavailable",
          "Dịch vụ biên dịch chưa được cấu hình cho API này.",
        );
      }
      if (!req.is("application/json")) {
        return problem(
          res,
          415,
          "unsupported_media_type",
          "Dữ liệu chương trình phải ở dạng JSON.",
        );
      }
      next();
    },
    json({ limit: "512kb" }),
    async (req, res) => {
      const request = new AbortController();
      const disconnect = () => request.abort();
      res.once("close", disconnect);
      let heartbeat;
      let logBytes = 0;

      function emit(event) {
        if (res.destroyed || res.writableEnded) return;
        if (!res.headersSent) {
          res.set({
            "Content-Type": "application/x-ndjson; charset=utf-8",
            "Cache-Control": "no-store, no-transform",
            "X-Accel-Buffering": "no",
          });
          res.flushHeaders();
          heartbeat = setInterval(() => {
            if (!res.destroyed && !res.writableEnded && !res.writableNeedDrain)
              res.write("\n");
          }, 10000);
          heartbeat.unref();
          res.once("close", () => clearInterval(heartbeat));
        }
        const line = JSON.stringify(event) + "\n";
        if (event.type === "line") {
          logBytes += Buffer.byteLength(line);
          if (logBytes > maxLogBytes || res.writableNeedDrain) return;
        }
        res.write(line);
      }

      try {
        await service.start(req.body, emit, request.signal);
      } catch (error) {
        if (res.destroyed) return;
        const status = Object.hasOwn(httpStatuses, error?.code)
          ? httpStatuses[error.code]
          : undefined;
        const message = status ? error.message : "Biên dịch firmware thất bại.";
        if (!res.headersSent) {
          if (status === 409) res.set("Retry-After", "2");
          return problem(
            res,
            status ?? 500,
            status ? error.code : "build_failed",
            message,
          );
        }
        emit({
          type: "error",
          code: status ? error.code : "build_failed",
          message,
        });
      } finally {
        res.off("close", disconnect);
        clearInterval(heartbeat);
        if (res.headersSent && !res.writableEnded && !res.destroyed) res.end();
      }
    },
  );

  router.use((error, _req, res, next) => {
    if (res.headersSent) return next(error);
    if (error.type === "entity.too.large") {
      return problem(
        res,
        413,
        "invalid_request",
        "Chương trình vượt quá 512 KiB.",
      );
    }
    if (error.type === "entity.parse.failed") {
      return problem(
        res,
        400,
        "invalid_request",
        "Yêu cầu biên dịch không phải JSON hợp lệ.",
      );
    }
    next(error);
  });

  return router;
}

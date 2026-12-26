import { ZodError } from "zod";
import { logger } from "../utils/logger.js";
import { HttpError } from "../utils/httpError.js";

export function notFound(_req, _res, next) {
  next(new HttpError(404, "Route not found."));
}

export function errorHandler(error, _req, res, next) {
  if (res.headersSent) return next(error);

  let status = 500;
  let message = "Internal server error.";
  let details;
  if (error instanceof HttpError) {
    ({ status, message } = error);
  } else if (error instanceof ZodError) {
    status = 400;
    message = "Invalid request.";
    details = error.issues.map(({ path, message }) => ({
      path: path.join("."),
      message,
    }));
  } else if (error.type === "entity.parse.failed") {
    status = 400;
    message = "Request body must contain valid JSON.";
  } else if (error.type === "entity.too.large") {
    status = 413;
    message = "Request body exceeds the allowed size.";
  } else if (
    error.type === "charset.unsupported" ||
    error.type === "encoding.unsupported"
  ) {
    status = 415;
    message = "Request body uses an unsupported charset or encoding.";
  } else if (error.code === 11000) {
    status = 409;
    message = "A device with the same identifier already exists.";
  } else if (
    [
      "MongoNetworkError",
      "MongoNetworkTimeoutError",
      "MongoServerSelectionError",
      "MongooseServerSelectionError",
    ].includes(error.name)
  ) {
    status = 503;
    message = "Ichi database is unavailable.";
  }
  const requestId = res.locals.requestId;

  if (status >= 500) {
    logger.error("HTTP request failed", { requestId, errorType: error.name });
  }

  res.status(status).json({
    statusCode: status,
    message,
    requestId,
    ...(details && { details }),
  });
}

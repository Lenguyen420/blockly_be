import { ZodError } from "zod";
import { isMongoUnavailable } from "../resilience/mongoUnavailable.js";
import { HttpError } from "../utils/httpError.js";

export default function errorMiddleware(error, _req, res, next) {
  if (res.headersSent) return next(error);

  let status = 500;
  let message = "Có lỗi máy chủ. Vui lòng thử lại.";

  if (error instanceof HttpError) {
    status = error.status;
    message = error.message;
  } else if (error instanceof ZodError) {
    status = 400;
    message = error.issues.map((issue) =>
      [issue.path.join("."), issue.message].filter(Boolean).join(": "),
    );
  } else if (error?.type === "entity.parse.failed") {
    status = 400;
    message = "Dữ liệu JSON không hợp lệ.";
  } else if (error?.type === "entity.too.large") {
    status = 413;
    message = "Dữ liệu gửi lên quá lớn.";
  } else if (error?.code === 11000) {
    status = 409;
    message = "Dữ liệu bị trùng.";
  } else if (isMongoUnavailable(error)) {
    status = 503;
    message = "Cơ sở dữ liệu chưa sẵn sàng. Vui lòng thử lại.";
    res.set("Retry-After", "1");
  } else {
    console.error("[API]", error?.name || "Error");
  }

  res.status(status).json({ statusCode: status, message });
}

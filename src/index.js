import express from "express";
import { createApp } from "./main.js";
import { HttpError } from "./utils/httpError.js";
import errorMiddleware from "./middlewares/errorMiddleware.js";

const app = express();
app.disable("x-powered-by");
let backend;

app.get("/livez", (_req, res) => res.json({ status: "ok" }));
app.use(async (req, res, next) => {
  backend ??= createApp().catch((error) => {
    backend = undefined;
    console.error("[Startup]", error.message);
    throw new HttpError(503, "Backend chưa sẵn sàng. Vui lòng thử lại.");
  });
  const application = await backend;
  if (!res.destroyed) application(req, res, next);
});
app.use(errorMiddleware);

export default app;

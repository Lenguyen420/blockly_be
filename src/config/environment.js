import dotenv from "dotenv";
import { isIP } from "node:net";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { integerSetting } from "../resilience/config.js";

const mongoUriSchema = z
  .string()
  .trim()
  .regex(/^mongodb(?:\+srv)?:\/\/\S+$/);

export function loadEnvironment() {
  dotenv.config({
    path: fileURLToPath(new URL("../../.env", import.meta.url)),
    quiet: true,
  });

  const env = process.env;
  const mongoUri = mongoUriSchema.safeParse(env.MONGODB_URI);
  if (!mongoUri.success) {
    throw new Error("Điền MONGODB_URI hợp lệ trong .env trước khi chạy.");
  }
  const mongoDnsServers = (env.MONGODB_DNS_SERVERS ?? "")
    .split(",")
    .map((server) => server.trim())
    .filter(Boolean);
  if (mongoDnsServers.some((server) => !isIP(server))) {
    throw new Error("MONGODB_DNS_SERVERS phải chứa các địa chỉ IP hợp lệ.");
  }

  return {
    mongoUri: mongoUri.data,
    mongoDnsServers,
    corsOrigins:
      env.CORS_ORIGINS ?? "http://localhost:3000,http://127.0.0.1:3000",
    protectBrowserWrites: env.ENFORCE_WRITE_ORIGINS === "1",
    trustProxyHops:
      env.VERCEL === "1" ? 1 : integerSetting("TRUST_PROXY_HOPS", 0, 0, 10),
    port: integerSetting("PORT", 4001, 0, 65535),
    host: env.HOST || "127.0.0.1",
    firmware: {
      enabled: env.KIDO_FIRMWARE_ENABLED === "1" && env.VERCEL !== "1",
      root: env.KIDO_COMPILER_ROOT?.trim(),
      timeoutMs: integerSetting(
        "KIDO_FIRMWARE_TIMEOUT_MS",
        600000,
        10000,
        1800000,
      ),
    },
  };
}

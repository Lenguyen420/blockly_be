import { isIP } from "node:net";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { loadGuestConfig } from "./guest.js";
import { loadAuthConfig } from "./auth.js";
import { loadTelemetryLimits } from "./telemetry.js";
import { loadCommandLimits } from "./commands.js";
import { loadPresenceConfig } from "./presence.js";
import { ichiDeviceIdPattern } from "../mqtt/deviceTopics.js";

function retentionSeconds(env, name, fallbackDays) {
  const days = Number(env[name] ?? fallbackDays);
  const seconds = days * 86400;
  if (!Number.isInteger(days) || days < 1 || seconds > 2147483647) {
    throw new Error(
      `${name} must be a positive whole number of days within MongoDB's TTL limit.`,
    );
  }
  return seconds;
}

function configuredSecret(env, name, fallback) {
  const fileKey = `${name}_FILE`;
  if (env[name]?.trim()) return env[name];
  if (!env[fileKey]?.trim()) return fallback;
  try {
    const contents = readFileSync(env[fileKey], "utf8").replace(/\r?\n$/, "");
    if (!contents.trim() || /[\r\n]/.test(contents)) throw new Error();
    return contents;
  } catch {
    throw new Error(
      `Set ${fileKey} to a readable, non-empty single-line secret file.`,
    );
  }
}

export function loadEnvironment() {
  const { parsed: backendEnv } = dotenv.config({
    path: fileURLToPath(new URL("../../../../.env", import.meta.url)),
    processEnv: {},
    quiet: true,
  });
  const mongoUri = (
    process.env.MONGODB_URI_FILE
      ? configuredSecret(process.env, "MONGODB_URI")
      : (process.env.MONGODB_URI ?? backendEnv?.MONGODB_URI)
  )?.trim();
  if (!mongoUri || !/^mongodb(?:\+srv)?:\/\/\S+$/.test(mongoUri)) {
    throw new Error(
      "Set a valid MONGODB_URI in the backend .env or process environment.",
    );
  }
  const mongoDnsServers = (
    process.env.MONGODB_DNS_SERVERS ??
    backendEnv?.MONGODB_DNS_SERVERS ??
    ""
  )
    .split(",")
    .map((server) => server.trim())
    .filter(Boolean);
  if (mongoDnsServers.some((server) => !isIP(server))) {
    throw new Error("MONGODB_DNS_SERVERS must contain valid IP addresses.");
  }

  const { parsed: serviceEnv } = dotenv.config({
    path: fileURLToPath(new URL("../../.env", import.meta.url)),
    processEnv: {},
    quiet: true,
  });

  const env = { ...serviceEnv, ...process.env };
  const port = Number(env.ICHI_PORT ?? 4002);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("ICHI_PORT must be an integer between 1 and 65535.");
  }

  const mqttUrl = env.ICHI_MQTT_URL ?? "mqtt://127.0.0.1:1883";
  const broker = URL.canParse(mqttUrl) ? new URL(mqttUrl) : null;
  if (
    !broker?.hostname ||
    !["mqtt:", "mqtts:"].includes(broker.protocol) ||
    broker.username ||
    broker.password
  ) {
    throw new Error(
      "ICHI_MQTT_URL must be an mqtt:// or mqtts:// URL without credentials.",
    );
  }
  const password = configuredSecret(env, "ICHI_MQTT_PASSWORD");
  if (password && !env.ICHI_MQTT_USERNAME) {
    throw new Error(
      "ICHI_MQTT_USERNAME is required when using ICHI_MQTT_PASSWORD.",
    );
  }

  const adminPassword = configuredSecret(env, "ICHI_MQTT_ADMIN_PASSWORD");
  const adminUsername = env.ICHI_MQTT_ADMIN_USERNAME || "admin";
  const username = env.ICHI_MQTT_USERNAME;
  if (
    adminPassword &&
    (!username ||
      !password ||
      username === adminUsername ||
      password === adminPassword ||
      [username, adminUsername].some(
        (value) =>
          !/^[a-zA-Z0-9_-]+$/.test(value) ||
          value === "democlient" ||
          ichiDeviceIdPattern.test(value),
      ))
  ) {
    throw new Error(
      "Ichi MQTT Dynamic Security requires separate admin and service credentials.",
    );
  }

  return {
    host: env.ICHI_HOST || "127.0.0.1",
    port,
    mongoUri,
    mongoDnsServers,
    auth: loadAuthConfig(env),
    guest: loadGuestConfig(env, configuredSecret(env, "ICHI_GUEST_SIGNING_KEY")),
    telemetryLimits: loadTelemetryLimits(env),
    commandLimits: loadCommandLimits(env),
    presence: loadPresenceConfig(env),
    retention: {
      telemetrySeconds: retentionSeconds(
        env,
        "ICHI_TELEMETRY_RETENTION_DAYS",
        30,
      ),
      commandSeconds: retentionSeconds(env, "ICHI_COMMAND_RETENTION_DAYS", 7),
    },
    mqtt: {
      url: broker.href,
      username: env.ICHI_MQTT_USERNAME || undefined,
      password,
    },
    mqttAdmin: adminPassword
      ? { url: broker.href, username: adminUsername, password: adminPassword }
      : null,
    corsOrigins: new Set(
      (env.ICHI_CORS_ORIGINS ?? "")
        .split(",")
        .map((origin) => origin.trim())
        .filter(Boolean),
    ),
  };
}

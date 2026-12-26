function seconds(env, key, fallback) {
  const value = Number(env[key] ?? fallback);
  if (!Number.isInteger(value) || value < 1 || value > 86400)
    throw new Error(`${key} must be an integer between 1 and 86400.`);
  return value * 1000;
}

export function loadPresenceConfig(env) {
  const intervalMs = seconds(env, "ICHI_HEARTBEAT_INTERVAL_SECONDS", 30);
  const timeoutMs = seconds(env, "ICHI_HEARTBEAT_TIMEOUT_SECONDS", 90);
  if (timeoutMs <= intervalMs)
    throw new Error(
      "ICHI_HEARTBEAT_TIMEOUT_SECONDS must exceed ICHI_HEARTBEAT_INTERVAL_SECONDS.",
    );
  return { intervalMs, timeoutMs };
}

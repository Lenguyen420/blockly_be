function integer(env, name, fallback, min, max) {
  const value = Number(env[name] ?? fallback);
  if (!Number.isInteger(value) || value < min || value > max)
    throw new Error(`${name} must be between ${min} and ${max}.`);
  return value;
}

export function loadGuestConfig(env, secret) {
  if (!secret) return null;
  if (!/^[A-Za-z0-9_-]{43,128}$/.test(secret) || Buffer.from(secret, "base64url").length < 32)
    throw new Error("Set ICHI_GUEST_SIGNING_KEY to at least 32 random bytes encoded as base64url.");
  const production = env.NODE_ENV === "production";
  return {
    key: Buffer.from(secret, "base64url"),
    secure: production,
    accessSeconds: integer(env, "ICHI_GUEST_ACCESS_SECONDS", 300, 10, 900),
    sessionDays: integer(env, "ICHI_GUEST_SESSION_DAYS", 30, 1, 90),
    proxyHops: integer(env, "ICHI_GUEST_TRUST_PROXY_HOPS", 0, 0, 3),
    deviceQuota: integer(env, "ICHI_GUEST_DEVICE_QUOTA", 5, 1, 20),
    dashboardQuota: integer(env, "ICHI_GUEST_DASHBOARD_QUOTA", 10, 1, 25),
    requestsPerMinute: integer(env, "ICHI_GUEST_REQUESTS_PER_MINUTE", 240, 10, 2000),
    sessionsPerIpHour: integer(env, "ICHI_GUEST_SESSIONS_PER_IP_HOUR", 20, 1, 500),
    telemetryRowsPerDay: integer(env, "ICHI_GUEST_TELEMETRY_ROWS_PER_DAY", 10000, 64, 1000000),
  };
}

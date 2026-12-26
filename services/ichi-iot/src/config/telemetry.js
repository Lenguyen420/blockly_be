function integer(env, key, fallback, max) {
  const value = Number(env[key] ?? fallback);
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new Error(`${key} must be an integer from 1 to ${max}.`);
  }
  return value;
}

export function loadTelemetryLimits(env) {
  return {
    maxBytes: integer(env, "ICHI_TELEMETRY_MAX_BYTES", 8192, 65536),
    maxPins: integer(env, "ICHI_TELEMETRY_MAX_PINS", 32, 256),
    concurrency: integer(env, "ICHI_TELEMETRY_CONCURRENCY", 4, 16),
    stateBatchSize: integer(env, "ICHI_TELEMETRY_STATE_BATCH_SIZE", 16, 256),
    messagesPerMinute: integer(
      env,
      "ICHI_TELEMETRY_MESSAGES_PER_MINUTE",
      60,
      6000,
    ),
  };
}

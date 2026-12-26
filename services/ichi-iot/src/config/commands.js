function integer(env, key, fallback, min, max) {
  const value = Number(env[key] ?? fallback);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${key} must be an integer from ${min} to ${max}.`);
  }
  return value;
}

export function loadCommandLimits(env) {
  return {
    ttlMs: integer(env, "ICHI_COMMAND_TTL_MS", 30000, 1, 120000),
    retryMs: integer(env, "ICHI_COMMAND_RETRY_MS", 2500, 250, 60000),
    maxAttempts: integer(env, "ICHI_COMMAND_MAX_ATTEMPTS", 3, 1, 10),
    perMinute: integer(env, "ICHI_COMMANDS_PER_MINUTE", 20, 1, 600),
  };
}

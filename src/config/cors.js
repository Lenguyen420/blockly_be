export function corsOptions(config) {
  const origins = new Set(
    config.corsOrigins
      .split(",")
      .map((origin) => origin.trim())
      .filter(Boolean),
  );

  return {
    origin(origin, callback) {
      callback(null, origins.has(origin));
    },
    exposedHeaders: ["X-Studio-Revision", "Retry-After"],
  };
}

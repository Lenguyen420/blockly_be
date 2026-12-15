function allowedOrigins(csv) {
  return new Set(
    csv
      .split(",")
      .map((origin) => origin.trim())
      .filter(Boolean),
  );
}

export function protectBrowserWrites(corsOrigins) {
  const origins = allowedOrigins(corsOrigins);
  const safeMethods = new Set(["GET", "HEAD", "OPTIONS"]);
  return (req, res, next) => {
    const origin = req.get("Origin");
    if (
      origin !== undefined &&
      !safeMethods.has(req.method) &&
      !origins.has(origin)
    ) {
      return res.status(403).json({
        statusCode: 403,
        message: "Nguồn yêu cầu chưa được phép thay đổi dữ liệu.",
      });
    }
    next();
  };
}

export function corsOptions(config) {
  const origins = allowedOrigins(config.corsOrigins);

  return {
    origin(origin, callback) {
      callback(null, origins.has(origin));
    },
    exposedHeaders: ["X-Studio-Revision", "Retry-After"],
  };
}

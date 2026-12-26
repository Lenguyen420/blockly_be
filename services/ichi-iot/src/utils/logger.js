function write(level, message, fields) {
  console[level](
    JSON.stringify({
      time: new Date().toISOString(),
      service: "ichi-iot",
      level,
      message,
      ...fields,
    }),
  );
}

export const logger = {
  info: (message, fields) => write("info", message, fields),
  warn: (message, fields) => write("warn", message, fields),
  error: (message, fields) => write("error", message, fields),
};

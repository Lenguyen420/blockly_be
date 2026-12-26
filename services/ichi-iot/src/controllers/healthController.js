export function healthController(healthService) {
  return (_req, res) => {
    const result = healthService.check();
    res
      .set("Cache-Control", "no-store")
      .status(result.status === "ok" ? 200 : 503)
      .json(result);
  };
}

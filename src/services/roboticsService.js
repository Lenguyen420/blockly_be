export function roboticsStatus(connection) {
  const connected = connection?.readyState === 1;
  return { status: connected ? "ok" : "unavailable", service: "robolab", database: connected ? "connected" : "unavailable" };
}
export function roboticsCapabilities() {
  return { apiVersion: 1, storage: "local-only", projects: false, lessons: false, assets: false, assessment: false, authentication: false };
}

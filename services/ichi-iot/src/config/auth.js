export function loadAuthConfig(env) {
  const issuer = env.ICHI_AUTH_ISSUER?.trim();
  const audience = env.ICHI_AUTH_AUDIENCE?.trim();
  const jwksUri = env.ICHI_AUTH_JWKS_URL?.trim();
  if (!issuer && !audience && !jwksUri) return null;

  const jwksUrl = jwksUri && URL.canParse(jwksUri) ? new URL(jwksUri) : null;
  const loopback = ["127.0.0.1", "[::1]", "localhost"];
  if (
    !issuer ||
    !audience ||
    !jwksUrl ||
    jwksUrl.username ||
    jwksUrl.password ||
    (jwksUrl.protocol !== "https:" &&
      !(jwksUrl.protocol === "http:" && loopback.includes(jwksUrl.hostname)))
  ) {
    throw new Error(
      "Set ICHI_AUTH_ISSUER, ICHI_AUTH_AUDIENCE and a trusted ICHI_AUTH_JWKS_URL (HTTPS or loopback HTTP).",
    );
  }
  return { issuer, audience, jwksUrl };
}

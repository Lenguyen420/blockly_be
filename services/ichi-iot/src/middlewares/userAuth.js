import { createRemoteJWKSet, jwtVerify } from "jose";
import { guestIdPattern } from "../services/guestSessions.js";
import { HttpError } from "../utils/httpError.js";

const invalidTokenCodes = new Set([
  "ERR_JWT_EXPIRED",
  "ERR_JWT_CLAIM_VALIDATION_FAILED",
  "ERR_JWT_INVALID",
  "ERR_JWS_INVALID",
  "ERR_JWS_SIGNATURE_VERIFICATION_FAILED",
  "ERR_JOSE_ALG_NOT_ALLOWED",
  "ERR_JWKS_NO_MATCHING_KEY",
]);

const unauthorized = () =>
  new HttpError(401, "A valid Ichi access token is required.");

export function createIchiUserVerifier(config) {
  const keys =
    config && createRemoteJWKSet(config.jwksUrl, { timeoutDuration: 3000 });

  return async (token) => {
    if (!keys)
      throw new HttpError(503, "Ichi user authentication is not configured.");

    if (typeof token !== "string" || !/^[A-Za-z0-9._-]+$/.test(token))
      throw unauthorized();

    let payload;
    try {
      ({ payload } = await jwtVerify(token, keys, {
        issuer: config.issuer,
        audience: config.audience,
        algorithms: ["RS256", "ES256"],
        requiredClaims: ["sub", "exp"],
      }));
    } catch (error) {
      if (invalidTokenCodes.has(error.code)) throw unauthorized();
      throw new HttpError(503, "Ichi user authentication is unavailable.");
    }

    const ownerId = payload.sub;
    if (
      typeof ownerId !== "string" ||
      !ownerId ||
      guestIdPattern.test(ownerId) ||
      ownerId.length > 100 ||
      ownerId.trim() !== ownerId
    ) {
      throw unauthorized();
    }
    return { ownerId, expiresAt: payload.exp * 1000 };
  };
}

export function requireIchiUser(
  config,
  verify = createIchiUserVerifier(config),
) {
  return async (req, res, next) => {
    const token = /^Bearer ([A-Za-z0-9._-]+)$/i.exec(
      req.get("Authorization") ?? "",
    )?.[1];
    try {
      const { ownerId } = await verify(token);
      res.locals.ownerId = ownerId;
      next();
    } catch (error) {
      if (error.status === 401) res.set("WWW-Authenticate", "Bearer");
      throw error;
    }
  };
}

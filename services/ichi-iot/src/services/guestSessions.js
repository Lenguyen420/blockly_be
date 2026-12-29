import { createHash, randomBytes, randomUUID } from "node:crypto";
import { jwtVerify, SignJWT } from "jose";
import { HttpError } from "../utils/httpError.js";

export const guestIdPattern = /^guest:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const credentialPattern = /^(guest:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})\.([A-Za-z0-9_-]{43})$/;
const audience = "ichi-iot:guest";
const issuer = "ichi-iot";
const invalid = () => new HttpError(401, "A valid Ichi Guest Session is required.");
const digest = (value) => createHash("sha256").update(value).digest("hex");
const secret = () => randomBytes(32).toString("base64url");
const write = { writeConcern: { w: "majority" } };
const day = 86400000;

export async function createGuestSessions(db, config) {
  if (!config) return null;
  const guests = db.collection("ichi_guests");
  const limits = db.collection("ichi_guest_limits");
  await limits.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });

  function newSession(now) {
    const refresh = secret();
    return {
      refresh,
      session: {
        version: randomUUID(),
        refreshHash: digest(refresh),
        expiresAt: new Date(now.getTime() + config.sessionDays * day),
      },
    };
  }

  async function credentials(ownerId, session, refresh, now) {
    const issued = Math.floor(now.getTime() / 1000);
    const exp = Math.min(issued + config.accessSeconds, Math.floor(session.expiresAt.getTime() / 1000));
    const access = await new SignJWT({ sid: session.version })
      .setProtectedHeader({ alg: "HS256", typ: "ichi-guest+jwt" })
      .setIssuer(issuer).setAudience(audience).setSubject(ownerId)
      .setIssuedAt(issued).setExpirationTime(exp).sign(config.key);
    return { ownerId, access, refresh: `${ownerId}.${refresh}`, accessExpiresAt: exp * 1000, expiresAt: session.expiresAt };
  }

  function activeFilter(ownerId, version) {
    return { _id: ownerId, "session.version": version, "session.expiresAt": { $gt: new Date() } };
  }

  function proof(credential, kind, now) {
    const match = credentialPattern.exec(credential ?? "");
    if (!match) throw invalid();
    const [, ownerId, value] = match;
    const filter = kind === "recovery"
      ? { "recovery.hash": digest(value), "recovery.expiresAt": { $gt: now } }
      : { "session.refreshHash": digest(value), "session.expiresAt": { $gt: now } };
    return { _id: ownerId, ...filter };
  }

  async function budget(scope, identity, limit, windowMs, cost = 1) {
    const window = Math.floor(Date.now() / windowMs);
    const key = `${scope}:${digest(identity)}:${window}`;
    const filter = { _id: key };
    try {
      await limits.updateOne(filter, { $setOnInsert: { used: 0, expiresAt: new Date((window + 2) * windowMs) } }, { ...write, upsert: true });
    } catch (error) {
      if (error.code !== 11000) throw error;
    }
    return (await limits.updateOne({ ...filter, used: { $lte: limit - cost } }, { $inc: { used: cost } }, write)).modifiedCount === 1;
  }

  return {
    config,
    guests,
    async create() {
      const now = new Date();
      const ownerId = `guest:${randomUUID()}`;
      const { session, refresh } = newSession(now);
      const result = await credentials(ownerId, session, refresh, now);
      await guests.insertOne({ _id: ownerId, session, dashboards: [], createdAt: now }, write);
      return result;
    },
    async verify(token) {
      if (typeof token !== "string" || token.length > 2048) throw invalid();
      let payload;
      try {
        ({ payload } = await jwtVerify(token, config.key, {
          algorithms: ["HS256"], typ: "ichi-guest+jwt", issuer, audience,
          requiredClaims: ["sub", "sid", "iat", "exp"],
        }));
      } catch {
        throw invalid();
      }
      if (typeof payload.sub !== "string" || !guestIdPattern.test(payload.sub) || typeof payload.sid !== "string")
        throw invalid();
      const expiresAt = payload.exp * 1000;
      const isActive = async () => Boolean(await guests.findOne(
        activeFilter(payload.sub, payload.sid), { projection: { _id: 1 }, readPreference: "primary" },
      ));
      if (!(await isActive())) throw invalid();
      return { ownerId: payload.sub, version: payload.sid, expiresAt, isActive };
    },
    async refresh(credential) {
      const now = new Date();
      const filter = proof(credential, "refresh", now);
      const owned = await guests.findOne(filter, { projection: { "session.version": 1, "session.expiresAt": 1 }, readPreference: "primary" });
      if (!owned || owned.session.expiresAt.getTime() - now.getTime() < 1000) throw invalid();
      const refresh = secret();
      const expiresAt = new Date(now.getTime() + config.sessionDays * day);
      const result = await credentials(owned._id, { ...owned.session, expiresAt }, refresh, now);
      const changed = await guests.updateOne(filter, {
        $set: { "session.refreshHash": digest(refresh), "session.expiresAt": expiresAt },
      }, write);
      if (!changed.modifiedCount) throw invalid();
      return result;
    },
    async revoke(user, credential) {
      const filter = user ? activeFilter(user.ownerId, user.version) : proof(credential, "refresh", new Date());
      if (!(await guests.updateOne(filter, { $unset: { session: "" } }, write)).modifiedCount) throw invalid();
    },
    async issueRecovery(user) {
      const code = secret();
      const expiresAt = new Date(Date.now() + 90 * day);
      const changed = await guests.updateOne(activeFilter(user.ownerId, user.version),
        { $set: { recovery: { hash: digest(code), expiresAt } } }, write);
      if (!changed.modifiedCount) throw invalid();
      return { code: `${user.ownerId}.${code}`, expiresAt };
    },
    async recover(code) {
      const now = new Date();
      const filter = proof(code, "recovery", now);
      const { session, refresh } = newSession(now);
      const result = await credentials(filter._id, session, refresh, now);
      const changed = await guests.updateOne(filter, { $set: { session }, $unset: { recovery: "" } }, write);
      if (!changed.modifiedCount) throw invalid();
      return result;
    },
    async enforceRate(scope, identity, limit, windowMs) {
      if (!(await budget(scope, identity, limit, windowMs)))
        throw new HttpError(429, "Ichi Guest Session rate limit exceeded.");
    },
    allowTelemetry(ownerId, cost) {
      return budget("telemetry", ownerId, config.telemetryRowsPerDay, day, cost);
    },
  };
}

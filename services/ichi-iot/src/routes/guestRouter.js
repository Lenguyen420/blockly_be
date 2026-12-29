import { json, Router } from "express";
import { z } from "zod";
import { HttpError } from "../utils/httpError.js";

export function guestHttp(guest, origins) {
  const { config } = guest;
  const prefix = config.secure ? "__Host-" : "";
  const accessName = prefix + "ichi_guest_access";
  const refreshName = prefix + "ichi_guest_refresh";
  const options = { httpOnly: true, sameSite: "strict", secure: config.secure, path: "/" };
  const router = Router();

  function cookie(headers, name) {
    const values = (headers.cookie ?? "").split(";").map((part) => part.trim()).filter((part) => part.startsWith(name + "="));
    if (values.length !== 1) return undefined;
    try { return decodeURIComponent(values[0].slice(name.length + 1)); }
    catch { return undefined; }
  }

  function verify(headers) {
    return guest.verify(cookie(headers, accessName));
  }

  function expectedOwner(req, ownerId) {
    const expected = req.get("X-Ichi-Guest-Owner");
    if (expected !== undefined && expected !== ownerId)
      throw new HttpError(409, "The Guest Session changed. Reload the Ichi Dashboard.");
  }

  function requireOrigin(req) {
    if (!origins.has(req.get("Origin")) || req.get("X-Ichi-Guest") !== "1")
      throw new HttpError(403, "Ichi Guest request origin is not allowed.");
  }

  async function optionalUser(req) {
    try { return await verify(req.headers); }
    catch (error) {
      if (error.status !== 401) throw error;
      return null;
    }
  }

  function send(res, session, status = 200) {
    res.cookie(accessName, session.access, { ...options, expires: new Date(session.accessExpiresAt) });
    res.cookie(refreshName, session.refresh, { ...options, expires: session.expiresAt });
    res.status(status).json({ data: { guestId: session.ownerId, accessExpiresAt: session.accessExpiresAt } });
  }

  router.use((req, res, next) => {
    res.set("Cache-Control", "no-store");
    requireOrigin(req);
    next();
  });
  router.post("/session", async (req, res) => {
    const user = await optionalUser(req);
    if (user) return res.json({ data: { guestId: user.ownerId, accessExpiresAt: user.expiresAt } });
    const refresh = cookie(req.headers, refreshName);
    if (refresh) {
      await guest.enforceRate("refresh", req.ip, 120, 60000);
      try {
        return send(res, await guest.refresh(refresh));
      } catch (error) {
        // Only an unbound bootstrap may replace an expired or revoked cookie.
        if (error.status !== 401 || req.get("X-Ichi-Guest-Owner") !== undefined) throw error;
      }
    }
    await guest.enforceRate("issue", req.ip, config.sessionsPerIpHour, 3600000);
    send(res, await guest.create(), 201);
  });
  router.post("/session/refresh", async (req, res) => {
    const user = await optionalUser(req);
    const refresh = cookie(req.headers, refreshName);
    if (user || refresh) expectedOwner(req, user?.ownerId ?? refresh.split(".")[0]);
    if (user && (user.expiresAt > Date.now() + 5000 || !refresh))
      return res.json({ data: { guestId: user.ownerId, accessExpiresAt: user.expiresAt } });
    if (user && refresh.split(".")[0] !== user.ownerId)
      throw new HttpError(401, "A valid Ichi Guest Session is required.");
    await guest.enforceRate("refresh", req.ip, 120, 60000);
    send(res, await guest.refresh(refresh));
  });
  router.delete("/session", async (req, res) => {
    try {
      const user = await optionalUser(req);
      const refresh = cookie(req.headers, refreshName);
      if (user || refresh) expectedOwner(req, user?.ownerId ?? refresh.split(".")[0]);
      await guest.revoke(user, refresh);
    }
    catch (error) { if (error.status !== 401) throw error; }
    res.clearCookie(accessName, options).clearCookie(refreshName, options).sendStatus(204);
  });
  router.post("/recovery-code", async (req, res) => {
    const user = await verify(req.headers);
    expectedOwner(req, user.ownerId);
    await guest.enforceRate("recovery-code", user.ownerId, 5, 3600000);
    res.status(201).json({ data: await guest.issueRecovery(user) });
  });
  router.post("/recover", json({ limit: "1kb" }), async (req, res) => {
    await guest.enforceRate("recover", req.ip, 10, 3600000);
    const { code } = z.strictObject({ code: z.string().max(100) }).parse(req.body);
    send(res, await guest.recover(code));
  });

  function authenticate(legacy) {
    return async (req, res, next) => {
      if (req.get("Authorization")) return legacy(req, res, next);
      if (!["GET", "HEAD"].includes(req.method)) requireOrigin(req);
      const user = await verify(req.headers);
      await guest.enforceRate("api", user.ownerId, config.requestsPerMinute, 60000);
      expectedOwner(req, user.ownerId);
      res.locals.ownerId = user.ownerId;
      res.locals.guest = user;
      next();
    };
  }

  return { router, authenticate, verifySocket: (headers) => {
    if (!origins.has(headers.origin)) throw new HttpError(401);
    return verify(headers);
  } };
}

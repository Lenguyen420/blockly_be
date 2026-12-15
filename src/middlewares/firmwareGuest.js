import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

const lifetime = 300;

export function firmwareGuest() {
  // One worker per container. Restarting it invalidates outstanding tokens.
  const key = randomBytes(32);
  return (req, res, next) => {
    const sign = (payload) =>
      createHmac("sha256", key)
        .update(JSON.stringify([payload, req.ip, req.get("Origin")]))
        .digest("base64url");
    const now = Math.floor(Date.now() / 1000);
    let token = req.get("X-Guest-Token");
    let expiresAt;
    res.set("Cache-Control", "no-store");
    if (token === undefined) {
      expiresAt = now + lifetime;
      const payload = expiresAt + "." + randomBytes(16).toString("base64url");
      token = payload + "." + sign(payload);
    } else {
      const match = /^(\d{10})\.([\w-]{22})\.([\w-]{43})$/.exec(token);
      if (
        !match ||
        Number(match[1]) <= now ||
        !timingSafeEqual(
          Buffer.from(match[3]),
          Buffer.from(sign(match[1] + "." + match[2])),
        )
      ) {
        return res.status(401).json({
          code: "forbidden",
          message: "Guest token không hợp lệ hoặc đã hết hạn.",
        });
      }
      expiresAt = Number(match[1]);
    }
    res.set("X-Guest-Token", token);
    res.locals.guest = { token, expiresAt };
    next();
  };
}

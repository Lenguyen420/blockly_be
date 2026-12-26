import { HttpError } from "../utils/httpError.js";
import { deviceId as validateId } from "../validation/device.js";

export function deviceAuthController(credentials) {
  function read(req, res) {
    if (!credentials)
      throw new HttpError(
        503,
        "Ichi MQTT device authentication is unavailable.",
      );
    return [res.locals.ownerId, validateId.parse(req.params.id)];
  }

  return {
    async pause(req, res) {
      res.json({ data: await credentials.setPaused(...read(req, res), true) });
    },
    async resume(req, res) {
      res.json({ data: await credentials.setPaused(...read(req, res), false) });
    },
    async status(req, res) {
      const args = read(req, res);
      res.json({ data: await credentials.status(...args) });
    },
    async issue(req, res) {
      const args = read(req, res);
      res.status(201).json({ data: await credentials.issue(...args) });
    },
    async rotate(req, res) {
      const args = read(req, res);
      res.json({ data: await credentials.rotate(...args) });
    },
    async revoke(req, res) {
      const args = read(req, res);
      await credentials.revoke(...args);
      res.sendStatus(204);
    },
  };
}

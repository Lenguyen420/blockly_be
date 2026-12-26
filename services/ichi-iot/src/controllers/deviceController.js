import * as validation from "../validation/device.js";
import { HttpError } from "../utils/httpError.js";

export function deviceController(devices) {
  const readId = (req) => validation.deviceId.parse(req.params.id);
  return {
    async create(req, res) {
      const data = await devices.create(
        res.locals.ownerId,
        validation.createDevice.parse(req.body),
      );
      res
        .location(`/api/v1/iot/devices/${encodeURIComponent(data.deviceId)}`)
        .status(201)
        .json({ data });
    },

    async list(req, res) {
      res.json(
        await devices.list(
          res.locals.ownerId,
          validation.listDevices.parse(req.query),
        ),
      );
    },

    async get(req, res) {
      res.json({ data: await devices.get(res.locals.ownerId, readId(req)) });
    },
    async status(req, res) {
      res.json({
        data: await devices.getStatus(res.locals.ownerId, readId(req)),
      });
    },
    async summary(_req, res) {
      res.json({ data: await devices.summary(res.locals.ownerId) });
    },

    async pendingRemovals(_req, res) {
      if (!res.locals.guest) throw new HttpError(403, "An Ichi Guest Session is required.");
      res.json({ data: await devices.pendingRemovals(res.locals.ownerId) });
    },

    async patch(req, res) {
      res.json({
        data: await devices.patch(
          res.locals.ownerId,
          readId(req),
          validation.patchDevice.parse(req.body),
        ),
      });
    },

    async remove(req, res) {
      await devices.remove(res.locals.ownerId, readId(req));
      res.sendStatus(204);
    },
  };
}

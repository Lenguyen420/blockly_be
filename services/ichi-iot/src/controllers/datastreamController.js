import { deviceId } from "../validation/device.js";
import * as validation from "../validation/datastream.js";

export function datastreamController(datastreams) {
  const device = (req, res) => [
    res.locals.ownerId,
    deviceId.parse(req.params.id),
  ];
  const pin = (req, res) => [
    ...device(req, res),
    validation.virtualPin.parse(req.params.virtualPin),
  ];
  return {
    async create(req, res) {
      const data = await datastreams.create(
        ...device(req, res),
        validation.createDatastream.parse(req.body),
      );
      const location = `/api/v1/iot/devices/${encodeURIComponent(data.deviceId)}/datastreams/${data.virtualPin}`;
      res.location(location).status(201).json({ data });
    },
    async list(req, res) {
      res.json(
        await datastreams.list(
          ...device(req, res),
          validation.listDatastreams.parse(req.query),
        ),
      );
    },
    async get(req, res) {
      res.json({ data: await datastreams.get(...pin(req, res)) });
    },
    async patch(req, res) {
      res.json({
        data: await datastreams.patch(
          ...pin(req, res),
          validation.patchDatastream.parse(req.body),
        ),
      });
    },
    async remove(req, res) {
      await datastreams.remove(...pin(req, res));
      res.sendStatus(204);
    },
  };
}

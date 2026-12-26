import { deviceId } from "../validation/device.js";
import { virtualPin } from "../validation/datastream.js";
import { historyQuery } from "../validation/telemetry.js";

export function telemetryController(telemetry) {
  const device = (req, res) => [
    res.locals.ownerId,
    deviceId.parse(req.params.id),
  ];
  return {
    async listState(req, res) {
      res.json({ data: await telemetry.listState(...device(req, res)) });
    },
    async getState(req, res) {
      res.json({
        data: await telemetry.getState(
          ...device(req, res),
          virtualPin.parse(req.params.virtualPin),
        ),
      });
    },
    async history(req, res) {
      res.json(
        await telemetry.history(
          ...device(req, res),
          historyQuery.parse(req.query),
        ),
      );
    },
  };
}

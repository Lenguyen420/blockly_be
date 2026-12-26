import { deviceId } from "../validation/device.js";
import {
  commandHistory,
  commandId,
  createCommand,
} from "../validation/command.js";

export function commandController(commands) {
  const device = (req, res) => [
    res.locals.ownerId,
    deviceId.parse(req.params.id),
  ];
  return {
    async create(req, res) {
      const data = await commands.create(
        ...device(req, res),
        createCommand.parse(req.body),
      );
      res
        .status(202)
        .location(
          `/api/v1/iot/devices/${data.deviceId}/commands/${data.commandId}`,
        )
        .json({ data });
    },
    async list(req, res) {
      res.json(
        await commands.list(
          ...device(req, res),
          commandHistory.parse(req.query),
        ),
      );
    },
    async get(req, res) {
      res.json({
        data: await commands.get(
          ...device(req, res),
          commandId.parse(req.params.commandId),
        ),
      });
    },
  };
}

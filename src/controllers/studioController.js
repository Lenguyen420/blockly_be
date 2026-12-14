import {
  pagingQuery,
  recordId,
  commandInput,
  telemetryInput,
} from "../dto/studio.dto.js";

export function resourceController(service, { id, create, patch }) {
  const readId = (req) => id.parse(req.params.id);
  return {
    list: async (req, res) =>
      res.json(await service.list(pagingQuery.parse(req.query))),
    get: async (req, res) => {
      const { data, revision } = await service.get(readId(req));
      res.set("X-Studio-Revision", revision).json({ data });
    },
    create: async (req, res) =>
      res
        .status(201)
        .json({ data: await service.create(create.parse(req.body)) }),
    patch: async (req, res) =>
      res.json({
        data: await service.patch(
          readId(req),
          patch.parse(req.body),
          req.get("X-Studio-Revision"),
        ),
      }),
    remove: async (req, res) => {
      await service.remove(readId(req));
      res.sendStatus(204);
    },
  };
}

export function deviceController(service) {
  const readId = (req) => recordId.parse(req.params.id);
  return {
    history: async (req, res) =>
      res.json({ data: await service.history(readId(req)) }),
    telemetry: async (req, res) =>
      res.json({ data: (await service.history(readId(req))).telemetry }),
    commands: async (req, res) =>
      res.json({ data: (await service.history(readId(req))).commands }),
    report: async (req, res) =>
      res.json({
        data: await service.reportTelemetry(
          readId(req),
          telemetryInput.parse(req.body),
        ),
      }),
    sendCommand: async (req, res) =>
      res.json({
        data: await service.sendCommand(
          readId(req),
          commandInput.parse(req.body),
        ),
      }),
    snapshot: async (req, res) =>
      res.json({ data: await service.snapshot(readId(req)) }),
  };
}

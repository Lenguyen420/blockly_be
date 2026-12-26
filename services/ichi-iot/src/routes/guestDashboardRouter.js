import { json, Router } from "express";
import { z } from "zod";
import { HttpError } from "../utils/httpError.js";
import { canBindDatastreamWidget } from "../services/virtualPinService.js";
import { virtualPin } from "../validation/datastream.js";

const id = z.uuid();
const deviceId = z.string().regex(/^ichi-[0-9a-f-]{36}$/);
const layout = z.strictObject({
  x: z.int().min(0).max(11), y: z.int().min(0).max(2400),
  w: z.int().min(1).max(12), h: z.int().min(2).max(12),
});
const columns = { lg: 12, md: 8, sm: 4 };
function validateWidth(box, previous, breakpoint) {
  if (box.x + box.w > columns[breakpoint] &&
      (box.x !== previous?.x || box.w !== previous?.w))
    throw new HttpError(400, `Widget exceeds the ${breakpoint} dashboard grid width.`);
}
const widget = z.strictObject({
  id, deviceId, channelId: virtualPin, layout,
  type: z.enum(["switch", "button", "slider", "gauge", "value", "line-chart", "led", "terminal", "text-input"]),
  config: z.strictObject({ title: z.string().trim().min(1).max(90) }),
});
const dashboard = z.strictObject({
  id, deviceId, name: z.string().trim().min(1).max(100),
  widgets: z.array(widget).max(60),
  layouts: z.partialRecord(z.enum(["lg", "md", "sm"]), z.record(id, layout)),
}).refine(({ widgets, layouts }) => {
  const ids = new Set(widgets.map((item) => item.id));
  return ids.size === widgets.length &&
    Object.values(layouts).every((positions) => Object.keys(positions).every((key) => ids.has(key)));
}, "Invalid dashboard widget layout.");
const write = { writeConcern: { w: "majority" } };
const missing = () => new HttpError(404, "Dashboard not found.");
function routeId(req) {
  const result = id.safeParse(req.params.id);
  if (!result.success) throw missing();
  return result.data;
}

export function guestDashboardRouter({ guests, config }, requireUser, devices, datastreams) {
  const router = Router();
  const body = json({ limit: "32kb" });

  router.use((_req, res, next) => { res.set("Cache-Control", "no-store"); next(); });
  router.use(requireUser, (_req, res, next) => {
    if (!res.locals.guest) throw new HttpError(403, "An Ichi Guest Session is required.");
    next();
  });

  function session(res) {
    const { ownerId, version } = res.locals.guest;
    return { _id: ownerId, "session.version": version, "session.expiresAt": { $gt: new Date() } };
  }
  async function read(filter, projection) {
    const result = await guests.findOne(filter, { projection, readPreference: "primary" });
    return result?.dashboards;
  }
  async function validate(req, res, current) {
    const item = dashboard.parse(req.body);
    for (const [breakpoint, positions] of Object.entries(item.layouts)) {
      for (const [widgetId, position] of Object.entries(positions))
        validateWidth(position, current?.layouts?.[breakpoint]?.[widgetId], breakpoint);
    }
    // Keep an unchanged primary binding editable after its device is deleted.
    if (item.deviceId !== current?.deviceId) await devices.get(res.locals.ownerId, item.deviceId);
    const existingWidgets = new Map(current?.widgets.map((widget) => [widget.id, widget]));
    const validatedPins = new Map();
    for (const widget of item.widgets) {
      const previous = existingWidgets.get(widget.id);
      validateWidth(widget.layout, previous?.layout, "lg");
      if (previous?.deviceId === widget.deviceId && previous.channelId === widget.channelId && previous.type === widget.type)
        continue;
      const key = widget.deviceId + ":" + widget.channelId;
      if (!validatedPins.has(key))
        validatedPins.set(key, await datastreams.get(res.locals.ownerId, widget.deviceId, widget.channelId));
      if (!canBindDatastreamWidget(widget.type, validatedPins.get(key)))
        throw new HttpError(400, "Datastream type or direction is incompatible with this widget.");
    }
    return item;
  }

  router.get("/", async (_req, res) => {
    const data = await read(session(res), { dashboards: 1 });
    if (!data) throw new HttpError(401, "Guest Session expired.");
    res.json({ data });
  });
  router.post("/", body, async (req, res) => {
    const data = await validate(req, res);
    const result = await guests.updateOne({
      ...session(res),
      "dashboards.id": { $ne: data.id },
      [`dashboards.${config.dashboardQuota - 1}`]: { $exists: false },
    }, { $push: { dashboards: data } }, write);
    if (!result.modifiedCount) throw new HttpError(409, "Guest dashboard quota reached or ID already exists.");
    res.status(201).json({ data });
  });
  router.get("/:id", async (req, res) => {
    const key = routeId(req);
    const [data] = await read({ ...session(res), "dashboards.id": key }, { "dashboards.$": 1 }) ?? [];
    if (!data) throw missing();
    res.json({ data });
  });
  router.put("/:id", body, async (req, res) => {
    const key = routeId(req);
    const filter = { ...session(res), "dashboards.id": key };
    const [current] = await read(filter, { "dashboards.$": 1 }) ?? [];
    if (!current) throw missing();
    const data = await validate(req, res, current);
    if (data.id !== key) throw new HttpError(400, "Dashboard ID does not match.");
    const result = await guests.updateOne(filter, { $set: { "dashboards.$": data } }, write);
    if (!result.matchedCount) throw missing();
    res.json({ data });
  });
  router.delete("/:id", async (req, res) => {
    const key = routeId(req);
    const result = await guests.updateOne({ ...session(res), "dashboards.id": key },
      { $pull: { dashboards: { id: key } } }, write);
    if (!result.modifiedCount) throw missing();
    res.sendStatus(204);
  });
  return router;
}

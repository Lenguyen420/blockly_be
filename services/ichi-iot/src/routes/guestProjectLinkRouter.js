import { json, Router } from "express";
import { z } from "zod";
import { HttpError } from "../utils/httpError.js";
import { availableProjectLink, projectLinkCapacity, runGuestQuickSetup } from "../services/guestQuickSetup.js";
import { quickSetupInput } from "../services/quickSetupTemplates.js";
import { virtualPin } from "../validation/datastream.js";

const projectId = z.uuid();
const binding = z.strictObject({
  deviceId: z.string().regex(/^ichi-[0-9a-f-]{36}$/),
  virtualPin,
  dashboardId: z.uuid(),
});
const write = { writeConcern: { w: "majority" } };
const expired = () => new HttpError(401, "Guest Session expired.");
const noSetup = { quickSetup: { $exists: false } };
const running = () => new HttpError(409, "Quick Setup is already running. Retry in a moment.");

export function guestProjectLinkRouter({ guests, config }, requireUser, devices, datastreams) {
  const router = Router();
  router.use((_req, res, next) => { res.set("Cache-Control", "no-store"); next(); });
  router.use(requireUser, (_req, res, next) => {
    if (!res.locals.guest) throw new HttpError(403, "An Ichi Guest Session is required.");
    next();
  });

  function scope(req, res) {
    const id = projectId.parse(req.params.projectId).toLowerCase();
    const { ownerId, version } = res.locals.guest;
    return { id, field: `projectLinks.${id}`,
      session: { _id: ownerId, "session.version": version, "session.expiresAt": { $gt: new Date() } } };
  }

  router.get("/:projectId", async (req, res) => {
    const { id, field, session } = scope(req, res);
    const guest = await guests.findOne(session, { projection: { [field]: 1, "dashboards.id": 1 }, readPreference: "primary" });
    if (!guest) throw expired();
    res.json({ data: await availableProjectLink(guest, id, session._id, datastreams) });
  });

  router.post("/:projectId/quick-setup", json({ limit: "32kb" }), async (req, res) => {
    const { id, session } = scope(req, res);
    const input = quickSetupInput.parse(req.body);
    res.json({ data: await runGuestQuickSetup({ guests, config, devices, datastreams }, session, id, input) });
  });

  router.put("/:projectId", json({ limit: "2kb" }), async (req, res) => {
    const { field, session } = scope(req, res);
    const link = binding.parse(req.body);
    // Datastream lookup verifies ownership of both the pin and its device.
    await datastreams.get(session._id, link.deviceId, link.virtualPin);
    const ownedDashboard = { ...session, "dashboards.id": link.dashboardId };
    const result = await guests.updateOne({ ...ownedDashboard, ...noSetup, ...projectLinkCapacity(field) }, { $set: { [field]: link } }, write);
    if (!result.matchedCount) {
      const guest = await guests.findOne(session, { projection: { "dashboards.id": 1, "quickSetup.id": 1 }, readPreference: "primary" });
      if (!guest) throw expired();
      if (!guest.dashboards?.some(({ id }) => id === link.dashboardId)) throw new HttpError(404, "Dashboard not found.");
      if (guest.quickSetup) throw running();
      throw new HttpError(409, "Guest project link quota reached.");
    }
    res.json({ data: link });
  });

  router.delete("/:projectId", async (req, res) => {
    const { field, session } = scope(req, res);
    const result = await guests.updateOne({ ...session, ...noSetup }, { $unset: { [field]: 1 } }, write);
    if (!result.matchedCount) {
      if (await guests.findOne(session, { projection: { _id: 1 }, readPreference: "primary" })) throw running();
      throw expired();
    }
    res.sendStatus(204);
  });
  return router;
}

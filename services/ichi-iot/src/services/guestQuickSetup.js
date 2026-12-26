import { randomUUID } from "node:crypto";
import { Types } from "mongoose";
import { HttpError } from "../utils/httpError.js";
import { canBindDatastreamWidget } from "./virtualPinService.js";
import { planQuickSetup } from "./quickSetupTemplates.js";

const write = { writeConcern: { w: "majority" } };
const primary = { readPreference: "primary" };
const maxProjectLinks = 1000;
const leaseMs = 5 * 60_000;
const missing = (error) => error instanceof HttpError && error.status === 404;
const running = () => new HttpError(409, "Quick Setup is already running. Retry in a moment.");
const expired = () => new HttpError(401, "Guest Session expired.");

export const projectLinkCapacity = (field) => ({ $or: [
  { [field]: { $exists: true } },
  { $expr: { $lt: [{ $size: { $objectToArray: { $ifNull: ["$projectLinks", {}] } } }, maxProjectLinks] } },
] });

export async function availableProjectLink(guest, projectId, ownerId, datastreams) {
  const link = guest.projectLinks?.[projectId];
  if (!link || !guest.dashboards?.some(({ id }) => id === link.dashboardId)) return null;
  try { await datastreams.get(ownerId, link.deviceId, link.virtualPin); }
  catch (error) {
    if (missing(error)) return null;
    throw error;
  }
  return link;
}

async function existingPins(datastreams, ownerId, deviceId) {
  const rows = [];
  for (let offset = 0; ; offset += 100) {
    const { data, pagination } = await datastreams.list(ownerId, deviceId, { offset, limit: 100 });
    rows.push(...data);
    if (!pagination.hasMore) return rows;
  }
}

async function rollback(plan, ownerId, devices, datastreams) {
  if (!plan) return;
  async function discard(operation) {
    try { await operation(); }
    catch (error) { if (!missing(error)) throw error; }
  }
  if (plan.newDevice) return discard(() => devices.remove(ownerId, plan.deviceId));
  let pending = false;
  for (const { pin, id } of plan.pins) {
    try { await discard(() => datastreams.remove(ownerId, plan.deviceId, pin, id)); }
    catch { pending = true; }
  }
  if (pending) throw new HttpError(503, "Quick Setup cleanup is pending. Retry Quick Setup.");
}

export async function runGuestQuickSetup({ guests, config, devices, datastreams }, session, projectId, input) {
  const ownerId = session._id;
  const field = `projectLinks.${projectId}`;
  const guest = await guests.findOne(session, { ...primary, projection: { quickSetup: 1, projectLinks: 1, "dashboards.id": 1 } });
  if (!guest) throw expired();
  const link = await availableProjectLink(guest, projectId, ownerId, datastreams);
  if (link) return link;

  const previous = guest.quickSetup;
  const now = new Date();
  if (previous && previous.until > now) throw running();
  const claimId = randomUUID();
  const claim = { _id: ownerId, "quickSetup.id": claimId };
  const previousClaim = previous ? { "quickSetup.id": previous.id, "quickSetup.until": { $lte: now } } : { quickSetup: { $exists: false } };
  const claimed = await guests.updateOne({ ...session, ...previousClaim, [field]: guest.projectLinks?.[projectId] ?? { $exists: false } },
    { $set: { quickSetup: { id: claimId, until: new Date(now.getTime() + leaseMs), plan: previous?.plan ?? null } } }, write);
  if (!claimed.matchedCount) throw running();

  const dashboardId = randomUUID();
  const dashboardSlot = { [`dashboards.${config.dashboardQuota - 1}`]: { $exists: false } };
  const capacity = { ...dashboardSlot, ...projectLinkCapacity(field) };
  const activeClaim = () => ({ ...session, ...claim, "session.expiresAt": { $gt: new Date() } });
  async function checkCapacity() {
    const current = await guests.findOne(activeClaim(), { ...primary, projection: { "dashboards.id": 1, projectLinks: 1 } });
    if (!current) throw expired();
    if (current.dashboards?.length >= config.dashboardQuota) throw new HttpError(409, "Guest dashboard quota reached.");
    if (!current.projectLinks?.[projectId] && Object.keys(current.projectLinks ?? {}).length >= maxProjectLinks) {
      throw new HttpError(409, "Guest project link quota reached.");
    }
  }
  try {
    await rollback(previous?.plan, ownerId, devices, datastreams);
    await checkCapacity();

    const newDevice = !("deviceId" in input.source);
    const deviceId = newDevice ? `ichi-${randomUUID()}` : input.source.deviceId;
    const existing = newDevice ? [] : await existingPins(datastreams, ownerId, deviceId);
    const entries = planQuickSetup(input, existing);
    const toCreate = entries.filter(({ reuse }) => !reuse).map(({ stream }) => ({ stream, id: new Types.ObjectId().toHexString() }));
    const plan = { deviceId, newDevice, pins: toCreate.map(({ stream, id }) => ({ pin: stream.virtualPin, id })) };
    // Record identities before creation so rollback also covers a response lost after an insert.
    const recorded = await guests.updateOne(activeClaim(), { $set: { "quickSetup.plan": plan } }, write);
    if (!recorded.matchedCount) throw expired();
    if (newDevice) await devices.create(ownerId, { name: input.name, boardType: input.source.boardType, projectId }, deviceId);
    for (const { stream, id } of toCreate) await datastreams.create(ownerId, deviceId, stream, id);
    for (const { stream, widget } of entries) {
      const active = await datastreams.get(ownerId, deviceId, stream.virtualPin);
      if (!canBindDatastreamWidget(widget, active)) throw new HttpError(409, "A Datastream changed during Quick Setup.");
    }

    const binding = { deviceId, virtualPin: entries[0].stream.virtualPin, dashboardId };
    const widgets = entries.map(({ widget, stream }, index) => ({
      id: randomUUID(), type: widget, deviceId, channelId: stream.virtualPin,
      config: { title: stream.name.slice(0, 90) }, layout: { x: index % 3 * 4, y: Math.floor(index / 3) * 3, w: 4, h: 3 },
    }));
    const dashboard = { id: dashboardId, name: input.name, deviceId, widgets, layouts: {} };
    // Publish the Dashboard and project link together, or neither if quota/session changed.
    const result = await guests.updateOne({ ...activeClaim(), ...capacity },
      { $push: { dashboards: dashboard }, $set: { [field]: binding }, $unset: { quickSetup: 1 } }, write);
    if (!result.matchedCount) {
      await checkCapacity();
      throw running();
    }
    return binding;
  } catch (error) {
    try {
      const current = await guests.findOne({ _id: ownerId }, { ...primary, projection: { quickSetup: 1, [field]: 1 } });
      const committed = current?.projectLinks?.[projectId];
      if (committed?.dashboardId === dashboardId) return committed;
      if (current?.quickSetup?.id === claimId) {
        await rollback(current.quickSetup.plan, ownerId, devices, datastreams);
        await guests.updateOne(claim, { $unset: { quickSetup: 1 } }, write);
      }
    } catch {
      await guests.updateOne(claim, { $set: { "quickSetup.until": new Date(0) } }, write).catch(() => {});
      throw new HttpError(503, "Quick Setup cleanup is pending. Retry Quick Setup.");
    }
    throw error;
  }
}

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import test from "node:test";
import express from "express";
import { MongoMemoryServer } from "mongodb-memory-server-core";
import mongoose from "mongoose";
import { errorHandler } from "../src/middlewares/errorHandler.js";
import { initializeModels } from "../src/models/index.js";
import { guestProjectLinkRouter } from "../src/routes/guestProjectLinkRouter.js";
import { createDatastreamService } from "../src/services/datastreamService.js";
import { createDeviceAuthService } from "../src/services/deviceAuthService.js";
import { createDeviceService } from "../src/services/deviceService.js";
import { runGuestQuickSetup } from "../src/services/guestQuickSetup.js";
import { planQuickSetup, quickSetupInput } from "../src/services/quickSetupTemplates.js";
import { HttpError } from "../src/utils/httpError.js";

const input = { name: "Quick setup", source: { boardType: "esp32-devkit-v1" }, template: "led" };
const stream = (virtualPin, dataType = "boolean", direction = "bidirectional") => ({ virtualPin, dataType, direction, name: virtualPin });

test("the five templates and compatible custom configuration produce valid distinct pins", () => {
  for (const [template, count] of [["led", 1], ["smart-home", 4], ["weather", 3], ["irrigation", 2], ["robot", 3]]) {
    const plan = planQuickSetup(quickSetupInput.parse({ ...input, template }), []);
    assert.equal(plan.length, count);
    assert.equal(new Set(plan.map(({ stream }) => stream.virtualPin)).size, count);
    assert.ok(plan.every(({ reuse }) => !reuse));
  }
  const custom = quickSetupInput.parse({ ...input, template: "custom", custom: { ...stream("V255"), widget: "switch" } });
  assert.equal(planQuickSetup(custom, [])[0].stream.virtualPin, "V255");
  assert.throws(() => planQuickSetup({ ...custom, custom: { ...custom.custom, widget: "slider" } }, []), { status: 400 });
  assert.throws(() => planQuickSetup(custom, [stream("V255", "float", "input")]), { status: 409 });
});

test("text input accepts writable String pins only", () => {
  for (const direction of ["output", "bidirectional", "input"]) {
    const channels = [{ ...stream("V0", "string", direction), widget: "text-input" }];
    const setup = quickSetupInput.parse({ ...input, template: "workspace", channels });
    if (direction === "input") assert.throws(() => planQuickSetup(setup, []), { status: 400 });
    else assert.equal(planQuickSetup(setup, [channels[0]])[0].reuse, true);
  }
});

test("workspace plans preserve exact pins and reject duplicate or conflicting channels", () => {
  const channels = [{ ...stream("V255"), widget: "switch" }, { ...stream("V0", "float", "input"), widget: "line-chart" }];
  const setup = quickSetupInput.parse({ ...input, template: "workspace", channels });
  assert.deepEqual(planQuickSetup(setup, []).map(row => row.stream.virtualPin), ["V255", "V0"]);
  assert.throws(() => quickSetupInput.parse({ ...setup, channels: [channels[0], channels[0]] }));
  assert.throws(() => planQuickSetup(setup, [stream("V255", "float", "input")]), { status: 409 });
});

test("Guest Quick Setup on standalone MongoDB", async (t) => {
  const mongo = await MongoMemoryServer.create({ binary: { version: "7.0.24" } });
  let connection;
  t.after(async () => { try { await connection?.close(); } finally { await mongo.stop(); } });
  connection = await mongoose.createConnection(mongo.getUri("ichi_quick_setup_test")).asPromise();
  const { models } = await initializeModels(connection, { telemetrySeconds: 86400, commandSeconds: 86400 });
  const lock = createDeviceAuthService(models.Device, null);
  const devices = createDeviceService(models, lock, undefined, 1);
  const datastreams = createDatastreamService(models, lock);
  const guests = connection.db.collection("guests");
  const config = { dashboardQuota: 1 };
  const deps = { guests, config, devices, datastreams };

  async function guest() {
    const _id = `guest:${randomUUID()}`;
    await guests.insertOne({ _id, dashboards: [], session: { version: "test", expiresAt: new Date(Date.now() + 60_000) } });
    return { _id, "session.version": "test", "session.expiresAt": { $gt: new Date() } };
  }
  const stored = (session) => guests.findOne({ _id: session._id });
  const pins = (session, deviceId) => datastreams.list(session._id, deviceId, { limit: 100, offset: 0 });

  await t.test("concurrent POSTs and retries leave one Device, Dashboard and project link", async (t) => {
    const session = await guest();
    const projectId = randomUUID();
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const app = express();
    app.use("/project-links", guestProjectLinkRouter({ guests, config }, (_req, res, next) => {
      res.locals.guest = { ownerId: session._id, version: "test" };
      next();
    }, { ...devices, async create(...args) {
      entered.resolve();
      await release.promise;
      return devices.create(...args);
    } }, datastreams));
    app.use(errorHandler);
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => new Promise((resolve) => server.close(resolve)));
    const path = `http://127.0.0.1:${server.address().port}/project-links/${projectId}`;
    const send = () => fetch(path + "/quick-setup", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) });
    const first = send();
    try {
      await Promise.race([entered.promise, first.then((response) => assert.fail(`Setup ended before creating the Device (${response.status}).`))]);
      assert.equal((await send()).status, 409);
    } finally { release.resolve(); }
    const response = await first;
    assert.equal(response.status, 200);
    const { data: link } = await response.json();
    assert.deepEqual((await (await send()).json()).data, link);
    assert.deepEqual((await (await fetch(path)).json()).data, link);
    const doc = await stored(session);
    assert.equal(doc.quickSetup, undefined);
    assert.equal(doc.dashboards.length, 1);
    assert.equal(doc.dashboards[0].widgets[0].channelId, link.virtualPin);
    assert.equal(doc.dashboards[0].id, link.dashboardId);
    assert.equal((await devices.get(session._id, link.deviceId)).projectId, projectId);
    assert.equal(await models.Device.countDocuments({ ownerId: session._id, deletedAt: null }), 1);
    await assert.rejects(runGuestQuickSetup(deps, session, randomUUID(), { ...input, source: { deviceId: link.deviceId } }), { status: 409 });
  });

  await t.test("checks ownership and keeps compatible or occupied pins untouched on an existing Device", async () => {
    const session = await guest();
    const foreign = await guest();
    const { deviceId } = await devices.create(session._id, { name: "Existing", boardType: "esp32-devkit-v1" });
    await datastreams.create(session._id, deviceId, stream("V0"));
    await datastreams.create(session._id, deviceId, { ...stream("V1", "float", "input"), unit: "%" });
    const weather = { ...input, source: { deviceId }, template: "weather" };
    await assert.rejects(runGuestQuickSetup(deps, foreign, randomUUID(), weather), { status: 404 });
    const link = await runGuestQuickSetup(deps, session, randomUUID(), weather);
    assert.equal(link.deviceId, deviceId);
    assert.equal(link.virtualPin, "V3");
    assert.deepEqual((await pins(session, deviceId)).data.map(({ virtualPin }) => virtualPin), ["V0", "V1", "V2", "V3"]);
    assert.equal((await datastreams.get(session._id, deviceId, "V0")).dataType, "boolean");
    assert.equal((await stored(foreign)).dashboards.length, 0);
  });

  await t.test("undoes a partially committed insert and preserves a stream created independently at the planned pin", async () => {
    const session = await guest();
    const { deviceId } = await devices.create(session._id, { name: "Existing", boardType: "esp32-devkit-v1" });
    const failing = { ...deps, datastreams: { ...datastreams, async create(owner, device, row, recordId) {
      if (row.virtualPin === "V0") return datastreams.create(owner, device, row, recordId);
      await datastreams.create(owner, device, stream(row.virtualPin));
      throw new HttpError(409, "Pin was claimed elsewhere.");
    } } };
    const projectId = randomUUID();
    await assert.rejects(runGuestQuickSetup(failing, session, projectId, { ...input, source: { deviceId }, template: "weather" }), { status: 409 });
    assert.deepEqual((await pins(session, deviceId)).data.map(({ virtualPin }) => virtualPin), ["V1"]);
    assert.equal((await stored(session)).quickSetup, undefined);
    assert.equal((await stored(session)).dashboards.length, 0);
    assert.equal((await stored(session)).projectLinks, undefined);
  });

  await t.test("keeps committed resources if the Dashboard write succeeds but its reply is lost", async () => {
    const session = await guest();
    const projectId = randomUUID();
    const uncertain = { ...deps, guests: {
      findOne: (...args) => guests.findOne(...args),
      async updateOne(filter, update, options) {
        const result = await guests.updateOne(filter, update, options);
        if (update.$push?.dashboards) throw new Error("lost response after MongoDB commit");
        return result;
      },
    } };
    const link = await runGuestQuickSetup(uncertain, session, projectId, input);
    assert.deepEqual(await runGuestQuickSetup(deps, session, projectId, input), link);
    assert.equal((await pins(session, link.deviceId)).data.length, 1);
    assert.equal((await stored(session)).dashboards.length, 1);
  });

  await t.test("enforces Device quota and resumes cleanup after an ambiguous insert on a new Device", async () => {
    const session = await guest();
    const { deviceId } = await devices.create(session._id, { name: "Quota", boardType: "esp32-devkit-v1" });
    await assert.rejects(runGuestQuickSetup(deps, session, randomUUID(), input), { status: 409 });
    await devices.remove(session._id, deviceId);
    const failing = { ...deps, devices: { ...devices, remove: async () => { throw new Error("temporarily unavailable"); } },
      datastreams: { ...datastreams, async create(...args) { await datastreams.create(...args); throw new Error("lost write response"); } } };
    const projectId = randomUUID();
    await assert.rejects(runGuestQuickSetup(failing, session, projectId, input), { status: 503 });
    const orphan = (await stored(session)).quickSetup.plan.deviceId;
    const link = await runGuestQuickSetup(deps, session, projectId, input);
    assert.notEqual(link.deviceId, orphan);
    await assert.rejects(devices.get(session._id, orphan), { status: 404 });
    assert.equal(await models.Datastream.countDocuments({ deviceId: orphan }), 0);
    assert.equal(await models.Device.countDocuments({ ownerId: session._id, deletedAt: null }), 1);
  });
});

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import express from "express";
import test from "node:test";
import { guestDashboardRouter } from "../src/routes/guestDashboardRouter.js";
import { errorHandler } from "../src/middlewares/errorHandler.js";
import { HttpError } from "../src/utils/httpError.js";

const primary = "ichi-" + randomUUID();
const removed = "ichi-" + randomUUID();
const widgetId = randomUUID();
const position = { x: 0, y: 0, w: 4, h: 3 };
const widget = {
  id: widgetId, deviceId: removed, channelId: "V0", type: "value",
  layout: position, config: { title: "Reading" },
};
const dashboard = {
  id: randomUUID(), name: "Dashboard", deviceId: primary, widgets: [widget], layouts: {},
};

async function fixture(t, existing) {
  const writes = [];
  const owners = [];
  const app = express();
  app.use("/dashboards", guestDashboardRouter({
    config: { dashboardQuota: 10 },
    guests: {
      findOne: async () => ({ dashboards: [existing] }),
      updateOne: async (...args) => {
        writes.push(args);
        return { matchedCount: 1, modifiedCount: 1 };
      },
    },
  }, (_req, res, next) => {
    res.locals.guest = { ownerId: "guest-test", version: "current" };
    res.locals.ownerId = res.locals.guest.ownerId;
    next();
  }, {
    async get(ownerId, deviceId) {
      owners.push([ownerId, deviceId]);
      if (deviceId === removed) throw new HttpError(404, "Device not found.");
    },
  }, { get: async () => ({ dataType: "float", direction: "input" }) }));
  app.use(errorHandler);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = "http://127.0.0.1:" + server.address().port + "/dashboards";
  const request = (method, item) => fetch(url + (method === "PUT" ? "/" + item.id : ""), {
    method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(item),
  });
  return { request, writes, owners };
}

test("rejects new or changed positions outside their dashboard breakpoint", async (t) => {
  const existing = { ...dashboard, layouts: { sm: { [widgetId]: { ...position, x: 1 } } } };
  const { request, writes } = await fixture(t, existing);
  for (const [breakpoint, x] of [["sm", 1], ["md", 5], ["lg", 9]]) {
    const item = { ...dashboard, layouts: { [breakpoint]: { [widgetId]: { ...position, x } } } };
    assert.equal((await request("POST", item)).status, 400);
  }
  const invalidDefault = { ...dashboard, widgets: [{ ...widget, layout: { ...position, x: 9 } }] };
  assert.equal((await request("POST", invalidDefault)).status, 400);
  assert.equal((await request("PUT", {
    ...existing, layouts: { sm: { [widgetId]: { ...position, x: 2 } } },
  })).status, 400);
  assert.equal(writes.length, 0);
  const accepted = await request("PUT", { ...existing, name: "Keep old layout" });
  assert.equal(accepted.status, 200);
  assert.deepEqual((await accepted.json()).data.layouts, existing.layouts);
  const fixed = { ...existing, layouts: { sm: { [widgetId]: position } } };
  assert.equal((await request("PUT", fixed)).status, 200);
  assert.deepEqual(writes.at(-1)[1].$set["dashboards.$"].layouts, fixed.layouts);
});

test("checks a changed primary device even if an existing widget uses it", async (t) => {
  const { request, writes, owners } = await fixture(t, dashboard);
  assert.equal((await request("PUT", { ...dashboard, name: "Existing binding" })).status, 200);
  assert.deepEqual(owners, []);
  assert.equal((await request("PUT", { ...dashboard, deviceId: removed })).status, 404);
  assert.deepEqual(owners, [["guest-test", removed]]);
  assert.equal(writes.length, 1);
});

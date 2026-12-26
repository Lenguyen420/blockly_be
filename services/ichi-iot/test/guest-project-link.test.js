import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import test from "node:test";
import express from "express";
import { MongoMemoryServer } from "mongodb-memory-server-core";
import mongoose from "mongoose";
import { errorHandler } from "../src/middlewares/errorHandler.js";
import { iotRouter } from "../src/routes/iotRouter.js";
import { HttpError } from "../src/utils/httpError.js";

test("project links isolate Guests, enforce owned resources and support replacement and removal", async (t) => {
  const mongo = await MongoMemoryServer.create({ binary: { version: "7.0.24" } });
  t.after(() => mongo.stop());
  const client = await new mongoose.mongo.MongoClient(mongo.getUri()).connect();
  t.after(() => client.close());
  const guests = client.db("ichi_project_link_test").collection("guests");
  const first = { dashboardId: randomUUID(), deviceId: "ichi-" + randomUUID(), virtualPin: "V0" };
  const second = { dashboardId: randomUUID(), deviceId: "ichi-" + randomUUID(), virtualPin: "V1" };
  const owners = new Map([["guest:first", first], ["guest:second", second]]);
  await guests.insertMany([...owners].map(([_id, binding]) => ({
    _id, dashboards: [{ id: binding.dashboardId }], session: { version: "active", expiresAt: new Date(Date.now() + 60_000) },
  })));

  const datastreams = { async get(ownerId, deviceId, pin) {
    const owned = owners.get(ownerId);
    if (owned?.deviceId !== deviceId || pin === "V255") throw new HttpError(404, "Datastream not found.");
  } };
  const app = express();
  app.use(iotRouter((_req, res) => res.end(), {}, (req, res, next) => {
    // Supply the identity that the existing Guest middleware has already authenticated.
    if (owners.has(req.get("test-guest"))) res.locals.guest = { ownerId: req.get("test-guest"), version: "active" };
    next();
  }, null, datastreams, null, null, { guests }));
  app.use(errorHandler);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const projectId = randomUUID();
  const endpoint = `http://127.0.0.1:${server.address().port}/project-links/`;
  const request = (owner, method = "GET", body, id = projectId) => fetch(endpoint + id, {
    method, headers: { "test-guest": owner, "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const data = async (response) => (await (await response).json()).data;

  assert.equal((await request("unauthorized")).status, 403);
  assert.equal(await data(request("guest:first")), null);
  assert.equal((await request("guest:first", "PUT", first)).status, 200);
  assert.deepEqual(await data(request("guest:first")), first);
  assert.equal(await data(request("guest:second")), null);
  assert.equal(await data(request("guest:first", "GET", undefined, randomUUID())), null);
  assert.equal((await request("guest:second", "PUT", { ...second, deviceId: first.deviceId })).status, 404);
  assert.equal((await request("guest:second", "PUT", { ...second, dashboardId: first.dashboardId })).status, 404);
  assert.equal((await request("guest:first", "PUT", { ...first, deviceToken: "test-value" })).status, 400);
  assert.equal((await request("guest:second", "PUT", second)).status, 200);

  const replacement = { ...first, virtualPin: "V5" };
  assert.equal((await request("guest:first", "PUT", replacement)).status, 200);
  assert.deepEqual(await data(request("guest:first")), replacement);
  assert.equal((await request("guest:first", "DELETE")).status, 204);
  assert.equal(await data(request("guest:first")), null);
  assert.deepEqual(await data(request("guest:second")), second);

  await guests.updateOne({ _id: "guest:second" }, { $set: { dashboards: [] } });
  assert.equal(await data(request("guest:second")), null);
  await guests.updateOne({ _id: "guest:second" }, { $set: { "session.version": "revoked" } });
  assert.equal((await request("guest:second", "DELETE")).status, 401);
});

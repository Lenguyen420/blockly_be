import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { MongoMemoryServer } from "mongodb-memory-server-core";
import mongoose from "mongoose";
import { createApp } from "../src/app.js";
import { initializeModels } from "../src/models/index.js";
import { createDatastreamService } from "../src/services/datastreamService.js";
import { createDeviceAuthService } from "../src/services/deviceAuthService.js";
import { createDeviceService } from "../src/services/deviceService.js";
import { createHealthService } from "../src/services/healthService.js";
import { validateVirtualPinValue } from "../src/services/virtualPinService.js";

const devicePath = "/api/v1/iot/devices";
const issuer = "https://ichi-datastream.test";
const audience = "ichi-api";
const integerPin = {
  virtualPin: "V0",
  name: "Count [A]",
  direction: "input",
  dataType: "integer",
  unit: "items",
  min: 0,
  max: 10,
  defaultValue: 4,
};

async function serve(t, handler) {
  const server = createServer(handler).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

test("validates Virtual Pin values for telemetry and commands", () => {
  assert.equal(validateVirtualPinValue(integerPin, 0, "input"), null);
  assert.equal(validateVirtualPinValue(integerPin, 10, "input"), null);
  for (const invalid of [-1, 11, 2.5, "2", true, Infinity, NaN, 2 ** 53]) {
    assert.ok(validateVirtualPinValue(integerPin, invalid, "input"));
  }
  assert.ok(validateVirtualPinValue(integerPin, 4, "output"));
  const output = {
    dataType: "float",
    direction: "output",
    min: -1.5,
    max: 2.5,
  };
  assert.equal(validateVirtualPinValue(output, -1.5, "output"), null);
  assert.ok(validateVirtualPinValue(output, -1.5, "input"));
  const both = { dataType: "boolean", direction: "bidirectional" };
  assert.equal(validateVirtualPinValue(both, false, "input"), null);
  assert.equal(validateVirtualPinValue(both, true, "output"), null);
  assert.ok(validateVirtualPinValue(both, 0, "output"));
  const text = { dataType: "string", direction: "bidirectional" };
  assert.equal(validateVirtualPinValue(text, "x".repeat(300), "input"), null);
  assert.ok(validateVirtualPinValue(text, "x".repeat(301), "output"));
  assert.equal(
    validateVirtualPinValue(
      { dataType: "number", direction: "read" },
      2.5,
      "input",
    ),
    null,
  );
});

test("Datastream API with a dedicated MongoDB", async (t) => {
  const mongo = await MongoMemoryServer.create({
    binary: { version: "7.0.24" },
  });
  let connection;
  t.after(async () => {
    try {
      await connection?.close();
    } finally {
      await mongo.stop();
    }
  });
  connection = await mongoose
    .createConnection(mongo.getUri("ichi_datastream_test"))
    .asPromise();
  const { models } = await initializeModels(connection, {
    telemetrySeconds: 86400,
    commandSeconds: 86400,
  });
  const { Datastream, DeviceState, Telemetry } = models;
  const lock = createDeviceAuthService(models.Device, null);
  const devices = createDeviceService(models, lock);
  const datastreams = createDatastreamService(models, lock);
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const key = {
    ...(await exportJWK(publicKey)),
    kid: "test-key",
    alg: "RS256",
  };
  const jwks = await serve(t, (_req, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ keys: [key] }));
  });
  const auth = { jwksUrl: new URL(jwks), issuer, audience };
  const app = await serve(
    t,
    createApp(
      createHealthService(connection, { connected: true }),
      new Set(),
      devices,
      auth,
      lock,
      datastreams,
    ),
  );
  const sign = (owner) =>
    new SignJWT({})
      .setProtectedHeader({ alg: "RS256", kid: key.kid })
      .setIssuer(issuer)
      .setAudience(audience)
      .setSubject(owner)
      .setExpirationTime("5m")
      .sign(privateKey);
  const alice = await sign("alice");
  const bob = await sign("bob");
  const deviceInput = { name: "Test ESP32", boardType: "esp32" };
  const ownId = (await devices.create("alice", deviceInput)).deviceId;
  const secondId = (await devices.create("alice", deviceInput)).deviceId;
  const deletedId = (await devices.create("alice", deviceInput)).deviceId;
  const otherId = (await devices.create("bob", deviceInput)).deviceId;
  const list = (id = ownId) => `${devicePath}/${id}/datastreams`;
  const pin = (virtualPin, id = ownId) => `${list(id)}/${virtualPin}`;

  async function request(method, path, token = alice, body) {
    const response = await fetch(app + path, {
      method,
      headers: {
        ...(token && { Authorization: `Bearer ${token}` }),
        ...(body !== undefined && { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
    return {
      status: response.status,
      location: response.headers.get("location"),
      data: response.status === 204 ? undefined : await response.json(),
    };
  }

  await t.test(
    "authenticates and scopes every route to the owner of an active device",
    async () => {
      for (const [method, path, body] of [
        ["GET", list()],
        ["POST", list(), integerPin],
        ["GET", pin("V0")],
        ["PATCH", pin("V0"), { name: "Other" }],
        ["DELETE", pin("V0")],
      ]) {
        assert.equal((await request(method, path, null, body)).status, 401);
        assert.equal((await request(method, path, bob, body)).status, 404);
      }
      assert.equal((await request("GET", list(), "invalid")).status, 401);
      assert.equal(
        (await request("POST", list("missing"), alice, integerPin)).status,
        404,
      );
      await devices.remove("alice", deletedId);
      assert.equal((await request("GET", list(deletedId))).status, 404);
    },
  );

  await t.test(
    "creates both pin boundaries, isolates namespaces and prevents duplicates",
    async () => {
      const first = await request("POST", list(), alice, integerPin);
      assert.equal(first.status, 201);
      assert.equal(first.location, pin("V0"));
      assert.equal(first.data.data.deviceId, ownId);
      const last = {
        virtualPin: "V255",
        name: "Output [B]",
        dataType: "float",
        direction: "output",
        min: -1.5,
        defaultValue: 0,
      };
      assert.equal((await request("POST", list(), alice, last)).status, 201);
      assert.equal(
        (await request("POST", list(), alice, integerPin)).status,
        409,
      );
      assert.equal(
        (await request("POST", list(secondId), alice, integerPin)).status,
        201,
      );
      assert.equal(
        (
          await request("POST", list(otherId), bob, {
            ...integerPin,
            name: "Bob's pin",
          })
        ).status,
        201,
      );
      assert.equal(
        (await request("GET", pin("V0", otherId), bob)).data.data.name,
        "Bob's pin",
      );
      assert.equal(
        (await request("GET", pin("V0"))).data.data.name,
        integerPin.name,
      );
      assert.equal(await Datastream.countDocuments({ virtualPin: "V0" }), 3);
      const race = await Promise.all(
        Array.from({ length: 2 }, () =>
          request("POST", list(), alice, { ...integerPin, virtualPin: "V11" }),
        ),
      );
      assert.deepEqual(race.map(({ status }) => status).sort(), [201, 409]);
      assert.equal(
        await Datastream.countDocuments({ deviceId: ownId, virtualPin: "V11" }),
        1,
      );
    },
  );

  await t.test(
    "validates schema and merged PATCH values without coercion",
    async () => {
      const cases = [
        { virtualPin: "V256" },
        { virtualPin: "V01" },
        { virtualPin: "v1" },
        { dataType: "number" },
        { direction: "write" },
        { name: "" },
        { min: "1" },
        { min: 0.5 },
        { min: 12 },
        { defaultValue: 4.5 },
        { defaultValue: 20 },
        { defaultValue: "4" },
        { dataType: "boolean", defaultValue: false },
        { deviceId: otherId },
      ];
      for (const invalid of cases) {
        assert.equal(
          (
            await request("POST", list(), alice, {
              ...integerPin,
              virtualPin: "V20",
              ...invalid,
            })
          ).status,
          400,
        );
      }
      for (const invalid of [
        {},
        { virtualPin: "V2" },
        { max: 2 },
        { dataType: "string", defaultValue: "four" },
      ]) {
        assert.equal(
          (await request("PATCH", pin("V0"), alice, invalid)).status,
          400,
        );
      }
      assert.equal((await request("GET", pin("V256"))).status, 400);
      assert.equal((await request("GET", pin("V254"))).status, 404);
      assert.equal((await request("GET", pin("V0"))).data.data.defaultValue, 4);
      assert.equal(
        (
          await request("POST", list(), alice, {
            virtualPin: "V2",
            name: "Toggle",
            dataType: "boolean",
            direction: "bidirectional",
            defaultValue: false,
          })
        ).status,
        201,
      );
    },
  );

  await t.test(
    "paginates, searches literal text and includes compatible legacy records",
    async () => {
      await Datastream.collection.insertMany([
        {
          deviceId: ownId,
          virtualPin: "V3",
          name: "Legacy",
          dataType: "number",
          direction: "read-write",
          defaultValue: 1.5,
        },
        {
          deviceId: ownId,
          virtualPin: "V500",
          name: "Archived",
          dataType: "number",
          direction: "read",
        },
      ]);
      const search = await request(
        "GET",
        list() +
          "?search=%5BA%5D&dataType=integer&direction=input&virtualPin=V0",
      );
      assert.deepEqual(
        search.data.data.map(({ virtualPin }) => virtualPin),
        ["V0"],
      );
      assert.deepEqual(
        (await request("GET", list() + "?search=.*")).data.data,
        [],
      );
      assert.equal((await request("GET", list() + "?limit=101")).status, 400);
      assert.equal(
        (await request("GET", list() + "?direction=write")).status,
        400,
      );
      const first = (await request("GET", list() + "?limit=2")).data;
      const rest = (await request("GET", list() + "?offset=2")).data;
      assert.deepEqual(first.pagination, {
        limit: 2,
        offset: 0,
        hasMore: true,
      });
      assert.equal(rest.pagination.hasMore, false);
      const pins = [...first.data, ...rest.data].map(
        ({ virtualPin }) => virtualPin,
      );
      assert.equal(new Set(pins).size, 5);
      assert.ok(!pins.includes("V500"));
      const legacy = (
        await request("GET", list() + "?direction=bidirectional&dataType=float")
      ).data.data;
      assert.deepEqual(
        legacy.map(({ virtualPin, dataType, direction }) => [
          virtualPin,
          dataType,
          direction,
        ]),
        [["V3", "float", "bidirectional"]],
      );
      const patch = await request("PATCH", pin("V3"), alice, {
        name: "Updated legacy",
      });
      assert.equal(patch.status, 200);
      assert.equal(
        (
          await Datastream.collection.findOne({
            deviceId: ownId,
            virtualPin: "V3",
          })
        ).dataType,
        "float",
      );
    },
  );

  await t.test(
    "preserves compatible state, removes incompatible state and keeps telemetry history",
    async () => {
      const identity = { deviceId: ownId, virtualPin: "V0" };
      const other = { deviceId: otherId, virtualPin: "V0" };
      const timestamp = new Date();
      await DeviceState.create({ ...identity, timestamp, value: 8 });
      await DeviceState.create({ ...other, timestamp, value: 9 });
      await Telemetry.create({ meta: identity, timestamp, value: 8 });
      const edit = await request("PATCH", pin("V0"), alice, { max: 9 });
      assert.equal(edit.status, 200);
      assert.equal((await DeviceState.findOne(identity)).value, 8);
      assert.equal(
        (await request("PATCH", pin("V0"), alice, { max: 2 })).status,
        400,
      );
      assert.equal((await DeviceState.findOne(identity)).value, 8);
      assert.equal(
        (await request("PATCH", pin("V0"), alice, { max: 6 })).status,
        200,
      );
      assert.equal(await DeviceState.findOne(identity), null);
      const typeChange = await request("PATCH", pin("V0"), alice, {
        dataType: "string",
        direction: "output",
        min: null,
        max: null,
        unit: null,
        defaultValue: null,
      });
      assert.equal(typeChange.status, 200);
      for (const key of ["min", "max", "unit", "defaultValue"]) {
        assert.ok(!(key in typeChange.data.data));
      }
      await DeviceState.create({ ...identity, timestamp, value: "cached" });
      assert.equal((await request("DELETE", pin("V0"), bob)).status, 404);
      assert.equal((await request("DELETE", pin("V0"))).status, 204);
      assert.equal((await request("GET", pin("V0"))).status, 404);
      assert.equal(await DeviceState.findOne(identity), null);
      assert.equal((await DeviceState.findOne(other)).value, 9);
      assert.equal(
        (
          await Telemetry.findOne({
            "meta.deviceId": ownId,
            "meta.virtualPin": "V0",
          })
        ).value,
        8,
      );
      assert.equal(
        (await request("POST", list(), alice, integerPin)).status,
        201,
      );
      assert.equal(await DeviceState.findOne(identity), null);
    },
  );

  await t.test(
    "retries state cleanup when MongoDB fails after a change",
    async (t) => {
      const identity = { deviceId: ownId, virtualPin: "V0" };
      await DeviceState.create({
        ...identity,
        timestamp: new Date(),
        value: 9,
      });
      const mock = t.mock.method(
        DeviceState,
        "deleteOne",
        async () => {
          throw new Error("Temporary state collection failure");
        },
        { times: 1 },
      );
      assert.equal(
        (await request("PATCH", pin("V0"), alice, { max: 7 })).status,
        503,
      );
      assert.equal(
        (await Datastream.collection.findOne(identity)).stateCleanupPending,
        true,
      );
      assert.equal(
        (await request("PATCH", pin("V0"), alice, { max: 7 })).status,
        200,
      );
      assert.equal(await DeviceState.findOne(identity), null);
      mock.mock.restore();
      await DeviceState.create({
        ...identity,
        timestamp: new Date(),
        value: 5,
      });
      t.mock.method(
        DeviceState,
        "deleteOne",
        async () => {
          throw new Error("Temporary state collection failure");
        },
        { times: 1 },
      );
      assert.equal((await request("DELETE", pin("V0"))).status, 503);
      assert.equal((await request("GET", pin("V0"))).status, 404);
      assert.equal((await request("DELETE", pin("V0"))).status, 204);
      assert.equal(await DeviceState.findOne(identity), null);
      assert.equal(
        await Telemetry.countDocuments({
          "meta.deviceId": ownId,
          "meta.virtualPin": "V0",
        }),
        1,
      );
    },
  );
});

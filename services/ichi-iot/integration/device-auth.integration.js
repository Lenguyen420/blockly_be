import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { MongoMemoryServer } from "mongodb-memory-server-core";
import mongoose from "mongoose";
import { connectAsync } from "mqtt";
import { createApp } from "../src/app.js";
import { initializeModels } from "../src/models/index.js";
import { createDynamicSecurity } from "../src/mqtt/dynamicSecurity.js";
import { createDeviceAuthService } from "../src/services/deviceAuthService.js";
import { createDeviceService } from "../src/services/deviceService.js";
import { createHealthService } from "../src/services/healthService.js";
import { createDockerBroker } from "./dockerBroker.js";

const prefix = "/api/v1/iot/devices";
const randomPassword = () => randomBytes(32).toString("base64url");

async function waitFor(condition) {
  for (let attempt = 0; attempt < 60; attempt++) {
    if (await condition()) return;
    await delay(200);
  }
  throw new Error("Timed out waiting for the local test service.");
}

async function serve(handler) {
  const server = createServer(handler).listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test("Ichi device tokens with an isolated Mosquitto and MongoDB", async (t) => {
  const adminPassword = randomPassword();
  const broker = await createDockerBroker(t, adminPassword);
  await broker.start();
  const service = {
    url: broker.url,
    username: "ichi-iot",
    password: randomPassword(),
  };
  const control = createDynamicSecurity(
    { url: broker.url, username: "admin", password: adminPassword },
    service,
  );
  t.after(() => control.close());
  const mongo = await MongoMemoryServer.create({
    binary: { version: "7.0.24" },
  });
  let connection;
  let credentials;
  const activeClients = new Set();
  t.after(async () => {
    try {
      await Promise.all(
        [...activeClients].map((client) => client.endAsync(true)),
      );
    } finally {
      try {
        await credentials?.stopRecovery();
        await connection?.close();
      } finally {
        await mongo.stop();
      }
    }
  });
  connection = await mongoose
    .createConnection(mongo.getUri("ichi_device_auth_test"))
    .asPromise();
  const { models } = await initializeModels(connection, {
    telemetrySeconds: 86400,
    commandSeconds: 86400,
  });
  credentials = createDeviceAuthService(models.Device, control);
  control.start();
  await waitFor(() => control.ready);
  credentials.startRecovery();
  const backend = await connectAsync(broker.url, {
    protocolVersion: 5,
    username: service.username,
    password: service.password,
    reconnectPeriod: 0,
    connectTimeout: 2500,
  });
  backend.on("error", () => {});
  activeClients.add(backend);

  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const key = {
    ...(await exportJWK(publicKey)),
    kid: "ichi-test",
    alg: "RS256",
  };
  const jwks = await serve((_req, res) =>
    res.end(JSON.stringify({ keys: [key] })),
  );
  t.after(() => jwks.close());
  const auth = {
    issuer: "https://ichi.test",
    audience: "ichi-api",
    jwksUrl: new URL(jwks.url),
  };
  const app = await serve(
    createApp(
      createHealthService(connection, backend),
      new Set(),
      createDeviceService(models, credentials),
      auth,
      credentials,
    ),
  );
  t.after(() => app.close());
  const sign = (subject) =>
    new SignJWT({})
      .setProtectedHeader({ alg: "RS256", kid: key.kid })
      .setSubject(subject)
      .setIssuer(auth.issuer)
      .setAudience(auth.audience)
      .setExpirationTime("5m")
      .sign(privateKey);
  const alice = await sign("alice");
  const bob = await sign("bob");

  async function request(method, path, access, body) {
    const response = await fetch(app.url + prefix + path, {
      method,
      headers: {
        ...(access && { Authorization: `Bearer ${access}` }),
        ...(body && { "Content-Type": "application/json" }),
      },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    });
    return {
      status: response.status,
      cache: response.headers.get("cache-control"),
      data: response.status === 204 ? null : await response.json(),
    };
  }

  async function connect(options) {
    const client = await connectAsync(broker.url, {
      protocolVersion: 5,
      reconnectPeriod: 0,
      connectTimeout: 2500,
      ...options,
    });
    client.on("error", () => {});
    activeClients.add(client);
    return client;
  }
  const deviceClient = ({ deviceId, username, token }, clientId = deviceId) =>
    connect({ clientId, username, password: token });
  const getHash = (deviceId) => models.Device.collection.findOne({ deviceId });
  const topic = (id, kind) => `ichi/devices/${id}/${kind}`;
  const shouldRejectConnection = (options) =>
    assert.rejects(connect(options), /Connection refused/);

  let first;
  let second;
  let ownerDevice;
  let otherDevice;
  let board;
  const body = { name: "Test ESP32", boardType: "esp32" };

  await t.test(
    "issues once for the owner and stores only the digest",
    async () => {
      const health = await fetch(app.url + "/api/v1/iot/health");
      assert.equal(health.status, 200);
      assert.deepEqual((await health.json()).checks, {
        mongodb: "up",
        mqtt: "up",
      });
      ownerDevice = (await request("POST", "", alice, body)).data.data.deviceId;
      otherDevice = (await request("POST", "", bob, body)).data.data.deviceId;
      await shouldRejectConnection({});
      await shouldRejectConnection({
        username: ownerDevice,
        clientId: ownerDevice,
        password: randomPassword(),
      });
      for (const [method, suffix] of [
        ["GET", "/token"],
        ["POST", "/token"],
        ["POST", "/token/rotate"],
        ["DELETE", "/token"],
      ]) {
        assert.equal(
          (await request(method, `/${ownerDevice}${suffix}`, bob)).status,
          404,
        );
        assert.equal(
          (await request(method, `/${ownerDevice}${suffix}`)).status,
          401,
        );
      }
      assert.equal(
        (await request("POST", `/${ownerDevice}/token/rotate`, alice)).status,
        409,
      );
      const before = await request("GET", `/${ownerDevice}/token`, alice);
      assert.equal(before.cache, "no-store");
      assert.deepEqual(before.data.data, { state: "unissued", brokerReady: true });
      const issued = await request("POST", `/${ownerDevice}/token`, alice);
      assert.equal(issued.status, 201);
      assert.equal(issued.cache, "no-store");
      first = issued.data.data;
      const status = await request("GET", `/${ownerDevice}/token`, alice);
      assert.deepEqual(status.data.data, { state: "issued", brokerReady: true });
      assert.equal(first.username, ownerDevice);
      assert.ok(/^[A-Za-z0-9_-]{43}$/.test(first.token));
      const stored = await getHash(ownerDevice);
      assert.ok(
        stored.tokenHash ===
          `sha256:${createHash("sha256").update(first.token).digest("hex")}`,
      );
      assert.ok(!JSON.stringify(stored).includes(first.token));
      assert.equal(
        (await request("POST", `/${ownerDevice}/token`, alice)).status,
        409,
      );
      const get = await request("GET", `/${ownerDevice}`, alice);
      assert.ok(!JSON.stringify(get).includes(first.token));
      assert.equal(get.data.data.tokenHash, undefined);
      second = (await request("POST", `/${otherDevice}/token`, bob)).data.data;
      assert.ok(second.token !== first.token);
    },
  );

  await t.test(
    "enforces own-device topics, exact subscribe, and a separate service account",
    async () => {
      board = await deviceClient(first);
      await assert.rejects(
        deviceClient(first, otherDevice),
        /Connection refused/,
      );
      for (const kind of ["telemetry", "status", "ack"]) {
        await backend.subscribeAsync(topic("+", kind), { qos: 1 });
        const received = once(backend, "message", {
          signal: AbortSignal.timeout(3000),
        });
        await board.publishAsync(topic(ownerDevice, kind), "ichi-test", {
          qos: 1,
        });
        assert.equal((await received)[0], topic(ownerDevice, kind));
      }
      await board.subscribeAsync(topic(ownerDevice, "command"), { qos: 1 });
      const command = once(board, "message", {
        signal: AbortSignal.timeout(3000),
      });
      await backend.publishAsync(
        topic(ownerDevice, "command"),
        "ichi-command",
        { qos: 1 },
      );
      assert.equal((await command)[0], topic(ownerDevice, "command"));
      for (const filter of [
        topic(otherDevice, "command"),
        topic(ownerDevice, "+"),
        topic("+", "command"),
        "#",
        `$share/group/${topic(ownerDevice, "command")}`,
      ]) {
        await assert.rejects(
          board.subscribeAsync(filter),
          /subscribe|authoriz/i,
        );
      }
      for (const target of [
        topic(otherDevice, "telemetry"),
        topic(ownerDevice, "command"),
        "$CONTROL/dynamic-security/v1",
      ]) {
        await assert.rejects(
          board.publishAsync(target, "denied", { qos: 1 }),
          /not authorized/i,
        );
      }
      await assert.rejects(
        backend.publishAsync(topic(ownerDevice, "telemetry"), "denied", {
          qos: 1,
        }),
        /not authorized/i,
      );
    },
  );

  await t.test("rotates, revokes and disconnects live sessions", async () => {
    const closed = once(board, "close", { signal: AbortSignal.timeout(3000) });
    const rotated = await request(
      "POST",
      `/${ownerDevice}/token/rotate`,
      alice,
    );
    assert.equal(rotated.status, 200);
    assert.equal(rotated.cache, "no-store");
    await closed;
    await assert.rejects(deviceClient(first), /Connection refused/);
    first = rotated.data.data;
    board = await deviceClient(first);
    const disconnected = once(board, "close", {
      signal: AbortSignal.timeout(3000),
    });
    assert.equal(
      (await request("DELETE", `/${ownerDevice}/token`, alice)).status,
      204,
    );
    await disconnected;
    await assert.rejects(deviceClient(first), /Connection refused/);
    const stored = await getHash(ownerDevice);
    assert.equal(stored.tokenHash, undefined);
    assert.equal(stored.mqttRevocationPending, false);
    const status = await request("GET", `/${ownerDevice}/token`, alice);
    assert.deepEqual(status.data.data, { state: "unissued", brokerReady: true });
  });

  await t.test("deleting a device revokes MQTT access", async () => {
    const connected = await deviceClient(second);
    const closed = once(connected, "close", {
      signal: AbortSignal.timeout(3000),
    });
    assert.equal((await request("DELETE", `/${otherDevice}`, bob)).status, 204);
    await closed;
    await assert.rejects(deviceClient(second), /Connection refused/);
    assert.equal((await getHash(otherDevice)).mqttRevocationPending, false);
    assert.equal(
      (await request("POST", `/${otherDevice}/token`, bob)).status,
      404,
    );
  });

  await t.test(
    "preserves revocation intent during broker outage and reconciles after restart",
    async () => {
      const issued = await request("POST", `/${ownerDevice}/token`, alice);
      assert.equal(issued.status, 201);
      await broker.stop();
      await waitFor(() => !control.ready);
      assert.equal(
        (await request("DELETE", `/${ownerDevice}/token`, alice)).status,
        503,
      );
      let stored = await getHash(ownerDevice);
      assert.equal(stored.mqttRevocationPending, true);
      assert.equal(stored.tokenHash, undefined);
      await broker.start();
      await waitFor(() => control.ready);
      await waitFor(
        async () => !(await getHash(ownerDevice)).mqttRevocationPending,
      );
      await assert.rejects(
        deviceClient(issued.data.data),
        /Connection refused/,
      );
      stored = await getHash(ownerDevice);
      assert.equal(stored.mqttRevocationPending, false);
    },
  );

  await t.test(
    "does not issue a token when a MongoDB write fails",
    async (t) => {
      const created = await request("POST", "", alice, body);
      const id = created.data.data.deviceId;
      const origin = models.Device.updateOne.bind(models.Device);
      const findAndUpdate = models.Device.findOneAndUpdate.bind(models.Device);
      const mock = t.mock.method(
        models.Device,
        "findOneAndUpdate",
        (filter, update, options) => {
          if (
            filter.deviceId === id &&
            update.$set?.mqttRevocationPending === true
          ) {
            return {
              lean: () =>
                Promise.reject(
                  new mongoose.mongo.MongoNetworkError("Test MongoDB outage"),
                ),
            };
          }
          return findAndUpdate(filter, update, options);
        },
      );
      const failed = await request("POST", `/${id}/token`, alice);
      assert.equal(failed.status, 503);
      assert.equal(failed.data.data, undefined);
      assert.equal((await getHash(id)).tokenHash, undefined);
      mock.mock.restore();

      t.mock.method(models.Device, "updateOne", (filter, update, options) => {
        if (
          filter.deviceId === id &&
          filter.tokenHash &&
          update.$set?.mqttRevocationPending === false
        ) {
          return Promise.reject(
            new mongoose.mongo.MongoNetworkError(
              "Test MongoDB outage after broker acknowledgement",
            ),
          );
        }
        return origin(filter, update, options);
      });
      const failedAfterBroker = await request("POST", `/${id}/token`, alice);
      assert.equal(failedAfterBroker.status, 503);
      assert.equal(failedAfterBroker.data.data, undefined);
      const stored = await getHash(id);
      assert.equal(stored.tokenHash, undefined);
      assert.equal(stored.mqttRevocationPending, false);
    },
  );
});

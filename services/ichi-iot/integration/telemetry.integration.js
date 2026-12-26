import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { MongoMemoryServer } from "mongodb-memory-server-core";
import mongoose from "mongoose";
import { connectAsync } from "mqtt";
import { createApp } from "../src/app.js";
import { initializeModels } from "../src/models/index.js";
import { createMqttClient } from "../src/mqtt/client.js";
import { deviceTopic } from "../src/mqtt/deviceTopics.js";
import { createDynamicSecurity } from "../src/mqtt/dynamicSecurity.js";
import { attachTelemetrySubscriber } from "../src/mqtt/telemetrySubscriber.js";
import { createDatastreamService } from "../src/services/datastreamService.js";
import { createDeviceAuthService } from "../src/services/deviceAuthService.js";
import { createDeviceService } from "../src/services/deviceService.js";
import { createHealthService } from "../src/services/healthService.js";
import { createTelemetryReadService } from "../src/services/telemetryReadService.js";
import { createTelemetryIngest } from "../src/services/telemetryService.js";
import { createDockerBroker } from "./dockerBroker.js";

const prefix = "/api/v1/iot/devices";
const limits = {
  maxBytes: 1024,
  maxPins: 3,
  messagesPerMinute: 20,
  concurrency: 4,
  stateBatchSize: 2,
};
const retention = { telemetrySeconds: 86400, commandSeconds: 86400 };
const password = () => randomBytes(32).toString("base64url");

async function waitFor(condition) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await condition()) return;
    await delay(100);
  }
  throw new Error("Timed out waiting for Ichi telemetry.");
}

async function serve(t, handler) {
  const server = createServer(handler).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

test("Ichi MQTT Telemetry with a real Docker broker and isolated MongoDB", async (t) => {
  const brokerPassword = password();
  const broker = await createDockerBroker(t, brokerPassword);
  await broker.start();
  const mqttCredentials = {
    url: broker.url,
    username: "ichi-iot",
    password: password(),
  };
  const control = createDynamicSecurity(
    { url: broker.url, username: "admin", password: brokerPassword },
    mqttCredentials,
  );
  t.after(() => control.close());
  control.start();
  await waitFor(() => control.ready);

  const mongo = await MongoMemoryServer.create({
    binary: { version: "7.0.24" },
  });
  t.after(() => mongo.stop());
  const db = await mongoose
    .createConnection(mongo.getUri("ichi_telemetry_test"), {
      bufferCommands: false,
      serverSelectionTimeoutMS: 800,
      heartbeatFrequencyMS: 500,
    })
    .asPromise();
  t.after(() => db.close());
  const { models, telemetryStorage } = await initializeModels(db, retention);
  assert.equal(telemetryStorage, "timeseries");
  const { Device, DeviceState, Telemetry, TelemetryReceipt } = models;
  const locks = createDeviceAuthService(Device, control);
  const devices = createDeviceService(models, locks);
  const datastreams = createDatastreamService(models, locks);
  const ingest = createTelemetryIngest(
    models,
    locks,
    limits,
    retention.telemetrySeconds,
  );
  const backend = createMqttClient(mqttCredentials, {
    telemetrySession: true,
    receiveMaximum: limits.concurrency,
  });
  const subscriber = attachTelemetrySubscriber(backend, ingest, limits);
  backend.connect();
  t.after(async () => {
    await subscriber.stop();
    await backend.endAsync(true);
  });
  const clients = [];
  t.after(() => Promise.all(clients.map((client) => client.endAsync(true))));
  await waitFor(() => subscriber.ready);

  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const key = {
    ...(await exportJWK(publicKey)),
    kid: "telemetry-test",
    alg: "RS256",
  };
  const jwksUrl = new URL(
    await serve(t, (_req, res) => {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ keys: [key] }));
    }),
  );
  const auth = {
    issuer: "https://ichi-telemetry.test",
    audience: "ichi-api",
    jwksUrl,
  };
  const url = await serve(
    t,
    createApp(
      createHealthService(db, backend, subscriber),
      new Set(),
      devices,
      auth,
      locks,
      datastreams,
      createTelemetryReadService(models),
    ),
  );
  async function sign(subject) {
    return new SignJWT({})
      .setProtectedHeader({ alg: "RS256", kid: key.kid })
      .setSubject(subject)
      .setIssuer(auth.issuer)
      .setAudience(auth.audience)
      .setExpirationTime("5m")
      .sign(privateKey);
  }

  const alice = await sign("alice");
  const bob = await sign("bob");
  const deviceInput = { name: "Test ESP32", boardType: "esp32" };
  const a = (await devices.create("alice", deviceInput)).deviceId;
  const b = (await devices.create("bob", deviceInput)).deviceId;
  const c = (await devices.create("alice", deviceInput)).deviceId;
  const credentialA = await locks.issue("alice", a);
  const credentialB = await locks.issue("bob", b);
  const credentialC = await locks.issue("alice", c);
  const temperature = {
    virtualPin: "V0",
    name: "Temperature",
    dataType: "float",
    direction: "input",
    min: -20,
    max: 80,
  };
  for (const [owner, deviceId] of [
    ["alice", a],
    ["bob", b],
    ["alice", c],
  ]) {
    await datastreams.create(owner, deviceId, temperature);
  }
  await datastreams.create("alice", a, {
    virtualPin: "V1",
    name: "Visits",
    dataType: "integer",
    direction: "bidirectional",
  });
  await datastreams.create("alice", a, {
    virtualPin: "V2",
    name: "Actuator",
    dataType: "boolean",
    direction: "output",
  });
  await datastreams.create("alice", a, {
    virtualPin: "V3",
    name: "Label",
    dataType: "string",
    direction: "input",
  });

  async function connectDevice(cred) {
    const client = await connectAsync(broker.url, {
      clientId: cred.deviceId,
      username: cred.username,
      password: cred.token,
      protocolVersion: 5,
      reconnectPeriod: 0,
      connectTimeout: 2500,
    });
    client.on("error", () => {});
    clients.push(client);
    return client;
  }
  let board = await connectDevice(credentialA);
  const rateBoard = await connectDevice(credentialC);
  const get = async (deviceId, suffix, token = alice) => {
    const response = await fetch(`${url}${prefix}/${deviceId}/${suffix}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      signal: AbortSignal.timeout(5000),
    });
    return { status: response.status, body: await response.json() };
  };
  const send = (payload, client = board, id = a, options = {}) =>
    client.publishAsync(
      deviceTopic(id, "telemetry"),
      typeof payload === "string" ? payload : JSON.stringify(payload),
      { qos: 1, ...options },
    );
  const completed = (deviceId, messageId) =>
    waitFor(() =>
      TelemetryReceipt.exists({ deviceId, messageId, complete: true }),
    );
  const count = (deviceId, messageId) =>
    Telemetry.countDocuments({ "meta.deviceId": deviceId, messageId });
  const fresh = (virtualPin = "V0", value = 24.5) => ({
    messageId: randomUUID(),
    virtualPin,
    value,
  });
  const earlier = new Date(Date.now() - 60000).toISOString();
  const later = new Date(Date.now() - 30000).toISOString();
  let batch;

  await t.test(
    "processes different devices in parallel and preserves per-device work and PUBACK order",
    async (t) => {
      async function provision() {
        const { deviceId } = await devices.create("alice", deviceInput);
        await datastreams.create("alice", deviceId, temperature);
        return [
          deviceId,
          await connectDevice(await locks.issue("alice", deviceId)),
        ];
      }
      const [left, sender] = await provision();
      const [right, alternate] = await provision();
      const first = fresh("V0", 21);
      const next = fresh("V0", 26);
      const independent = fresh("V0", 23);
      const requestIds = new Map();
      const acked = [];
      const wanted = new Set([
        first.messageId,
        next.messageId,
        independent.messageId,
      ]);
      const received = (packet) => {
        if (packet.cmd !== "publish") return;
        const { messageId } = JSON.parse(packet.payload.toString());
        if (wanted.has(messageId)) requestIds.set(packet.messageId, messageId);
      };
      const sent = (packet) => {
        if (packet.cmd === "puback" && requestIds.has(packet.messageId))
          acked.push(requestIds.get(packet.messageId));
      };
      backend.on("packetreceive", received);
      backend.on("packetsend", sent);
      const { promise: paused, resolve: pause } = Promise.withResolvers();
      const { promise: released, resolve: release } = Promise.withResolvers();
      const originalWrite = DeviceState.updateOne.bind(DeviceState);
      t.mock.method(DeviceState, "updateOne", async (filter, ...args) => {
        if (filter.deviceId === left) {
          pause();
          await released;
        }
        return originalWrite(filter, ...args);
      });
      try {
        await send(first, sender, left);
        assert.notEqual(
          await Promise.race([paused, delay(4000, false, { ref: false })]),
          false,
        );
        assert.equal(requestIds.size, 1);
        await send(next, sender, left);
        await send(independent, alternate, right);
        await completed(right, independent.messageId);
        assert.equal(await count(left, next.messageId), 0);
        assert.deepEqual(acked, []);
        release();
        await completed(left, next.messageId);
        await waitFor(() => acked.length === 3);
        assert.deepEqual(acked, [...requestIds.values()]);
        assert.equal((await get(left, "state/V0")).body.data.value, 26);
      } finally {
        release();
        backend.off("packetreceive", received);
        backend.off("packetsend", sent);
      }
    },
  );

  await t.test(
    "persists a batch using the topic identity and exposes state and paginated history",
    async () => {
      batch = {
        messageId: randomUUID(),
        deviceId: b,
        timestamp: later,
        values: [
          { virtualPin: "V0", value: 30.5 },
          { virtualPin: "V1", value: 5 },
          { virtualPin: "V3", value: "$literal" },
        ],
      };
      await send(batch);
      await completed(a, batch.messageId);
      assert.equal(await count(a, batch.messageId), 3);
      assert.equal(await count(b, batch.messageId), 0);
      const state = await get(a, "state");
      assert.equal(state.status, 200);
      assert.deepEqual(
        state.body.data.map(({ value }) => value),
        [30.5, 5, "$literal"],
      );
      assert.equal(state.body.data[0].timestamp, later);
      assert.equal(state.body.data[0].deviceTimestamp, later);
      assert.ok(Date.parse(state.body.data[0].receivedAt) > Date.parse(later));
      const page = (await get(a, "telemetry?limit=1&offset=1")).body;
      assert.equal(page.data.length, 1);
      assert.deepEqual(page.pagination, { offset: 1, limit: 1, hasMore: true });
      const history = (
        await get(a, `telemetry?virtualPin=V0&from=${earlier}&to=${later}`)
      ).body;
      assert.equal(history.data.length, 1);
      assert.equal(history.data[0].virtualPin, "V0");
      assert.equal(
        (await get(a, `telemetry?from=${later}&to=${earlier}`)).status,
        400,
      );
      assert.equal((await get(a, "state/V256")).status, 400);
    },
  );

  await t.test(
    "deduplicates messageId and accepts older history without rolling back state",
    async () => {
      await send({ ...batch, values: [...batch.values].reverse() });
      await send({ ...batch, values: [{ virtualPin: "V0", value: 44 }] });
      const older = { ...fresh(), timestamp: earlier };
      await send(older);
      await completed(a, older.messageId);
      assert.equal(await count(a, batch.messageId), 3);
      assert.equal(await count(a, older.messageId), 1);
      const state = (await get(a, "state/V0")).body.data;
      assert.equal(state.messageId, batch.messageId);
      assert.equal(state.value, 30.5);

      const untimed = fresh();
      await send(untimed);
      await completed(a, untimed.messageId);
      const latest = (await get(a, "state/V0")).body.data;
      assert.equal(latest.deviceTimestamp, null);
      assert.equal(latest.timestamp, latest.receivedAt);
    },
  );

  await t.test(
    "rejects malformed, oversized, repeated-pin and invalid datastream values",
    async () => {
      const invalid = [
        fresh("V1", 3.5),
        fresh("V0", "27"),
        fresh("V0", 95),
        fresh("V2", true),
        fresh("V200"),
        fresh("V256"),
        { ...fresh(), timestamp: "invalid" },
        { ...fresh(), timestamp: new Date(Date.now() + 3600000).toISOString() },
        {
          ...fresh(),
          timestamp: new Date(Date.now() - 172800000).toISOString(),
        },
        {
          messageId: randomUUID(),
          values: [
            { virtualPin: "V0", value: 20 },
            { virtualPin: "V0", value: 22 },
          ],
        },
        {
          messageId: randomUUID(),
          values: Array.from({ length: 4 }, (_, i) => ({
            virtualPin: `V${i}`,
            value: 20,
          })),
        },
        {
          messageId: randomUUID(),
          values: [
            { virtualPin: "V0", value: 12 },
            { virtualPin: "V1", value: 4.5 },
          ],
        },
      ];
      for (const payload of invalid) await send(payload);
      await send("{broken json");
      const oversized = fresh("V3", "z".repeat(220));
      await send(JSON.stringify(oversized) + " ".repeat(limits.maxBytes));
      const retained = fresh();
      await send(retained, board, a, { retain: true });
      await send("", board, a, { retain: true });

      const barrier = fresh();
      await send(barrier);
      await completed(a, barrier.messageId);
      for (const payload of [...invalid, oversized, retained]) {
        assert.equal(await count(a, payload.messageId), 0);
        assert.equal(
          await TelemetryReceipt.exists({
            deviceId: a,
            messageId: payload.messageId,
          }),
          null,
        );
      }
    },
  );

  await t.test(
    "enforces signed REST ownership and live MQTT device ACLs",
    async () => {
      assert.equal((await get(a, "telemetry", null)).status, 401);
      for (const endpoint of ["state", "state/V0", "telemetry"]) {
        assert.equal((await get(a, endpoint, bob)).status, 404);
      }
      await assert.rejects(send(fresh(), board, b), /not authorized/i);
      const other = await connectDevice(credentialB);
      // Simulate a message already enqueued at the broker when DB authorization is revoked.
      await Device.updateOne(
        { deviceId: b },
        { $set: { mqttRevocationPending: true } },
      );
      const revoked = fresh();
      await send(revoked, other, b);
      const barrier = fresh();
      await send(barrier, rateBoard, c);
      await completed(c, barrier.messageId);
      assert.equal(await count(b, revoked.messageId), 0);
      assert.equal((await get(b, "state", bob)).body.data.length, 0);
    },
  );

  await t.test(
    "limits device traffic without treating redeliveries as new messages",
    async () => {
      const seed = fresh();
      await send(seed, rateBoard, c);
      await completed(c, seed.messageId);
      for (let index = 0; index < limits.messagesPerMinute; index++) {
        await send(seed, rateBoard, c);
      }
      const flood = Array.from({ length: limits.messagesPerMinute + 3 }, () =>
        fresh(),
      );
      for (const packet of flood) await send(packet, rateBoard, c);
      const barrier = fresh();
      await send(barrier);
      await completed(a, barrier.messageId);
      await waitFor(
        async () =>
          (await Telemetry.countDocuments({ "meta.deviceId": c })) ===
          limits.messagesPerMinute,
      );
      assert.equal(
        await Telemetry.countDocuments({ "meta.deviceId": c }),
        limits.messagesPerMinute,
      );
      assert.equal(await count(c, seed.messageId), 1);
      assert.equal(await count(c, flood.at(-1).messageId), 0);
    },
  );

  await t.test(
    "replays a partial state bulk and another device's unacknowledged commit without duplicating history",
    async (t) => {
      const id = (await devices.create("alice", deviceInput)).deviceId;
      await datastreams.create("alice", id, temperature);
      await datastreams.create("alice", id, {
        ...temperature,
        virtualPin: "V1",
      });
      const sender = await connectDevice(await locks.issue("alice", id));
      const peerId = (await devices.create("alice", deviceInput)).deviceId;
      await datastreams.create("alice", peerId, temperature);
      const peer = await connectDevice(await locks.issue("alice", peerId));
      const packet = {
        messageId: randomUUID(),
        values: [
          { virtualPin: "V0", value: 24 },
          { virtualPin: "V1", value: 25 },
        ],
      };
      const originalBulk = DeviceState.bulkWrite.bind(DeviceState);
      let attempts = 0;
      const { promise: partial, resolve: written } = Promise.withResolvers();
      const { promise: release, resolve: failBulk } = Promise.withResolvers();
      t.mock.method(DeviceState, "bulkWrite", async (operations, options) => {
        attempts++;
        if (attempts === 1) {
          await originalBulk(operations.slice(0, 1), options);
          written();
          await release;
          throw new Error("State bulk interrupted after its first operation");
        }
        return originalBulk(operations, options);
      });
      const otherReading = fresh();
      let peerRedelivered = false;
      const recordReplay = (packet) => {
        if (
          packet.cmd === "publish" &&
          packet.dup &&
          packet.topic === deviceTopic(peerId, "telemetry")
        )
          peerRedelivered = true;
      };
      backend.on("packetreceive", recordReplay);
      t.after(() => backend.off("packetreceive", recordReplay));
      try {
        await send(packet, sender, id);
        assert.notEqual(
          await Promise.race([partial, delay(4000, false, { ref: false })]),
          false,
        );
        await send(otherReading, peer, peerId);
        await completed(peerId, otherReading.messageId);
      } finally {
        failBulk();
      }
      await completed(id, packet.messageId);
      await waitFor(() => peerRedelivered);
      assert.equal(attempts, 2);
      assert.equal(await count(id, packet.messageId), 2);
      assert.equal(await count(peerId, otherReading.messageId), 1);
      assert.deepEqual(
        (await get(id, "state")).body.data.map(({ value }) => value),
        [24, 25],
      );
      const delayed = {
        ...packet,
        messageId: randomUUID(),
        timestamp: earlier,
        values: [
          { virtualPin: "V0", value: 13 },
          { virtualPin: "V1", value: 14 },
        ],
      };
      await send(delayed, sender, id);
      await completed(id, delayed.messageId);
      assert.equal(await count(id, delayed.messageId), 2);
      assert.deepEqual(
        (await get(id, "state")).body.data.map(({ value }) => value),
        [24, 25],
      );
    },
  );

  await t.test(
    "redelivers a partial write after MongoDB reconnect and resubscribes after broker restart",
    async (t) => {
      // Use a fresh device so earlier traffic does not affect the rate limit.
      const id = (await devices.create("alice", deviceInput)).deviceId;
      await datastreams.create("alice", id, temperature);
      const cred = await locks.issue("alice", id);
      let sender = await connectDevice(cred);
      const pending = fresh();
      const drop = once(backend, "close", {
        signal: AbortSignal.timeout(8000),
      });
      // The history insert completes first; a genuine DB stop interrupts the state write.
      t.mock.method(
        DeviceState,
        "updateOne",
        async () => {
          await mongo.stop({ doCleanup: false });
          throw new Error("Database was stopped");
        },
        { times: 1 },
      );
      await send(pending, sender, id);
      await drop;
      await mongo.start(true);
      await completed(id, pending.messageId);
      assert.equal(await count(id, pending.messageId), 1);
      assert.equal(
        (await get(id, "state/V0")).body.data.messageId,
        pending.messageId,
      );

      await broker.stop();
      await waitFor(() => !subscriber.ready && !control.ready);
      await broker.start();
      await waitFor(() => subscriber.ready && control.ready);
      sender = await connectDevice(cred);
      const resumed = fresh();
      await send(resumed, sender, id);
      await completed(id, resumed.messageId);
      assert.equal(await count(id, resumed.messageId), 1);
      assert.equal((await fetch(url + "/api/v1/iot/health")).status, 200);
    },
  );

  await t.test(
    "publishes a sensor reading through the ESP32 simulator script",
    async () => {
      const id = (await devices.create("alice", deviceInput)).deviceId;
      await datastreams.create("alice", id, temperature);
      const { token } = await locks.issue("alice", id);
      const script = fileURLToPath(
        new URL("../scripts/simulate-esp32.js", import.meta.url),
      );
      const { stdout, stderr } = await promisify(execFile)(
        process.execPath,
        [script],
        {
          env: {
            ...process.env,
            ICHI_MQTT_URL: broker.url,
            ICHI_SIMULATOR_DEVICE_ID: id,
            ICHI_SIMULATOR_TOKEN: token,
            ICHI_SIMULATOR_PIN: "V0",
            ICHI_SIMULATOR_MESSAGES: "1",
          },
          timeout: 8000,
          windowsHide: true,
        },
      );
      assert.ok(!stdout.includes(token) && !stderr.includes(token));
      await waitFor(() =>
        TelemetryReceipt.exists({ deviceId: id, complete: true }),
      );
      const sample = await DeviceState.findOne({
        deviceId: id,
        virtualPin: "V0",
      }).lean();
      assert.ok(sample.value >= 20 && sample.value <= 31.9);
      assert.ok(sample.deviceTimestamp instanceof Date);
    },
  );
});

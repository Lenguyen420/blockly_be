import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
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
import { loadPresenceConfig } from "../src/config/presence.js";
import { initializeModels } from "../src/models/index.js";
import { createMqttClient } from "../src/mqtt/client.js";
import { deviceTopic } from "../src/mqtt/deviceTopics.js";
import { createDynamicSecurity } from "../src/mqtt/dynamicSecurity.js";
import { attachTelemetrySubscriber } from "../src/mqtt/telemetrySubscriber.js";
import { createDatastreamService } from "../src/services/datastreamService.js";
import { createDeviceAuthService } from "../src/services/deviceAuthService.js";
import { createDeviceService } from "../src/services/deviceService.js";
import { createHealthService } from "../src/services/healthService.js";
import { createPresenceService } from "../src/services/presenceService.js";
import { createTelemetryIngest } from "../src/services/telemetryService.js";
import { createDockerBroker } from "./dockerBroker.js";

const prefix = "/api/v1/iot";
const retention = { commandSeconds: 86400, telemetrySeconds: 86400 };
const readings = { maxBytes: 1024, maxPins: 3, messagesPerMinute: 30 };
const settings = { intervalMs: 1000, timeoutMs: 3000 };
const secret = () => randomBytes(32).toString("base64url");

async function waitFor(condition, message) {
  for (let attempt = 0; attempt < 160; attempt++) {
    const result = await condition();
    if (result) return result;
    await delay(60);
  }
  assert.fail(message);
}

async function serve(t, handler) {
  const server = createServer(handler).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

function sessionFor(token) {
  const digest = createHash("sha256").update(token).digest("hex");
  return {
    startedAt: new Date().toISOString(),
    sessionId: randomUUID(),
    credentialVersion: createHash("sha256")
      .update(`ichi-presence:sha256:${digest}`)
      .digest("hex"),
  };
}

test("Ichi heartbeat environment validates interval and timeout", () => {
  assert.deepEqual(loadPresenceConfig({}), {
    intervalMs: 30000,
    timeoutMs: 90000,
  });
  assert.deepEqual(
    loadPresenceConfig({
      ICHI_HEARTBEAT_INTERVAL_SECONDS: "10",
      ICHI_HEARTBEAT_TIMEOUT_SECONDS: "20",
    }),
    { intervalMs: 10000, timeoutMs: 20000 },
  );
  assert.throws(
    () => loadPresenceConfig({ ICHI_HEARTBEAT_TIMEOUT_SECONDS: "30" }),
    /must exceed/,
  );
  assert.throws(
    () => loadPresenceConfig({ ICHI_HEARTBEAT_INTERVAL_SECONDS: "1.5" }),
    /integer/,
  );
});

test("Ichi device presence with Docker Mosquitto and isolated MongoDB", async (t) => {
  const adminPassword = secret();
  const broker = await createDockerBroker(t, adminPassword);
  await broker.start();
  const mqtt = { url: broker.url, username: "ichi-iot", password: secret() };
  const control = createDynamicSecurity(
    { url: broker.url, username: "admin", password: adminPassword },
    mqtt,
  );
  t.after(() => control.close());
  control.start();
  await waitFor(() => control.ready, "Dynamic Security was not ready");

  const mongo = await MongoMemoryServer.create({
    binary: { version: "7.0.24" },
  });
  t.after(() => mongo.stop());
  const db = await mongoose
    .createConnection(mongo.getUri("ichi_presence_test"), {
      bufferCommands: false,
      serverSelectionTimeoutMS: 800,
      heartbeatFrequencyMS: 500,
    })
    .asPromise();
  t.after(() => db.close());
  const { models } = await initializeModels(db, retention);
  const { Device } = models;
  const events = new EventEmitter();
  const changes = [];
  events.on("device.status.changed", (change) => changes.push(change));
  const locks = createDeviceAuthService(Device, control, events);
  const devices = createDeviceService(models, locks, events);
  const datastreams = createDatastreamService(models, locks);

  function startService() {
    const client = createMqttClient(mqtt, { telemetrySession: true });
    const presence = createPresenceService(Device, locks, settings, events);
    const ingest = createTelemetryIngest(
      models,
      locks,
      readings,
      retention.telemetrySeconds,
      presence.touchTelemetry,
    );
    const subscriber = attachTelemetrySubscriber(
      client,
      ingest,
      readings,
      undefined,
      presence.ingest,
    );
    presence.start();
    client.connect();
    return {
      client,
      subscriber,
      presence,
      async stop() {
        await presence.stop();
        await subscriber.stop();
        await client.endAsync(true);
      },
    };
  }
  let backend = startService();
  t.after(() => backend.stop());
  await waitFor(
    () => backend.subscriber.ready,
    "Presence subscription was not ready",
  );

  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const key = {
    ...(await exportJWK(publicKey)),
    kid: "presence-test",
    alg: "RS256",
  };
  const jwksUrl = new URL(
    await serve(t, (_req, res) => {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ keys: [key] }));
    }),
  );
  const auth = {
    jwksUrl,
    issuer: "https://ichi-presence.test",
    audience: "ichi-api",
  };
  function sign(owner) {
    return new SignJWT({})
      .setProtectedHeader({ alg: key.alg, kid: key.kid })
      .setSubject(owner)
      .setIssuer(auth.issuer)
      .setAudience(auth.audience)
      .setExpirationTime("5m")
      .sign(privateKey);
  }
  const alice = await sign("alice");
  const bob = await sign("bob");
  const health = createHealthService(db, backend.client, backend.subscriber);
  const server = await serve(
    t,
    createApp(health, new Set(), devices, auth, locks, datastreams),
  );
  const request = async (path, token = alice, method = "GET") => {
    const response = await fetch(`${server}${prefix}/devices${path}`, {
      method,
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      signal: AbortSignal.timeout(5000),
    });
    return {
      status: response.status,
      data: response.status === 204 ? null : (await response.json()).data,
    };
  };
  async function provision(ownerId, issue = true) {
    const { deviceId } = await devices.create(ownerId, {
      name: "Test ESP32",
      boardType: "esp32",
    });
    if (!issue) return { deviceId };
    await datastreams.create(ownerId, deviceId, {
      virtualPin: "V0",
      name: "Temperature",
      direction: "input",
      dataType: "integer",
    });
    return locks.issue(ownerId, deviceId);
  }
  const clients = [];
  t.after(() => Promise.all(clients.map((client) => client.endAsync(true))));
  async function connectBoard(cred, session = sessionFor(cred.token)) {
    const topic = deviceTopic(cred.deviceId, "status");
    const will = { ...session, status: "offline" };
    const client = await connectAsync(
      broker.url,
      {
        clientId: cred.deviceId,
        username: cred.deviceId,
        password: cred.token,
        protocolVersion: 5,
        reconnectPeriod: 0,
        connectTimeout: 3500,
        log: () => {},
        will: { topic, payload: JSON.stringify(will), qos: 1, retain: false },
      },
      false,
    );
    client.on("error", () => {});
    clients.push(client);
    return {
      client,
      session,
      will,
      frame: (status = "online", sequence = 0) => ({
        ...session,
        status,
        sequence,
        sentAt: new Date().toISOString(),
      }),
      publish: (packet, options = {}) =>
        client.publishAsync(topic, JSON.stringify(packet), {
          qos: 1,
          ...options,
        }),
      telemetry: (packet) =>
        client.publishAsync(
          deviceTopic(cred.deviceId, "telemetry"),
          JSON.stringify(packet),
          { qos: 1 },
        ),
    };
  }

  function afterProcessed(topic, payload, publish) {
    const client = backend.client;
    const data = JSON.stringify(payload);
    let id;
    let notification;
    const incoming = (packet) => {
      if (
        packet.cmd === "publish" &&
        packet.topic === topic &&
        packet.payload.toString() === data
      )
        id = packet.messageId;
    };
    const outgoing = (packet) => {
      if (packet.cmd === "puback" && id && packet.messageId === id)
        notification();
    };
    client.on("packetreceive", incoming);
    client.on("packetsend", outgoing);
    const processed = new Promise((resolve) => {
      notification = resolve;
    });
    const signal = AbortSignal.timeout(6000);
    let timeout;
    function cleanup() {
      client.off("packetreceive", incoming);
      client.off("packetsend", outgoing);
      signal.removeEventListener("abort", timeout);
    }
    const failure = new Promise((_, reject) => {
      timeout = () =>
        reject(
          new Error(
            "Ichi MQTT consumer did not acknowledge the test publication",
          ),
        );
      signal.addEventListener("abort", timeout, { once: true });
    });
    return Promise.race([
      Promise.all([processed, Promise.resolve().then(publish)]),
      failure,
    ]).finally(cleanup);
  }
  const statusMessage = (id, board, packet, options = {}) =>
    afterProcessed(deviceTopic(id, "status"), packet, () =>
      board.publish(packet, options),
    );
  const snapshot = (id) =>
    Device.findOne({ deviceId: id })
      .select("+presenceExpiresAt +presenceSequence +presenceSessionId")
      .lean();
  const statusOf = (id, status) =>
    waitFor(async () => {
      const value = await snapshot(id);
      return value?.status === status && value;
    }, `Device did not become ${status}`);

  await t.test(
    "tracks online, rejects retained status and isolates REST filters and summary by owner",
    async () => {
      const cred = await provision("alice");
      const foreign = await provision("bob");
      const unprovisioned = await provision("alice", false);
      const board = await connectBoard(cred);
      const other = await connectBoard(foreign);
      await statusMessage(cred.deviceId, board, board.frame(), {
        retain: true,
      });
      assert.equal((await snapshot(cred.deviceId)).status, "offline");
      await statusMessage(cred.deviceId, board, board.frame());
      await statusMessage(foreign.deviceId, other, other.frame());
      await assert.rejects(
        other.client.publishAsync(
          deviceTopic(cred.deviceId, "status"),
          JSON.stringify(board.will),
          { qos: 1 },
        ),
        /not authorized/i,
      );
      const result = await request(`/${cred.deviceId}/status`);
      assert.equal(result.status, 200);
      assert.deepEqual(Object.keys(result.data), [
        "deviceId",
        "status",
        "lastSeen",
      ]);
      assert.equal(result.data.status, "online");
      assert.ok(Date.parse(result.data.lastSeen));
      assert.equal(
        (await request(`/${cred.deviceId}/status`, null)).status,
        401,
      );
      assert.equal(
        (await request(`/${cred.deviceId}/status`, bob)).status,
        404,
      );
      assert.equal((await request("/summary", null)).status, 401);
      assert.deepEqual((await request("/summary")).data, {
        total: 2,
        online: 1,
        offline: 1,
      });
      assert.deepEqual((await request("/summary", bob)).data, {
        total: 1,
        online: 1,
        offline: 0,
      });
      assert.deepEqual(
        (await request("?status=online")).data.map(({ deviceId, status }) => [
          deviceId,
          status,
        ]),
        [[cred.deviceId, "online"]],
      );
      assert.deepEqual(
        (await request("?status=offline")).data.map(({ deviceId }) => deviceId),
        [unprovisioned.deviceId],
      );
      await statusMessage(cred.deviceId, board, board.will);
      await board.client.endAsync();
      await statusMessage(foreign.deviceId, other, other.will);
      await other.client.endAsync();
      assert.equal(
        (await request(`/${cred.deviceId}/status`)).data.status,
        "offline",
      );
      assert.deepEqual(
        changes
          .filter(({ deviceId }) => deviceId === cred.deviceId)
          .map(({ status }) => status),
        ["online", "offline"],
      );
      assert.equal(
        changes.find(({ deviceId }) => deviceId === cred.deviceId).ownerId,
        "alice",
      );
    },
  );

  await t.test(
    "extends leases via heartbeat and detects timeout despite valid telemetry",
    async () => {
      const cred = await provision("alice");
      const board = await connectBoard(cred);
      await statusMessage(cred.deviceId, board, board.frame());
      const first = await snapshot(cred.deviceId);
      await delay(350);
      const heartbeat = board.frame("heartbeat", 3);
      await statusMessage(cred.deviceId, board, heartbeat);
      const active = await snapshot(cred.deviceId);
      assert.ok(
        active.lastSeen > first.lastSeen &&
          active.presenceExpiresAt > first.presenceExpiresAt,
      );
      await statusMessage(cred.deviceId, board, heartbeat);
      await statusMessage(cred.deviceId, board, board.frame("heartbeat", 2));
      assert.equal(
        (await snapshot(cred.deviceId)).lastSeen.getTime(),
        active.lastSeen.getTime(),
      );
      await delay(350);
      const invalid = {
        messageId: randomUUID(),
        virtualPin: "V0",
        value: true,
      };
      await afterProcessed(
        deviceTopic(cred.deviceId, "telemetry"),
        invalid,
        () => board.telemetry(invalid),
      );
      assert.equal(
        (await snapshot(cred.deviceId)).lastSeen.getTime(),
        active.lastSeen.getTime(),
      );
      const valid = { ...invalid, messageId: randomUUID(), value: 22 };
      await afterProcessed(deviceTopic(cred.deviceId, "telemetry"), valid, () =>
        board.telemetry(valid),
      );
      const observed = await snapshot(cred.deviceId);
      assert.ok(observed.lastSeen > active.lastSeen);
      assert.deepEqual(observed.presenceExpiresAt, active.presenceExpiresAt);
      await afterProcessed(deviceTopic(cred.deviceId, "telemetry"), valid, () =>
        board.telemetry(valid),
      );
      assert.deepEqual(
        (await snapshot(cred.deviceId)).lastSeen,
        observed.lastSeen,
      );
      await statusOf(cred.deviceId, "offline");
      assert.equal(
        changes.findLast(({ deviceId }) => deviceId === cred.deviceId).reason,
        "heartbeat-timeout",
      );
      await statusMessage(cred.deviceId, board, board.frame("heartbeat", 4));
      await statusOf(cred.deviceId, "online");
      await statusMessage(cred.deviceId, board, board.will);
      await statusMessage(cred.deviceId, board, board.frame("heartbeat", 5));
      assert.equal((await snapshot(cred.deviceId)).status, "offline");
    },
  );

  await t.test(
    "handles a real LWT and prevents older sessions from overriding a reconnect",
    async () => {
      const cred = await provision("alice");
      const first = await connectBoard(cred);
      await statusMessage(cred.deviceId, first, first.frame());
      const closed = once(first.client, "close");
      first.client.stream.destroy();
      await closed;
      const offline = await statusOf(cred.deviceId, "offline");
      assert.equal(
        changes.findLast(({ deviceId }) => deviceId === cred.deviceId).reason,
        "offline",
      );
      const second = await connectBoard(cred);
      await statusMessage(cred.deviceId, second, second.frame("heartbeat", 1));
      await statusMessage(cred.deviceId, second, first.will);
      await statusMessage(cred.deviceId, second, first.frame("heartbeat", 100));
      const active = await statusOf(cred.deviceId, "online");
      assert.equal(active.presenceSessionId, second.session.sessionId);
      assert.ok(active.lastSeen > offline.lastSeen);
      const staleTime = new Date(Date.now() - 10000).toISOString();
      const stale = { ...second.frame("heartbeat", 8), sentAt: staleTime };
      await statusMessage(cred.deviceId, second, stale);
      assert.equal((await snapshot(cred.deviceId)).presenceSequence, 1);
    },
  );

  await t.test(
    "clears leases on rotation and revoke and rejects previous token generations",
    async () => {
      const cred = await provision("alice");
      const first = await connectBoard(cred);
      await statusMessage(cred.deviceId, first, first.frame());
      const rotated = await locks.rotate("alice", cred.deviceId);
      await statusOf(cred.deviceId, "offline");
      const second = await connectBoard(rotated);
      await statusMessage(cred.deviceId, second, first.frame("heartbeat", 8));
      assert.equal((await snapshot(cred.deviceId)).status, "offline");
      await statusMessage(cred.deviceId, second, second.frame());
      await statusMessage(cred.deviceId, second, first.will);
      assert.equal((await snapshot(cred.deviceId)).status, "online");
      await locks.revoke("alice", cred.deviceId);
      assert.equal(
        (await request(`/${cred.deviceId}/status`)).data.status,
        "offline",
      );
      assert.equal(
        (await snapshot(cred.deviceId)).presenceExpiresAt,
        undefined,
      );
      const third = await connectBoard(
        await locks.issue("alice", cred.deviceId),
      );
      await statusMessage(cred.deviceId, third, third.frame());
      assert.equal(
        (await request(`/${cred.deviceId}`, alice, "DELETE")).status,
        204,
      );
      assert.equal((await request(`/${cred.deviceId}/status`)).status, 404);
      assert.equal((await snapshot(cred.deviceId)).status, "offline");
      assert.equal(
        changes.findLast(({ deviceId }) => deviceId === cred.deviceId).reason,
        "deleted",
      );
    },
  );

  await t.test(
    "preserves a live lease on Ichi restart and expires or reconnects across broker restart",
    async () => {
      const cred = await provision("alice");
      const first = await connectBoard(cred);
      await statusMessage(cred.deviceId, first, first.frame());
      await backend.stop();
      backend = startService();
      await waitFor(
        () => backend.subscriber.ready,
        "Ichi did not restore the presence subscription",
      );
      assert.equal((await snapshot(cred.deviceId)).status, "online");
      await statusMessage(cred.deviceId, first, first.frame("heartbeat", 1));
      await broker.stop();
      await waitFor(
        () => !backend.subscriber.ready && !control.ready,
        "Broker stop did not disconnect Ichi",
      );
      await statusOf(cred.deviceId, "offline");
      await broker.start();
      await waitFor(
        () => backend.subscriber.ready && control.ready,
        "Ichi did not recover from broker restart",
      );
      const second = await connectBoard(cred);
      await statusMessage(cred.deviceId, second, second.frame());
      assert.equal(
        (await request(`/${cred.deviceId}/status`)).data.status,
        "online",
      );
    },
  );

  await t.test(
    "simulator sends heartbeat and covers graceful and unexpected disconnect",
    async () => {
      const script = fileURLToPath(
        new URL("../scripts/simulate-esp32.js", import.meta.url),
      );
      for (const mode of ["graceful", "unexpected"]) {
        const cred = await provision("alice");
        const child = promisify(execFile)(process.execPath, [script], {
          env: {
            ...process.env,
            ICHI_MQTT_URL: broker.url,
            ICHI_SIMULATOR_DEVICE_ID: cred.deviceId,
            ICHI_SIMULATOR_TOKEN: cred.token,
            ICHI_SIMULATOR_LISTEN_MS: "1600",
            ICHI_SIMULATOR_MESSAGES: "0",
            ICHI_SIMULATOR_PRESENCE: "1",
            ICHI_SIMULATOR_DISCONNECT: mode,
            ICHI_HEARTBEAT_INTERVAL_SECONDS: "1",
            ICHI_HEARTBEAT_TIMEOUT_SECONDS: "3",
          },
          timeout: 7000,
          windowsHide: true,
        });
        await Promise.all([
          child.then(({ stdout, stderr }) => {
            assert.match(stdout, /announced online/);
            assert.ok(
              !stdout.includes(cred.token) && !stderr.includes(cred.token),
            );
          }),
          waitFor(
            async () => (await snapshot(cred.deviceId)).presenceSequence === 1,
            "Simulator did not publish its heartbeat",
          ),
        ]);
        await statusOf(cred.deviceId, "offline");
        // The MongoDB write can be visible before its presence event is delivered.
        await waitFor(
          () => changes.some(({ deviceId, reason }) => deviceId === cred.deviceId && reason === "offline"),
          `Simulator did not publish the ${mode} offline event`,
        );
      }
    },
  );
});

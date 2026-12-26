import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { MongoMemoryServer } from "mongodb-memory-server-core";
import mongoose from "mongoose";
import { connectAsync } from "mqtt";
import { io } from "socket.io-client";
import { deviceTopic } from "../src/mqtt/deviceTopics.js";
import { createDockerBroker } from "./dockerBroker.js";

const origin = "http://localhost:3000";
const prefix = "/api/v1/iot";
const secret = () => randomBytes(32).toString("base64url");

async function waitFor(fn, message, attempts = 160) {
  for (let n = 0; n < attempts; n++) {
    const result = await fn();
    if (result) return result;
    await delay(50);
  }
  assert.fail(message);
}

async function listen(handler) {
  const server = createServer(handler).listen(0, "127.0.0.1");
  await once(server, "listening");
  return server;
}

function frame(client, event, predicate = () => true) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      client.off(event, listener);
      reject(new Error(`Timed out waiting for ${event}.`));
    }, 6000);
    function listener(data) {
      if (!predicate(data)) return;
      clearTimeout(timeout);
      client.off(event, listener);
      resolve(data);
    }
    client.on(event, listener);
  });
}

test("Ichi /iot with a real Socket.IO client, Docker broker and isolated MongoDB", async (t) => {
  const adminPassword = secret();
  const broker = await createDockerBroker(t, adminPassword);
  await broker.start();
  const mongo = await MongoMemoryServer.create({
    binary: { version: "7.0.24" },
    instance: { args: ["--setParameter", "enableTestCommands=1"] },
  });
  t.after(() => mongo.stop());
  const mongoUri = mongo.getUri("ichi_realtime_test");
  const db = await mongoose.createConnection(mongoUri).asPromise();
  t.after(() => db.close());
  const devices = db.collection("ichi_devices");
  const states = db.collection("ichi_device_states");
  const commandRows = db.collection("ichi_commands");

  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const key = {
    ...(await exportJWK(publicKey)),
    kid: "realtime-test",
    alg: "RS256",
  };
  const jwks = await listen((_req, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ keys: [key] }));
  });
  t.after(() => new Promise((resolve) => jwks.close(resolve)));
  const issuer = "https://ichi-realtime.test";
  const audience = "ichi-api";
  function sign(owner, seconds = 300, aud = audience) {
    return new SignJWT({})
      .setProtectedHeader({ alg: key.alg, kid: key.kid })
      .setSubject(owner)
      .setIssuer(issuer)
      .setAudience(aud)
      .setExpirationTime(Math.floor(Date.now() / 1000) + seconds)
      .sign(privateKey);
  }
  const alice = await sign("alice");
  const bob = await sign("bob");
  const probe = await listen();
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const url = `http://127.0.0.1:${port}`;
  const main = fileURLToPath(new URL("../src/main.js", import.meta.url));
  const service = spawn(process.execPath, [main], {
    env: {
      ...process.env,
      ICHI_HOST: "127.0.0.1",
      ICHI_PORT: String(port),
      ICHI_AUTH_ISSUER: issuer,
      ICHI_AUTH_AUDIENCE: audience,
      ICHI_AUTH_JWKS_URL: `http://127.0.0.1:${jwks.address().port}`,
      ICHI_CORS_ORIGINS: origin,
      MONGODB_URI: mongoUri,
      MONGODB_DNS_SERVERS: "",
      ICHI_MQTT_URL: broker.url,
      ICHI_MQTT_USERNAME: "ichi-iot",
      ICHI_MQTT_PASSWORD: secret(),
      ICHI_MQTT_ADMIN_USERNAME: "admin",
      ICHI_MQTT_ADMIN_PASSWORD: adminPassword,
      ICHI_HEARTBEAT_INTERVAL_SECONDS: "5",
      ICHI_HEARTBEAT_TIMEOUT_SECONDS: "30",
      ICHI_COMMAND_RETRY_MS: "600",
      ICHI_COMMAND_TTL_MS: "12000",
    },
    windowsHide: true,
    stdio: ["ignore", "ignore", "ignore"],
  });
  const stopped = once(service, "exit");
  t.after(async () => {
    if (service.exitCode === null && service.signalCode === null)
      service.kill();
    await stopped;
  });
  await waitFor(
    async () => {
      assert.equal(
        service.exitCode,
        null,
        "Ichi process exited before startup",
      );
      return (
        (await fetch(url + prefix + "/health").catch(() => null))?.status ===
        200
      );
    },
    "Ichi health did not become ready",
    240,
  );

  const sockets = [];
  const boards = [];
  t.after(() => sockets.forEach((socket) => socket.disconnect()));
  t.after(() => Promise.all(boards.map((board) => board.endAsync(true))));
  function openSocket(token, clientOrigin = origin, options = {}) {
    const socket = io(url + "/iot", {
      path: prefix + "/socket.io",
      auth: { token },
      extraHeaders: { Origin: clientOrigin },
      autoConnect: false,
      forceNew: true,
      reconnection: false,
      timeout: 2500,
      ...options,
    });
    sockets.push(socket);
    return socket;
  }
  async function connect(socket) {
    await new Promise((resolve, reject) => {
      socket.once("connect", connected).once("connect_error", failed);
      function connected() {
        socket.off("connect_error", failed);
        resolve();
      }
      function failed(error) {
        socket.off("connect", connected);
        reject(error);
      }
      socket.connect();
    });
    return socket;
  }
  async function request(path, { token = alice, method = "GET", body } = {}) {
    const response = await fetch(url + prefix + "/devices" + path, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body && { "Content-Type": "application/json" }),
      },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
    return {
      status: response.status,
      body: response.status === 204 ? null : await response.json(),
    };
  }
  async function provision(token = alice) {
    const created = await request("", {
      token,
      method: "POST",
      body: { name: "ESP32", boardType: "esp32" },
    });
    assert.equal(created.status, 201);
    const { deviceId } = created.body.data;
    for (const [virtualPin, direction] of [
      ["V0", "input"],
      ["V1", "bidirectional"],
    ]) {
      const stream = await request(`/${deviceId}/datastreams`, {
        token,
        method: "POST",
        body: {
          virtualPin,
          name: virtualPin,
          direction,
          dataType: "integer",
          min: 0,
          max: 100,
        },
      });
      assert.equal(stream.status, 201);
    }
    return waitFor(async () => {
      const credential = await request(`/${deviceId}/token`, {
        token,
        method: "POST",
      });
      if (credential.status === 503) return false;
      assert.equal(credential.status, 201);
      return credential.body.data;
    }, "MQTT device provisioning did not become ready");
  }
  async function boardFor(credential) {
    const { deviceId, token } = credential;
    const session = {
      sessionId: randomUUID(),
      startedAt: new Date().toISOString(),
      credentialVersion: createHash("sha256")
        .update(
          `ichi-presence:sha256:${createHash("sha256").update(token).digest("hex")}`,
        )
        .digest("hex"),
    };
    const client = await connectAsync(
      broker.url,
      {
        username: deviceId,
        clientId: deviceId,
        password: token,
        protocolVersion: 5,
        reconnectPeriod: 0,
        connectTimeout: 2200,
        log: () => {},
        will: {
          topic: deviceTopic(deviceId, "status"),
          qos: 1,
          retain: false,
          payload: JSON.stringify({ ...session, status: "offline" }),
        },
      },
      false,
    );
    boards.push(client);
    client.on("error", () => {});
    return {
      client,
      send: (event, data) =>
        client.publishAsync(
          deviceTopic(deviceId, event),
          JSON.stringify(data),
          { qos: 1 },
        ),
      online: () =>
        client.publishAsync(
          deviceTopic(deviceId, "status"),
          JSON.stringify({
            ...session,
            status: "online",
            sequence: 0,
            sentAt: new Date().toISOString(),
          }),
          { qos: 1 },
        ),
    };
  }
  function subscribe(socket, deviceId) {
    return socket.timeout(6000).emitWithAck("device:subscribe", { deviceId });
  }
  async function snapshot(socket, deviceId) {
    const next = frame(
      socket,
      "device:snapshot",
      (data) => data.deviceId === deviceId,
    );
    const [ack, data] = await Promise.all([subscribe(socket, deviceId), next]);
    assert.deepEqual(ack, {
      ok: true,
      deviceId,
      streamId: data.streamId,
      revision: data.revision,
    });
    return data;
  }
  const readSensor = (value, timestamp) => ({
    messageId: randomUUID(),
    virtualPin: "V0",
    value,
    ...(timestamp && { timestamp }),
  });

  const a = await provision();
  const b = await provision(bob);
  const board = await boardFor(a);
  const other = await boardFor(b);
  const aliceSocket = await connect(openSocket(alice));
  const bobSocket = await connect(openSocket(bob));
  const seenByBob = [];
  bobSocket.onAny((event, message) =>
    seenByBob.push([event, message.deviceId]),
  );

  await t.test(
    "authenticates the namespace and enforces CORS for polling and WebSocket",
    async () => {
      for (const token of [
        undefined,
        "wrong",
        await sign("alice", -1),
        await sign("alice", 300, "wrong-audience"),
      ]) {
        await assert.rejects(
          connect(openSocket(token)),
          (error) => error.data?.status === 401,
        );
      }
      for (const transport of ["polling", "websocket"]) {
        await assert.rejects(
          connect(
            openSocket(alice, "http://denied.test", {
              transports: [transport],
            }),
          ),
        );
      }
      assert.equal(aliceSocket.connected, true);
    },
  );

  await t.test(
    "checks room ownership, validates subscribe and applies rate limits",
    async () => {
      assert.equal((await subscribe(aliceSocket, b.deviceId)).status, 404);
      assert.equal((await subscribe(bobSocket, a.deviceId)).status, 404);
      const bad = await aliceSocket
        .timeout(5000)
        .emitWithAck("device:subscribe", { deviceId: [] });
      assert.equal(bad.status, 400);
      assert.deepEqual((await snapshot(aliceSocket, a.deviceId)).data, {
        status: { deviceId: a.deviceId, status: "offline", lastSeen: null },
        states: [],
        commands: [],
      });
      await snapshot(bobSocket, b.deviceId);
      const flood = await connect(openSocket(alice));
      for (let n = 0; n < 24; n++) {
        const result = await flood
          .timeout(3000)
          .emitWithAck("device:unsubscribe", { deviceId: a.deviceId });
        assert.equal(result.ok, true);
      }
      assert.equal((await subscribe(flood, a.deviceId)).status, 429);
      flood.disconnect();
    },
  );

  await t.test(
    "emits stored telemetry and last state in order, ignores duplicates and scopes event delivery",
    async () => {
      const first = readSensor(35);
      const delayed = readSensor(
        12,
        new Date(Date.now() - 60000).toISOString(),
      );
      const nextHistory = frame(
        aliceSocket,
        "device:telemetry",
        ({ data }) => data.messageId === first.messageId,
      );
      const nextState = frame(
        aliceSocket,
        "device:state",
        ({ data }) => data.states[0]?.value === 35,
      );
      await board.send("telemetry", first);
      const [history, state] = await Promise.all([nextHistory, nextState]);
      assert.ok(state.revision > history.revision);
      assert.equal(
        (await states.findOne({ deviceId: a.deviceId, virtualPin: "V0" }))
          .value,
        35,
      );
      let extras = 0;
      function count({ data }) {
        if (
          data.messageId === first.messageId ||
          data.states?.[0]?.value === 12
        )
          extras++;
      }
      aliceSocket.on("device:telemetry", count);
      aliceSocket.on("device:state", count);
      try {
        await board.send("telemetry", first);
        const late = frame(
          aliceSocket,
          "device:telemetry",
          ({ data }) => data.messageId === delayed.messageId,
        );
        await board.send("telemetry", delayed);
        await late;
        const bobReading = readSensor(27);
        const otherFrame = frame(
          bobSocket,
          "device:telemetry",
          ({ data }) => data.messageId === bobReading.messageId,
        );
        await other.send("telemetry", bobReading);
        await otherFrame;
        assert.equal(extras, 0);
        assert.equal(
          seenByBob.some(([, id]) => id === a.deviceId),
          false,
        );
        assert.equal(
          (await states.findOne({ deviceId: a.deviceId, virtualPin: "V0" }))
            .value,
          35,
        );
      } finally {
        aliceSocket.off("device:telemetry", count);
        aliceSocket.off("device:state", count);
      }
    },
  );

  await t.test(
    "reports REST-created command and MQTT execution ACK without credentials",
    async () => {
      await board.client.subscribeAsync(deviceTopic(a.deviceId, "command"), {
        qos: 1,
      });
      const pending = frame(
        aliceSocket,
        "device:command",
        ({ data }) => data.status === "pending",
      );
      const delivered = once(board.client, "message", {
        signal: AbortSignal.timeout(6000),
      });
      const created = await request(`/${a.deviceId}/commands`, {
        method: "POST",
        body: { virtualPin: "V1", value: 42 },
      });
      assert.equal(created.status, 202);
      const { commandId } = created.body.data;
      assert.equal((await pending).data.commandId, commandId);
      const [, encoded] = await delivered;
      assert.equal(JSON.parse(encoded).commandId, commandId);
      assert.equal(
        await states.findOne({ deviceId: a.deviceId, virtualPin: "V1" }),
        null,
      );
      const ack = frame(
        aliceSocket,
        "device:ack",
        ({ data }) => data.commandId === commandId,
      );
      const update = frame(
        aliceSocket,
        "device:state",
        ({ data }) => data.states[0]?.messageId === commandId,
      );
      const payload = { commandId, status: "acknowledged", value: 39 };
      await board.send("ack", payload);
      const [confirmation, state] = await Promise.all([ack, update]);
      assert.equal(confirmation.data.actualValue, 39);
      assert.equal(state.data.states[0].value, 39);
      assert.equal(
        (await commandRows.findOne({ commandId })).status,
        "acknowledged",
      );
      assert.equal(
        (await states.findOne({ deviceId: a.deviceId, virtualPin: "V1" }))
          .value,
        39,
      );
      assert.doesNotMatch(
        JSON.stringify(confirmation),
        /tokenHash|authorizationVersion|datastreamId|password/,
      );
      const current = await snapshot(aliceSocket, a.deviceId);
      assert.equal(
        current.data.commands.find((cmd) => cmd.commandId === commandId).status,
        "acknowledged",
      );
    },
  );

  await t.test(
    "reports presence over MQTT and LWT, then emits device deletion and removes the room",
    async () => {
      const online = frame(
        aliceSocket,
        "device:status",
        ({ data }) => data.status === "online",
      );
      await board.online();
      assert.equal((await online).data.reason, "online");
      const offline = frame(
        aliceSocket,
        "device:status",
        ({ data }) => data.status === "offline",
      );
      board.client.stream.destroy();
      assert.equal((await offline).data.reason, "offline");
      const disposable = await provision();
      await snapshot(aliceSocket, disposable.deviceId);
      let leaked = false;
      const watcher = (frame) => {
        if (frame.deviceId === disposable.deviceId) leaked = true;
      };
      bobSocket.on("device:deleted", watcher);
      try {
        const deleted = frame(
          aliceSocket,
          "device:deleted",
          (data) => data.deviceId === disposable.deviceId,
        );
        assert.equal(
          (await request(`/${disposable.deviceId}`, { method: "DELETE" }))
            .status,
          204,
        );
        assert.equal((await deleted).deviceId, disposable.deviceId);
        assert.equal(
          (await subscribe(aliceSocket, disposable.deviceId)).status,
          404,
        );
        assert.equal(leaked, false);
      } finally {
        bobSocket.off("device:deleted", watcher);
      }
    },
  );

  await t.test(
    "unsubscribes and restores latest state via a fresh snapshot after reconnect",
    async () => {
      const live = await boardFor(a);
      const left = await aliceSocket
        .timeout(5000)
        .emitWithAck("device:unsubscribe", { deviceId: a.deviceId });
      assert.deepEqual(left, { ok: true, deviceId: a.deviceId });
      const missed = readSensor(65);
      let received = 0;
      const count = ({ data }) => {
        if (data.messageId === missed.messageId) received++;
      };
      aliceSocket.on("device:telemetry", count);
      try {
        await live.send("telemetry", missed);
        await waitFor(
          () =>
            states.findOne({
              deviceId: a.deviceId,
              messageId: missed.messageId,
            }),
          "Missed telemetry was not saved",
        );
        const barrier = readSensor(28);
        const processed = frame(
          bobSocket,
          "device:telemetry",
          ({ data }) => data.messageId === barrier.messageId,
        );
        await other.send("telemetry", barrier);
        await processed;
        assert.equal(received, 0);
        aliceSocket.io.reconnection(true).reconnectionDelay(50);
        const reconnected = frame(aliceSocket, "connect");
        aliceSocket.io.engine.close();
        await reconnected;
        aliceSocket.io.reconnection(false);
        const recovered = await snapshot(aliceSocket, a.deviceId);
        assert.equal(
          recovered.data.states.find(({ virtualPin }) => virtualPin === "V0")
            .value,
          65,
        );
        assert.equal(received, 0);
      } finally {
        aliceSocket.off("device:telemetry", count);
      }
    },
  );

  await t.test(
    "emits no realtime telemetry until MongoDB accepts the write",
    async () => {
      const credential = await provision();
      const sender = await boardFor(credential);
      await snapshot(aliceSocket, credential.deviceId);
      const sample = readSensor(55);
      const admin = db.db.admin();
      const seen = [];
      function collect({ data }) {
        if (data.messageId === sample.messageId) seen.push(data);
      }
      aliceSocket.on("device:telemetry", collect);
      try {
        await admin.command({
          configureFailPoint: "failCommand",
          mode: "alwaysOn",
          data: { failCommands: ["insert"], errorCode: 2 },
        });
        try {
          await sender.send("telemetry", sample);
          await waitFor(async () => {
            const health = await (await fetch(url + prefix + "/health")).json();
            return health.checks.mqtt === "down";
          }, "Failed MongoDB insert did not defer MQTT processing");
          assert.equal(seen.length, 0);
          assert.equal(
            await states.findOne({ deviceId: credential.deviceId }),
            null,
          );
        } finally {
          await admin.command({
            configureFailPoint: "failCommand",
            mode: "off",
          });
        }
        await waitFor(
          () => seen.length === 1,
          "Persisted MQTT redelivery did not reach the socket",
        );
        assert.equal(
          (
            await db
              .collection("ichi_telemetry")
              .findOne({ messageId: sample.messageId })
          ).value,
          55,
        );
      } finally {
        aliceSocket.off("device:telemetry", collect);
      }
    },
  );

  await t.test(
    "revokes idle rooms on ownership transfer and disconnects expired JWTs",
    async () => {
      const transferable = await provision();
      await snapshot(aliceSocket, transferable.deviceId);
      const removed = frame(
        aliceSocket,
        "device:unsubscribe",
        (data) => data.deviceId === transferable.deviceId,
      );
      await devices.updateOne(
        { deviceId: transferable.deviceId },
        { $set: { ownerId: "bob" } },
      );
      assert.equal((await removed).reason, "access-revoked");
      assert.equal(
        (await subscribe(aliceSocket, transferable.deviceId)).status,
        404,
      );
      await snapshot(bobSocket, transferable.deviceId);

      const shortLived = await connect(openSocket(await sign("alice", 3)));
      await snapshot(shortLived, a.deviceId);
      const [reason] = await once(shortLived, "disconnect", {
        signal: AbortSignal.timeout(6000),
      });
      assert.equal(reason, "io server disconnect");
      await assert.rejects(
        connect(shortLived),
        (error) => error.data?.status === 401,
      );
    },
  );
});

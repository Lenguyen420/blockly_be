import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { MongoMemoryServer } from "mongodb-memory-server-core";
import mongoose from "mongoose";
import { connectAsync } from "mqtt";
import { createApp } from "../src/app.js";
import { initializeModels } from "../src/models/index.js";
import { createMqttClient } from "../src/mqtt/client.js";
import { createCommandPublisher } from "../src/mqtt/commandPublisher.js";
import { deviceTopic } from "../src/mqtt/deviceTopics.js";
import { createDynamicSecurity } from "../src/mqtt/dynamicSecurity.js";
import { attachTelemetrySubscriber } from "../src/mqtt/telemetrySubscriber.js";
import { createCommandService } from "../src/services/commandService.js";
import { createDatastreamService } from "../src/services/datastreamService.js";
import { createDeviceAuthService } from "../src/services/deviceAuthService.js";
import { createDeviceService } from "../src/services/deviceService.js";
import { createHealthService } from "../src/services/healthService.js";
import { createDockerBroker } from "./dockerBroker.js";

const prefix = "/api/v1/iot";
const limits = { ttlMs: 7000, retryMs: 500, maxAttempts: 3, perMinute: 12 };
const readings = { maxBytes: 1024, maxPins: 3 };
const secret = () => randomBytes(32).toString("base64url");

async function waitFor(condition, message) {
  for (let attempt = 0; attempt < 125; attempt++) {
    const result = await condition();
    if (result) return result;
    await delay(80);
  }
  assert.fail(message);
}

async function serve(t, handler) {
  const server = createServer(handler).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

test("Ichi Device Commands with Docker Mosquitto and isolated MongoDB", async (t) => {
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
  await waitFor(
    () => control.ready,
    "Dynamic Security provisioning was not ready",
  );

  const mongo = await MongoMemoryServer.create({
    binary: { version: "7.0.24" },
  });
  t.after(() => mongo.stop());
  const db = await mongoose
    .createConnection(mongo.getUri("ichi_commands_test"), {
      bufferCommands: false,
      serverSelectionTimeoutMS: 800,
      heartbeatFrequencyMS: 500,
    })
    .asPromise();
  t.after(() => db.close());
  const { models } = await initializeModels(db, {
    commandSeconds: 86400,
    telemetrySeconds: 86400,
  });
  const { Command, DeviceState } = models;
  const locks = createDeviceAuthService(models.Device, control);
  const devices = createDeviceService(models, locks);
  const datastreams = createDatastreamService(models, locks);
  const backend = createMqttClient(mqtt, { telemetrySession: true });
  const commands = createCommandService(
    models,
    locks,
    limits,
    createCommandPublisher(mqtt),
    () => subscriber.ready,
  );
  const subscriber = attachTelemetrySubscriber(
    backend,
    async () => {},
    readings,
    commands.acknowledge,
  );
  backend.connect();
  commands.start();
  t.after(async () => {
    await commands.stop();
    await subscriber.stop();
    await backend.endAsync(true);
  });
  await waitFor(() => subscriber.ready, "ACK subscription was not ready");

  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const key = {
    ...(await exportJWK(publicKey)),
    alg: "RS256",
    kid: "commands-test",
  };
  const jwksUrl = new URL(
    await serve(t, (_req, res) => {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ keys: [key] }));
    }),
  );
  const auth = {
    jwksUrl,
    issuer: "https://ichi-commands.test",
    audience: "ichi-api",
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
      undefined,
      commands,
    ),
  );
  const sign = (owner) =>
    new SignJWT({})
      .setProtectedHeader({ alg: key.alg, kid: key.kid })
      .setSubject(owner)
      .setIssuer(auth.issuer)
      .setAudience(auth.audience)
      .setExpirationTime("5m")
      .sign(privateKey);
  const alice = await sign("alice");
  const bob = await sign("bob");
  const output = {
    virtualPin: "V1",
    name: "Actuator",
    dataType: "integer",
    direction: "output",
    min: 0,
    max: 10,
  };
  async function provision(ownerId, issue = true) {
    const { deviceId } = await devices.create(ownerId, {
      name: "Test ESP32",
      boardType: "esp32",
    });
    await datastreams.create(ownerId, deviceId, output);
    return issue ? locks.issue(ownerId, deviceId) : { deviceId };
  }

  const credentials = await provision("alice");
  const otherCredentials = await provision("bob");
  const a = credentials.deviceId;
  const b = otherCredentials.deviceId;
  await datastreams.create("alice", a, {
    ...output,
    virtualPin: "V2",
    direction: "input",
  });
  await datastreams.create("alice", a, {
    ...output,
    virtualPin: "V3",
    direction: "bidirectional",
  });
  const clients = [];
  t.after(() => Promise.all(clients.map((client) => client.endAsync(true))));

  async function connectBoard(cred) {
    const { deviceId } = cred;
    const client = await connectAsync(broker.url, {
      clientId: deviceId,
      username: deviceId,
      password: cred.token,
      protocolVersion: 5,
      reconnectPeriod: 0,
      connectTimeout: 2000,
      log: () => {},
    });
    client.on("error", () => {});
    clients.push(client);
    const messages = [];
    client.on("message", (_topic, payload, packet) => {
      messages.push({
        ...JSON.parse(payload.toString()),
        qos: packet.qos,
        retain: packet.retain,
      });
    });
    const [grant] = await client.subscribeAsync(
      deviceTopic(deviceId, "command"),
      { qos: 1, rap: true },
    );
    assert.equal(grant.qos, 1);
    return {
      client,
      messages,
      send: (ack, id = deviceId, options = {}) =>
        client.publishAsync(deviceTopic(id, "ack"), JSON.stringify(ack), {
          qos: 1,
          ...options,
        }),
    };
  }

  let board = await connectBoard(credentials);
  const other = await connectBoard(otherCredentials);
  async function request(path, { id = a, token = alice, body } = {}) {
    const response = await fetch(
      `${url}${prefix}/devices/${id}/commands${path}`,
      {
        method: body ? "POST" : "GET",
        headers: {
          ...(token && { Authorization: `Bearer ${token}` }),
          ...(body && { "Content-Type": "application/json" }),
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(5000),
      },
    );
    return {
      status: response.status,
      location: response.headers.get("location"),
      body: await response.json(),
    };
  }
  async function create(options = {}, pin = "V1", value = 5, expiry = {}) {
    const reply = await request("", {
      ...options,
      body: { virtualPin: pin, value, ...expiry },
    });
    assert.equal(reply.status, 202, JSON.stringify(reply.body));
    const command = reply.body.data;
    assert.equal(command.status, "pending");
    assert.equal(
      reply.location,
      `${prefix}/devices/${command.deviceId}/commands/${command.commandId}`,
    );
    return command;
  }
  const stored = (command) =>
    Command.findOne({ commandId: command.commandId }).lean();
  const getStatus = (command, status) =>
    waitFor(async () => {
      const row = await stored(command);
      return row?.status === status && row;
    }, `Command did not reach ${status}`);
  const delivered = (target, command, count = 1) =>
    waitFor(() => {
      const matches = target.messages.filter(
        ({ commandId }) => commandId === command.commandId,
      );
      return matches.length >= count && matches;
    }, `Expected ${count} command deliveries`);
  const state = (id = a, pin = "V1") =>
    DeviceState.findOne({ deviceId: id, virtualPin: pin }).lean();
  const ack = (command, value = 4) => ({
    commandId: command.commandId,
    status: "acknowledged",
    value,
  });
  let successful;

  await t.test(
    "rejects unauthorized, foreign, unprovisioned and invalid commands",
    async () => {
      const unprovisioned = await provision("alice", false);
      const body = { virtualPin: "V1", value: 5 };
      assert.equal((await request("", { token: null, body })).status, 401);
      assert.equal((await request("", { token: bob, body })).status, 404);
      assert.equal(
        (await request("", { id: unprovisioned.deviceId, body })).status,
        409,
      );
      for (const invalid of [
        { virtualPin: "V2", value: 1 },
        { ...body, value: 1.5 },
        { ...body, value: true },
        { ...body, value: 11 },
        { ...body, virtualPin: "V256" },
        { ...body, expiresAt: new Date(Date.now() - 1000).toISOString() },
        {
          ...body,
          ttlMs: 100,
          expiresAt: new Date(Date.now() + 10000).toISOString(),
        },
      ])
        assert.equal((await request("", { body: invalid })).status, 400);
      assert.equal(
        (await request("", { body: { ...body, virtualPin: "V99" } })).status,
        404,
      );
    },
  );

  await t.test(
    "publishes QoS 1 without retain and persists the actual value only after execution ACK",
    async () => {
      successful = await create();
      const [message] = await delivered(board, successful);
      assert.deepEqual(message, {
        commandId: successful.commandId,
        virtualPin: "V1",
        value: 5,
        expiresAt: successful.expiresAt,
        qos: 1,
        retain: false,
      });
      await getStatus(successful, "sent");
      assert.equal(await state(), null);
      await board.send(ack(successful, 99));
      await board.send({ ...ack(successful), virtualPin: "V3" });
      await board.send({ ...ack(successful), deviceId: b });
      const confirmed = await getStatus(successful, "acknowledged");
      const updated = await waitFor(() => state(), "ACK did not update state");
      assert.equal(confirmed.actualValue, 4);
      assert.equal(updated.value, 4);
      assert.equal(updated.messageId, successful.commandId);
      assert.equal(await state(b), null);
      await board.send(ack(successful, 6));
      await delay(200);
      assert.equal((await state()).value, 4);
      assert.deepEqual(
        (await stored(successful)).acknowledgedAt,
        confirmed.acknowledgedAt,
      );
      const view = (await request(`/${successful.commandId}`)).body.data;
      assert.equal(view.actualValue, 4);
      assert.equal(view.authorizationVersion, undefined);
      assert.equal(view.datastreamId, undefined);
    },
  );

  await t.test(
    "rejects cross-device ACK and history reads and records a failed execution",
    async () => {
      const command = await create({}, "V3");
      await delivered(board, command);
      await assert.rejects(other.send(ack(command), a), /not authorized/i);
      await other.send({ ...ack(command), deviceId: a });
      await getStatus(command, "sent");
      await delay(200);
      assert.equal((await stored(command)).status, "sent");
      assert.equal(await state(a, "V3"), null);
      assert.equal((await request("", { token: bob })).status, 404);
      assert.equal(
        (await request(`/${command.commandId}`, { token: bob })).status,
        404,
      );
      assert.equal(
        (await request(`/${command.commandId}`, { id: b, token: bob })).status,
        404,
      );
      await board.send({
        commandId: command.commandId,
        status: "failed",
        error: "Actuator jammed.",
      });
      assert.equal(
        (await getStatus(command, "failed")).error,
        "Actuator jammed.",
      );
      assert.equal(await state(a, "V3"), null);
      const from = new Date(Date.parse(command.createdAt) - 1000).toISOString();
      const to = new Date(Date.parse(command.createdAt) + 1000).toISOString();
      const page = (
        await request(
          `?virtualPin=V3&status=failed&from=${from}&to=${to}&limit=1&offset=0`,
        )
      ).body;
      assert.deepEqual(
        page.data.map(({ commandId }) => commandId),
        [command.commandId],
      );
      assert.deepEqual(page.pagination, {
        limit: 1,
        offset: 0,
        hasMore: false,
      });
      assert.equal((await request("?limit=1")).body.pagination.hasMore, true);
      assert.equal((await request(`?from=${to}&to=${from}`)).status, 400);
    },
  );

  await t.test(
    "retries with the same commandId up to the limit and ignores a late ACK",
    async () => {
      const command = await create({}, "V3", 9, { ttlMs: 2600 });
      const packets = await delivered(board, command, limits.maxAttempts);
      assert.ok(
        packets.every(({ expiresAt }) => expiresAt === command.expiresAt),
      );
      const expired = await getStatus(command, "expired");
      assert.equal(expired.attempts, limits.maxAttempts);
      await board.send(ack(command, 9));
      await delay(250);
      assert.equal((await stored(command)).status, "expired");
      assert.equal(await state(a, "V3"), null);
      assert.equal(
        board.messages.filter(
          ({ commandId }) => commandId === command.commandId,
        ).length,
        limits.maxAttempts,
      );
    },
  );

  await t.test(
    "revocation and reissue prevent delivery or ACK for the previous credentials",
    async () => {
      const command = await create({}, "V3");
      await delivered(board, command);
      await locks.revoke("alice", a);
      assert.equal(
        (await request("", { body: { virtualPin: "V3", value: 5 } })).status,
        409,
      );
      const rotated = await locks.issue("alice", a);
      board = await connectBoard(rotated);
      await board.send(ack(command));
      const failed = await getStatus(command, "failed");
      assert.equal(failed.error, "Device authorization changed.");
      assert.equal(
        board.messages.some(({ commandId }) => commandId === command.commandId),
        false,
      );
      assert.equal(await state(a, "V3"), null);
    },
  );

  await t.test(
    "commands expire while a board is offline and resume after a broker restart",
    async () => {
      await board.client.endAsync();
      const offline = await create({}, "V3", 6, { ttlMs: 1500 });
      const expired = await getStatus(offline, "expired");
      assert.equal(expired.sentAt, null);
      assert.equal(await state(a, "V3"), null);
      await broker.stop();
      await waitFor(
        () => !subscriber.ready && !control.ready,
        "Broker disconnect was not observed",
      );
      const pending = await create({ id: b, token: bob }, "V1", 3, {
        ttlMs: 20000,
      });
      assert.equal((await stored(pending)).attempts, 0);
      await broker.start();
      const recovered = await connectBoard(otherCredentials);
      await delivered(recovered, pending);
      await recovered.send(ack(pending, 3));
      await getStatus(pending, "acknowledged");
      assert.equal((await fetch(url + prefix + "/health")).status, 200);
    },
  );

  await t.test(
    "recovers the ACK state write following a real MongoDB outage",
    async (t) => {
      const cred = await provision("alice");
      const target = await connectBoard(cred);
      const command = await create({ id: cred.deviceId }, "V1", 6, {
        ttlMs: 20000,
      });
      await delivered(target, command);
      const disconnected = once(backend, "close", {
        signal: AbortSignal.timeout(8000),
      });
      t.mock.method(
        DeviceState,
        "updateOne",
        async () => {
          await mongo.stop({ doCleanup: false });
          throw new Error("MongoDB stopped");
        },
        { times: 1 },
      );
      await target.send(ack(command, 7));
      await disconnected;
      await mongo.start(true);
      const recovered = await getStatus(command, "acknowledged");
      const actual = await waitFor(
        () => state(cred.deviceId),
        "DeviceState was not recovered",
      );
      assert.equal(actual.value, 7);
      assert.equal(actual.messageId, command.commandId);
      assert.equal(recovered.actualValue, 7);
      assert.equal(
        await Command.countDocuments({ commandId: command.commandId }),
        1,
      );
    },
  );

  await t.test("rate limits requests per device", async () => {
    const cred = await provision("alice");
    const options = { id: cred.deviceId };
    for (let index = 0; index < limits.perMinute; index++) {
      let result;
      await waitFor(async () => {
        result = await request("", {
          ...options,
          body: { virtualPin: "V1", value: 5, ttlMs: 100 },
        });
        return result.status !== 409;
      }, "Device lock did not become available");
      assert.equal(result.status, 202, JSON.stringify(result.body));
    }
    await waitFor(async () => {
      const reply = await request("", {
        ...options,
        body: { virtualPin: "V1", value: 5 },
      });
      if (reply.status === 409) return false;
      assert.equal(reply.status, 429);
      return true;
    }, "The rate limit could not be checked");
  });

  await t.test(
    "ESP32 simulator receives an MQTT command and publishes execution ACK",
    async () => {
      const cred = await provision("alice");
      const script = fileURLToPath(
        new URL("../scripts/simulate-esp32.js", import.meta.url),
      );
      const child = spawn(process.execPath, [script], {
        env: {
          ...process.env,
          ICHI_MQTT_URL: broker.url,
          ICHI_SIMULATOR_DEVICE_ID: cred.deviceId,
          ICHI_SIMULATOR_TOKEN: cred.token,
          ICHI_SIMULATOR_LISTEN_MS: "4500",
          ICHI_SIMULATOR_MESSAGES: "1",
          ICHI_SIMULATOR_FAIL_COMMANDS: "0",
        },
        windowsHide: true,
      });
      let outputText = "";
      child.stdout.on("data", (data) => {
        outputText += data;
      });
      child.stderr.on("data", (data) => {
        outputText += data;
      });
      const closed = once(child, "close");
      try {
        // The simulator publishes its first sample after the command subscription is ready.
        await waitFor(() => {
          assert.equal(child.exitCode, null, "ESP32 simulator exited before subscribing");
          return outputText.includes("Ichi ESP32 published sample");
        }, "ESP32 simulator did not subscribe");
        const command = await create({ id: cred.deviceId }, "V1", 8);
        assert.equal((await getStatus(command, "acknowledged")).actualValue, 8);
        assert.deepEqual(await closed, [0, null]);
        assert.ok(outputText.includes("Ichi ESP32 executed command"));
        assert.ok(!outputText.includes(cred.token));
      } finally {
        if (child.exitCode === null) child.kill();
        await closed;
      }
    },
  );
});

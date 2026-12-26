import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { MongoMemoryServer } from "mongodb-memory-server-core";
import mongoose from "mongoose";
import { connectAsync } from "mqtt";
import { io } from "socket.io-client";
import { deviceTopic } from "../src/mqtt/deviceTopics.js";
import { createDockerBroker } from "./dockerBroker.js";

export const prefix = "/api/v1/iot";
const origin = "http://localhost:3000";
const secret = () => randomBytes(32).toString("base64url");

export async function waitFor(check, message, timeout = 10000) {
  const deadline = Date.now() + timeout;
  do {
    const found = await check();
    if (found) return found;
    await delay(40);
  } while (Date.now() < deadline);
  assert.fail(message);
}

export function nextEvent(client, event, match = () => true, timeout = 9000) {
  return new Promise((resolve, reject) => {
    const deadline = setTimeout(() => {
      client.off(event, receive);
      reject(new Error(`Timed out waiting for ${event}.`));
    }, timeout);
    function receive(value) {
      if (!match(value)) return;
      clearTimeout(deadline);
      client.off(event, receive);
      resolve(value);
    }
    client.on(event, receive);
  });
}

async function listen(handler) {
  const server = createServer(handler).listen(0, "127.0.0.1");
  await once(server, "listening");
  return server;
}

export async function startSystem(t, kind, overrides = {}) {
  assert.ok(["e2e", "load"].includes(kind));
  const cleanups = [];
  t.after(async () => {
    const failures = [];
    for (const cleanup of cleanups.reverse()) {
      try {
        await cleanup();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length)
      throw new AggregateError(failures, "Ichi fixture cleanup failed");
  });

  const adminPassword = secret();
  const mqttPassword = secret();
  const broker = await createDockerBroker(t, adminPassword);
  await broker.start();
  const mongo = await MongoMemoryServer.create({
    binary: { version: "7.0.24" },
  });
  cleanups.push(() => mongo.stop());
  const mongoUri = mongo.getUri(`ichi_${kind}_test`);
  const db = await mongoose
    .createConnection(mongoUri, { serverSelectionTimeoutMS: 2000 })
    .asPromise();
  cleanups.push(() => db.close());

  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const key = {
    ...(await exportJWK(publicKey)),
    kid: "ichi-system-test",
    alg: "RS256",
  };
  const issuer = "https://ichi-system.test";
  const audience = "ichi-api";
  const jwks = await listen((_req, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ keys: [key] }));
  });
  cleanups.push(() => new Promise((resolve) => jwks.close(resolve)));
  const probe = await listen();
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const url = `http://127.0.0.1:${port}`;
  const child = fork(
    fileURLToPath(new URL("../src/main.js", import.meta.url)),
    [],
    {
      execArgv: [
        "--import",
        new URL("./serviceProbe.js", import.meta.url).href,
      ],
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      windowsHide: true,
      env: {
        ...process.env,
        ...overrides,
        ICHI_HOST: "127.0.0.1",
        ICHI_PORT: String(port),
        ICHI_AUTH_ISSUER: issuer,
        ICHI_AUTH_AUDIENCE: audience,
        ICHI_AUTH_JWKS_URL: `http://127.0.0.1:${jwks.address().port}`,
        ICHI_CORS_ORIGINS: overrides.ICHI_CORS_ORIGINS ?? origin,
        MONGODB_URI: mongoUri,
        MONGODB_DNS_SERVERS: "",
        ICHI_MQTT_URL: broker.url,
        ICHI_MQTT_USERNAME: "ichi-iot",
        ICHI_MQTT_PASSWORD: mqttPassword,
        ICHI_MQTT_ADMIN_USERNAME: "admin",
        ICHI_MQTT_ADMIN_PASSWORD: adminPassword,
      },
    },
  );
  let logs = "";
  for (const stream of [child.stdout, child.stderr])
    stream.on("data", (chunk) => {
      logs = (logs + chunk).slice(-1048576);
    });
  const exited = once(child, "exit");
  let stopping;
  function stop() {
    stopping ??= (async () => {
      if (child.connected) child.send("ichi-test-stop");
      const kill = setTimeout(() => child.kill(), 12000);
      try {
        const [code] = await exited;
        return code;
      } finally {
        clearTimeout(kill);
      }
    })();
    return stopping;
  }
  cleanups.push(stop);
  await waitFor(
    async () => {
      assert.equal(child.exitCode, null, "Ichi exited before becoming ready");
      return (
        await fetch(url + prefix + "/health", {
          signal: AbortSignal.timeout(1500),
        }).catch(() => null)
      )?.ok;
    },
    "Isolated Ichi service did not become ready",
    18000,
  );

  async function sign(ownerId) {
    return new SignJWT({})
      .setProtectedHeader({ alg: key.alg, kid: key.kid })
      .setSubject(ownerId)
      .setIssuer(issuer)
      .setAudience(audience)
      .setExpirationTime("15m")
      .sign(privateKey);
  }
  const owner = await sign("ichi-test-owner");
  const foreign = await sign("ichi-test-foreign");
  async function request(path, { token = owner, method = "GET", body } = {}) {
    const response = await fetch(url + prefix + path, {
      method,
      headers: {
        ...(token && { Authorization: `Bearer ${token}` }),
        ...(body && { "Content-Type": "application/json" }),
      },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
    return {
      status: response.status,
      json: response.status === 204 ? null : await response.json(),
    };
  }
  async function expect(path, status, options) {
    const result = await request(path, options);
    assert.equal(
      result.status,
      status,
      `Unexpected HTTP status for ${options?.method ?? "GET"} ${path}`,
    );
    return result.json;
  }
  async function subscribe(client, deviceId) {
    const snapshot = nextEvent(
      client,
      "device:snapshot",
      (event) => event.deviceId === deviceId,
    );
    const response = client
      .timeout(8000)
      .emitWithAck("device:subscribe", { deviceId });
    const [confirmed, data] = await Promise.all([response, snapshot]);
    assert.equal(confirmed.ok, true);
    return data;
  }
  async function socket(token = owner) {
    const client = io(url + "/iot", {
      path: prefix + "/socket.io",
      auth: { token },
      extraHeaders: { Origin: origin },
      transports: ["websocket"],
      forceNew: true,
      autoConnect: false,
      reconnection: false,
    });
    cleanups.push(() => client.disconnect());
    const opened = once(client, "connect", {
      signal: AbortSignal.timeout(6000),
    });
    client.connect();
    await opened;
    return client;
  }
  async function mqttClient(credentials) {
    const id = credentials.deviceId;
    const client = await connectAsync(
      broker.url,
      {
        clientId: id,
        username: id,
        password: credentials.token,
        protocolVersion: 5,
        reconnectPeriod: 0,
        connectTimeout: 3000,
        log: () => {},
      },
      false,
    );
    client.on("error", () => {});
    cleanups.push(() => client.endAsync(true));
    const session = {
      sessionId: randomUUID(),
      startedAt: new Date().toISOString(),
      credentialVersion: createHash("sha256")
        .update(
          `ichi-presence:sha256:${createHash("sha256").update(credentials.token).digest("hex")}`,
        )
        .digest("hex"),
    };
    const send = (event, data) =>
      client.publishAsync(deviceTopic(id, event), JSON.stringify(data), {
        qos: 1,
      });
    return {
      client,
      send,
      heartbeat: () =>
        send("status", {
          ...session,
          status: "heartbeat",
          sentAt: new Date().toISOString(),
          sequence: 0,
        }),
    };
  }

  return {
    broker,
    db: db.db,
    mongoUri,
    child,
    owner,
    foreign,
    url,
    expect,
    request,
    subscribe,
    socket,
    mqttClient,
    stop,
    logContains: (value) => logs.includes(value),
    credentialsHidden: () =>
      [adminPassword, mqttPassword, owner, foreign].every(
        (value) => !logs.includes(value),
      ),
  };
}

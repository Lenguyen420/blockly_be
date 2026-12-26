import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { MongoMemoryServer } from "mongodb-memory-server-core";
import mongoose from "mongoose";
import { createApp } from "../src/app.js";
import { loadAuthConfig } from "../src/config/auth.js";
import { initializeModels } from "../src/models/index.js";
import { createDeviceService } from "../src/services/deviceService.js";
import { createHealthService } from "../src/services/healthService.js";

const prefix = "/api/v1/iot/devices";
const databaseName = "ichi_devices_test";
const issuer = "https://issuer.example";
const audience = "ichi-api";
const newDevice = {
  name: "Lab [A] ESP32",
  boardType: "esp32",
  projectId: "project-1",
};
const deviceIdPattern = /^ichi-[a-f0-9-]{36}$/;

async function serve(t, handler) {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

test("Device Management REST API", async (t) => {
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
    .createConnection(mongo.getUri(databaseName))
    .asPromise();
  assert.equal(connection.name, databaseName);
  const legacy = connection.db.collection("ichi_devices");
  await legacy.createIndex({ tokenHash: 1 }, { unique: true });
  const { models } = await initializeModels(connection, {
    telemetrySeconds: 86400,
    commandSeconds: 86400,
  });
  const devices = createDeviceService(models);
  const health = createHealthService(connection, { connected: true });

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
  const auth = loadAuthConfig({
    ICHI_AUTH_ISSUER: issuer,
    ICHI_AUTH_AUDIENCE: audience,
    ICHI_AUTH_JWKS_URL: jwks,
  });
  const url = await serve(t, createApp(health, new Set(), devices, auth));

  const sign = (sub, claims = {}, signingKey = privateKey) =>
    new SignJWT({})
      .setProtectedHeader({ alg: "RS256", kid: "test-key" })
      .setIssuer(claims.issuer ?? issuer)
      .setAudience(claims.audience ?? audience)
      .setSubject(sub)
      .setExpirationTime(claims.expires ?? "5m")
      .sign(signingKey);
  const alice = await sign("alice");
  const bob = await sign("bob");

  async function request(method, path, accessToken, body, origin = url) {
    const headers = {};
    if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const response = await fetch(origin + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return {
      status: response.status,
      headers: response.headers,
      data: response.status === 204 ? null : await response.json(),
    };
  }

  await t.test(
    "health is public and device management fails closed",
    async (t) => {
      const closed = await serve(
        t,
        createApp(health, new Set(), devices, null),
      );
      assert.equal(
        (
          await request(
            "GET",
            "/api/v1/iot/health",
            undefined,
            undefined,
            closed,
          )
        ).status,
        200,
      );
      assert.equal(
        (await request("GET", prefix, alice, undefined, closed)).status,
        503,
      );
      const anonymous = await request("GET", prefix);
      assert.equal(anonymous.status, 401);
      assert.equal(anonymous.headers.get("www-authenticate"), "Bearer");
      const path = `${prefix}/ichi-unauthenticated-test`;
      for (const [method, target] of [
        ["POST", prefix],
        ["GET", path],
        ["PATCH", path],
        ["DELETE", path],
      ]) {
        assert.equal((await request(method, target)).status, 401);
      }

      const { privateKey: otherKey } = await generateKeyPair("RS256");
      const noExpiry = await new SignJWT({
        sub: "alice",
        iss: issuer,
        aud: audience,
      })
        .setProtectedHeader({ alg: "RS256", kid: "test-key" })
        .sign(privateKey);
      for (const credential of [
        "unverified",
        await sign("alice", { audience: "another-api" }),
        await sign("alice", { issuer: "https://other.example" }),
        await sign("alice", { expires: 1 }),
        await sign(" alice "),
        await sign("alice", {}, otherKey),
        noExpiry,
      ]) {
        assert.equal((await request("GET", prefix, credential)).status, 401);
      }
    },
  );

  let aliceId;
  let bobId;
  let filteredPeerId;
  await t.test(
    "creates unprovisioned devices and migrates the legacy token index",
    async () => {
      const indexes = await legacy.indexes();
      assert.ok(
        indexes.some(
          ({ name, unique, partialFilterExpression }) =>
            name === "ichi_device_token_hash_unique" &&
            unique &&
            partialFilterExpression,
        ),
      );
      assert.ok(!indexes.some(({ name }) => name === "tokenHash_1"));

      const first = await request("POST", prefix, alice, newDevice);
      assert.equal(first.status, 201);
      const record = first.data.data;
      assert.match(record.deviceId, deviceIdPattern);
      assert.equal(record.ownerId, "alice");
      assert.equal(record.status, "offline");
      assert.equal(
        first.headers.get("location"),
        `${prefix}/${record.deviceId}`,
      );
      assert.equal(first.headers.get("cache-control"), "no-store");
      aliceId = record.deviceId;
      assert.equal(
        (await legacy.findOne({ deviceId: aliceId })).tokenHash,
        undefined,
      );

      const second = await request("POST", prefix, bob, {
        ...newDevice,
        boardType: "esp32-s3",
      });
      assert.equal(second.status, 201);
      bobId = second.data.data.deviceId;
      assert.notEqual(aliceId, bobId);
      for (const boardType of ["esp32-devkit-v1", "esp32-c3", "homebit-v3"]) {
        const peer = await request("POST", prefix, alice, {
          ...newDevice,
          name: boardType,
          boardType,
          ...(boardType === "homebit-v3" && {
            status: "online",
            projectId: "project-2",
          }),
        });
        assert.equal(peer.status, 201);
        assert.equal(peer.data.data.status, "offline");
        if (boardType === "homebit-v3")
          filteredPeerId = peer.data.data.deviceId;
      }
    },
  );

  await t.test(
    "paginates, filters and escapes search within the owner's devices",
    async () => {
      const page = await request("GET", `${prefix}?limit=1&offset=1`, alice);
      assert.equal(page.data.data.length, 1);
      assert.deepEqual(page.data.pagination, {
        limit: 1,
        offset: 1,
        hasMore: true,
      });
      const records = (await request("GET", prefix, alice)).data;
      assert.deepEqual(records.pagination, {
        limit: 20,
        offset: 0,
        hasMore: false,
      });
      const firstPage = (await request("GET", `${prefix}?limit=2`, alice)).data;
      const lastPage = (
        await request("GET", `${prefix}?limit=2&offset=2`, alice)
      ).data;
      assert.equal(firstPage.pagination.hasMore, true);
      assert.equal(lastPage.pagination.hasMore, false);
      assert.deepEqual([...firstPage.data, ...lastPage.data], records.data);
      assert.deepEqual(
        (await request("GET", `${prefix}?offset=4`, alice)).data.data,
        [],
      );
      const filtered = await request(
        "GET",
        `${prefix}?boardType=esp32&projectId=project-1&status=offline&search=%5BA%5D`,
        alice,
      );
      assert.deepEqual(
        filtered.data.data.map(({ deviceId }) => deviceId),
        [aliceId],
      );
      for (const filter of [
        "boardType=homebit-v3",
        "projectId=project-2",
        "boardType=homebit-v3&status=offline",
        `search=${filteredPeerId.toUpperCase()}`,
      ]) {
        const match = (await request("GET", `${prefix}?${filter}`, alice)).data;
        assert.deepEqual(
          match.data.map(({ deviceId }) => deviceId),
          [filteredPeerId],
        );
      }
      const bobList = await request("GET", prefix, bob);
      assert.deepEqual(
        bobList.data.data.map(({ deviceId }) => deviceId),
        [bobId],
      );
      assert.deepEqual(
        (await request("GET", `${prefix}?search=.*`, alice)).data.data,
        [],
      );
      assert.deepEqual(
        (await request("GET", `${prefix}?search=${bobId}`, alice)).data.data,
        [],
      );
      for (const query of [
        "limit=0",
        "limit=101",
        "limit=2&limit=3",
        "offset=-1",
        "offset=100001",
        "status=unknown",
        "boardType=unknown",
        "search=%20",
        "ownerId=bob",
      ]) {
        assert.equal(
          (await request("GET", `${prefix}?${query}`, alice)).status,
          400,
          query,
        );
      }
    },
  );

  await t.test(
    "rejects bad request bodies without mutating MongoDB",
    async () => {
      const before = await legacy.countDocuments();
      for (const [body, contentType, status, contentEncoding] of [
        ["{", "application/json", 400],
        [
          JSON.stringify(newDevice),
          "application/json; charset=iso-8859-1",
          415,
        ],
        [JSON.stringify(newDevice), "application/json", 415, "compress"],
        [
          JSON.stringify({ ...newDevice, name: "x".repeat(17 * 1024) }),
          "application/json",
          413,
        ],
      ]) {
        const response = await fetch(url + prefix, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${alice}`,
            "Content-Type": contentType,
            ...(contentEncoding && { "Content-Encoding": contentEncoding }),
          },
          body,
        });
        assert.equal(response.status, status, contentType);
        const result = await response.json();
        assert.equal(result.statusCode, status);
        assert.equal(result.requestId, response.headers.get("x-request-id"));
      }
      for (const body of [
        [],
        {},
        { ...newDevice, name: " " },
        { ...newDevice, name: 42 },
        { ...newDevice, projectId: [] },
        { ...newDevice, status: "unknown" },
        { ...newDevice, firmwareVersion: "x".repeat(65) },
      ]) {
        assert.equal((await request("POST", prefix, alice, body)).status, 400);
      }
      assert.equal(await legacy.countDocuments(), before);
    },
  );

  await t.test(
    "checks ownership, validates changes and never returns credentials",
    async () => {
      await models.Device.updateOne(
        { deviceId: aliceId },
        { tokenHash: `sha256:${"a".repeat(64)}` },
      );
      const path = `${prefix}/${aliceId}`;
      for (const method of ["GET", "PATCH", "DELETE"]) {
        const response = await request(
          method,
          path,
          bob,
          method === "PATCH" ? { name: "Other" } : undefined,
        );
        assert.equal(response.status, 404);
      }
      for (const field of ["ownerId", "tokenHash", "token", "deviceId"]) {
        assert.equal(
          (
            await request("POST", prefix, alice, {
              ...newDevice,
              [field]: "forbidden",
            })
          ).status,
          400,
        );
        assert.equal(
          (await request("PATCH", path, alice, { [field]: "forbidden" }))
            .status,
          400,
        );
      }
      assert.equal(
        (
          await request("POST", prefix, alice, {
            ...newDevice,
            boardType: "not-supported",
          })
        ).status,
        400,
      );
      assert.equal(
        (await request("PATCH", path, alice, { lastSeen: "yesterday" })).status,
        400,
      );
      assert.equal((await request("PATCH", path, alice, {})).status, 400);
      const changed = await request("PATCH", path, alice, {
        name: "Updated ESP32",
        status: "online",
        firmwareVersion: "1.2.3",
        projectId: null,
        lastSeen: "2026-01-02T10:00:00Z",
      });
      assert.equal(changed.status, 200);
      assert.equal(changed.data.data.projectId, null);
      assert.equal(changed.data.data.lastSeen, null);
      assert.equal(changed.data.data.name, "Updated ESP32");
      const read = (await request("GET", path, alice)).data.data;
      assert.equal(read.status, "offline");
      assert.equal(read.firmwareVersion, "1.2.3");
      for (const data of [
        changed.data.data,
        read,
        ...(await request("GET", prefix, alice)).data.data,
      ]) {
        assert.equal(data.tokenHash, undefined);
        assert.equal(data.mqttRevocationPending, undefined);
      }
      const reader = await mongoose
        .createConnection(mongo.getUri(databaseName))
        .asPromise();
      try {
        const stored = await reader.db
          .collection("ichi_devices")
          .findOne({ deviceId: aliceId });
        assert.equal(stored.ownerId, "alice");
        assert.equal(stored.name, "Updated ESP32");
        assert.equal(stored.tokenHash, `sha256:${"a".repeat(64)}`);
        assert.equal(stored.lastSeen, null);
        await assert.rejects(
          reader.db.collection("ichi_devices").insertOne({ deviceId: aliceId }),
          { code: 11000 },
        );
      } finally {
        await reader.close();
      }
    },
  );

  await t.test(
    "disables a deleted device, retries cleanup and records MQTT revocation",
    async (t) => {
      const { Datastream, DeviceState, Command, Telemetry } = models;
      const timestamp = new Date();
      const virtualPin = "V1";
      const meta = { deviceId: aliceId, virtualPin };
      for (const pin of [meta, { deviceId: bobId, virtualPin }]) {
        await Datastream.create({
          ...pin,
          name: "Sense",
          direction: "read",
          dataType: "number",
        });
        await DeviceState.create({ ...pin, timestamp, value: 12 });
        await Command.create({
          ...pin,
          commandId: `command-${pin.deviceId}`,
          value: 12,
          expiresAt: timestamp,
        });
        await Telemetry.create({ meta: pin, timestamp, value: 12 });
      }

      t.mock.method(
        Telemetry,
        "deleteMany",
        () => ({
          exec: async () => {
            throw new Error("Transient cleanup failure");
          },
        }),
        { times: 1 },
      );
      const path = `${prefix}/${aliceId}`;
      assert.equal((await request("DELETE", path, alice)).status, 503);
      assert.equal((await request("GET", path, alice)).status, 404);
      assert.deepEqual(
        (await request("GET", `${prefix}?search=${aliceId}`, alice)).data.data,
        [],
      );
      assert.equal(
        (await request("PATCH", path, alice, { name: "Revive" })).status,
        404,
      );
      const pending = await legacy.findOne({ deviceId: aliceId });
      assert.equal(pending.mqttRevocationPending, true);
      assert.equal(pending.tokenHash, undefined);
      assert.equal(pending.status, "offline");
      assert.ok(!pending.cleanupCompletedAt);

      assert.equal((await request("DELETE", path, bob)).status, 404);
      assert.equal((await request("DELETE", path, alice)).status, 204);
      assert.equal((await request("DELETE", path, alice)).status, 204);
      for (const model of [Datastream, DeviceState, Command]) {
        assert.equal(await model.countDocuments({ deviceId: aliceId }), 0);
        assert.equal(await model.countDocuments({ deviceId: bobId }), 1);
      }
      assert.equal(
        await Telemetry.countDocuments({ "meta.deviceId": aliceId }),
        0,
      );
      assert.equal(
        await Telemetry.countDocuments({ "meta.deviceId": bobId }),
        1,
      );
      assert.ok(
        (await legacy.findOne({ deviceId: aliceId }))
          .cleanupCompletedAt instanceof Date,
      );
    },
  );
});

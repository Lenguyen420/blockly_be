import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { MongoMemoryServer } from "mongodb-memory-server-core";
import mongoose from "mongoose";
import { loadEnvironment } from "../src/config/environment.js";
import { initializeModels } from "../src/models/index.js";

const day = 86400;
const retention = { telemetrySeconds: 30 * day, commandSeconds: 7 * day };
const deviceId = "ichi-esp32-example";
const virtualPin = "V1";
const meta = { deviceId, virtualPin };
const reading = { ...meta, value: 18.5, timestamp: new Date() };
const datastream = {
  ...meta,
  name: "Temperature",
  dataType: "number",
  direction: "read",
  unit: "°C",
  min: 0,
  max: 50,
  defaultValue: 20,
};
const command = {
  ...meta,
  commandId: "command-1",
  value: false,
  expiresAt: new Date(Date.now() + 10000),
};

test("validates retention settings and converts days to seconds", (t) => {
  const originalEnv = process.env;
  t.after(() => {
    process.env = originalEnv;
  });
  process.env = {
    ...originalEnv,
    MONGODB_URI: "mongodb://127.0.0.1:27017/blockly",
    ICHI_TELEMETRY_RETENTION_DAYS: "14",
    ICHI_COMMAND_RETENTION_DAYS: "3",
  };
  assert.deepEqual(loadEnvironment().retention, {
    telemetrySeconds: 14 * day,
    commandSeconds: 3 * day,
  });
  for (const value of ["0", "1.5", "24856", "invalid", ""]) {
    process.env.ICHI_TELEMETRY_RETENTION_DAYS = value;
    assert.throws(() => loadEnvironment(), /ICHI_TELEMETRY_RETENTION_DAYS/);
  }
});

test("reads deployment secrets from files and rejects malformed files", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ichi-config-test-"));
  const originalEnv = process.env;
  t.after(async () => {
    process.env = originalEnv;
    await rm(dir, { recursive: true, force: true });
  });
  const uri = "mongodb://127.0.0.1:27017/ichi_config_test";
  const password = randomBytes(32).toString("base64url");
  const admin = randomBytes(32).toString("base64url");
  const [mongoFile, mqttFile, adminFile] = ["mongo", "mqtt", "admin"].map(
    (name) => join(dir, name),
  );
  await Promise.all([
    writeFile(mongoFile, uri + "\n", { mode: 0o600 }),
    writeFile(mqttFile, password + "\r\n", { mode: 0o600 }),
    writeFile(adminFile, admin, { mode: 0o600 }),
  ]);
  process.env = {
    ...originalEnv,
    MONGODB_URI: "",
    MONGODB_URI_FILE: mongoFile,
    MONGODB_DNS_SERVERS: "",
    ICHI_MQTT_URL: "mqtts://mqtt.example.org:8883",
    ICHI_MQTT_USERNAME: "ichi-iot",
    ICHI_MQTT_ADMIN_USERNAME: "admin",
    ICHI_MQTT_PASSWORD: "",
    ICHI_MQTT_ADMIN_PASSWORD: "",
    ICHI_MQTT_PASSWORD_FILE: mqttFile,
    ICHI_MQTT_ADMIN_PASSWORD_FILE: adminFile,
  };
  const config = loadEnvironment();
  assert.equal(
    config.mongoUri === uri &&
      config.mqtt.password === password &&
      config.mqttAdmin.password === admin,
    true,
  );
  await writeFile(mqttFile, password + "\nextra");
  assert.throws(() => loadEnvironment(), /ICHI_MQTT_PASSWORD_FILE/);
});

test("Ichi models on MongoDB", async (t) => {
  const mongo = await MongoMemoryServer.create({
    binary: { version: "7.0.24" },
    instance: { args: ["--setParameter", "ttlMonitorSleepSecs=1"] },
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
    .createConnection(mongo.getUri("blockly"))
    .asPromise();
  const { models, telemetryStorage } = await initializeModels(
    connection,
    retention,
  );
  const { Device, Datastream, DeviceState, Telemetry, Command } = models;
  const collectionInfo = (name) =>
    connection.db.listCollections({ name }).next();

  await t.test(
    "creates only Ichi collections and uses time-series telemetry",
    async () => {
      assert.equal(telemetryStorage, "timeseries");
      const names = (
        await connection.db.listCollections({}, { nameOnly: true }).toArray()
      )
        .map(({ name }) => name)
        .filter((name) => !name.startsWith("system."))
        .sort();
      assert.deepEqual(names, [
        "ichi_commands",
        "ichi_datastreams",
        "ichi_device_states",
        "ichi_devices",
        "ichi_telemetry",
        "ichi_telemetry_receipts",
      ]);
      const { type, options } = await collectionInfo("ichi_telemetry");
      assert.equal(type, "timeseries");
      assert.equal(options.timeseries.timeField, "timestamp");
      assert.equal(options.timeseries.metaField, "meta");
      assert.equal(options.expireAfterSeconds, retention.telemetrySeconds);
      const indexes = await Telemetry.collection.indexes();
      assert.ok(
        indexes.some(
          ({ key }) =>
            key["meta.deviceId"] === 1 &&
            key["meta.virtualPin"] === 1 &&
            key.timestamp === -1,
        ),
      );
    },
  );

  await t.test(
    "rejects plaintext tokens and hides the stored digest",
    async () => {
      const token = randomBytes(32).toString("base64url");
      const tokenHash = `sha256:${createHash("sha256").update(token).digest("hex")}`;
      const fields = {
        deviceId,
        name: "ESP32",
        boardType: "esp32-s3",
        ownerId: "owner-1",
      };

      await assert.rejects(
        Device.create({ ...fields, tokenHash: token }),
        /hash format/,
      );
      await assert.rejects(
        Device.create({ ...fields, token, tokenHash }),
        /strict mode/,
      );
      const device = await Device.create({ ...fields, tokenHash });
      assert.equal(device.status, "offline");
      assert.equal(device.lastSeen, null);
      assert.equal(device.toJSON().tokenHash, undefined);
      assert.equal(device.toObject().tokenHash, undefined);
      assert.equal(
        (await Device.findOne({ deviceId }).lean()).tokenHash,
        undefined,
      );
      const stored = await Device.collection.findOne({ deviceId });
      assert.equal(stored.tokenHash, tokenHash);
      assert.equal(stored.token, undefined);
      await assert.rejects(Device.create({ ...fields, tokenHash }), {
        code: 11000,
      });
    },
  );

  await t.test(
    "validates datastream pin, type, direction, range and default",
    async () => {
      const stream = await Datastream.create(datastream);
      assert.equal(stream.dataType, "float");
      assert.equal(stream.direction, "input");
      await assert.rejects(Datastream.create(datastream), { code: 11000 });
      for (const [changes, field] of [
        [{ virtualPin: "GPIO4" }, "virtualPin"],
        [{ direction: "unknown" }, "direction"],
        [{ min: 51 }, "max"],
        [{ max: Infinity }, "max"],
        [{ dataType: "boolean", defaultValue: true }, "min"],
        [{ defaultValue: false }, "defaultValue"],
        [{ defaultValue: 51 }, "defaultValue"],
      ]) {
        await assert.rejects(
          new Datastream({ ...datastream, ...changes }).validate(),
          (error) => error.errors?.[field] !== undefined,
        );
      }
    },
  );

  await t.test(
    "keeps a single latest state per pin and records multiple measurements",
    async () => {
      await DeviceState.create(reading);
      await assert.rejects(DeviceState.create(reading), { code: 11000 });
      await assert.rejects(
        DeviceState.create({ ...reading, value: {} }),
        /finite number/,
      );
      await assert.rejects(
        Telemetry.create({ meta, value: Infinity, timestamp: new Date() }),
        /finite number/,
      );
      await Telemetry.insertMany([
        {
          meta,
          value: 17.5,
          timestamp: new Date(reading.timestamp.getTime() - 1000),
        },
        { meta, value: reading.value, timestamp: reading.timestamp },
      ]);
      const history = await Telemetry.find({
        "meta.deviceId": deviceId,
        "meta.virtualPin": virtualPin,
      })
        .sort({ timestamp: -1 })
        .lean();
      assert.deepEqual(
        history.map(({ value }) => value),
        [18.5, 17.5],
      );
    },
  );

  await t.test(
    "validates commands and retains history beyond the execution deadline",
    async () => {
      const entry = await Command.create(command);
      assert.equal(entry.status, "pending");
      assert.ok(entry.createdAt instanceof Date);
      assert.ok(entry.updatedAt instanceof Date);
      await assert.rejects(Command.create(command), { code: 11000 });
      await assert.rejects(
        Command.create({ ...command, status: "done" }),
        /not a valid enum/,
      );
      await assert.rejects(
        Command.create({ ...command, expiresAt: undefined }),
        /required/,
      );
      const ttl = (await Command.collection.indexes()).find(
        ({ key }) => key.expiresAt === 1 && !key.status,
      );
      assert.equal(ttl.expireAfterSeconds, retention.commandSeconds);
    },
  );

  await t.test(
    "updates existing TTL settings and expires old content",
    async () => {
      const limits = { telemetrySeconds: day, commandSeconds: 2 * day };
      await initializeModels(connection, limits);
      assert.equal(
        (await collectionInfo("ichi_telemetry")).options.expireAfterSeconds,
        day,
      );
      const indexes = await Command.collection.indexes();
      assert.equal(
        indexes.find(({ name }) => name === "expiresAt_1").expireAfterSeconds,
        2 * day,
      );
      const stale = new Date(Date.now() - 4 * day * 1000);
      const staleMeta = { ...meta, virtualPin: "V2" };
      await Telemetry.create({ meta: staleMeta, timestamp: stale, value: 20 });
      await Command.create({
        ...command,
        commandId: "expired-in-storage",
        expiresAt: stale,
      });

      const filter = { "meta.virtualPin": "V2" };
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        if (
          !(await Telemetry.exists(filter)) &&
          !(await Command.exists({ commandId: "expired-in-storage" }))
        )
          break;
        await delay(100);
      }
      assert.equal(await Telemetry.exists(filter), null);
      assert.equal(
        await Command.exists({ commandId: "expired-in-storage" }),
        null,
      );
      assert.equal(
        await Telemetry.countDocuments({ "meta.virtualPin": "V1" }),
        2,
      );
      assert.ok(await Command.exists({ commandId: "command-1" }));
    },
  );

  await t.test(
    "preserves an existing regular telemetry collection and adds a TTL index",
    async () => {
      const regular = await mongoose
        .createConnection(mongo.getUri("blockly_regular"))
        .asPromise();
      try {
        const existing = await regular.db.createCollection("ichi_telemetry");
        await existing.insertOne({ meta, value: 17, timestamp: new Date() });
        const modelSet = await initializeModels(regular, retention);
        assert.equal(modelSet.telemetryStorage, "collection");
        assert.equal(await modelSet.models.Telemetry.countDocuments(), 1);
        const ttl = (await existing.indexes()).find(
          ({ name }) => name === "timestamp_1",
        );
        assert.equal(ttl.expireAfterSeconds, retention.telemetrySeconds);
      } finally {
        await regular.close();
      }
    },
  );

  await t.test(
    "falls back only when time-series creation is unsupported",
    async (t) => {
      const fallback = await mongoose
        .createConnection(mongo.getUri("blockly_fallback"))
        .asPromise();
      t.after(() => fallback.close());
      const createCollection = fallback.db.createCollection.bind(fallback.db);
      let denied = true;
      t.mock.method(fallback.db, "createCollection", (name, options) => {
        if (!options?.timeseries) return createCollection(name, options);
        if (denied) {
          throw Object.assign(
            new Error("not authorized to create collection"),
            { code: 13 },
          );
        }
        throw Object.assign(
          new Error("BSON field 'create.timeseries' is an unknown field."),
          { code: 40415 },
        );
      });

      await assert.rejects(initializeModels(fallback, retention), { code: 13 });
      assert.equal(
        await fallback.db.listCollections({ name: "ichi_telemetry" }).next(),
        null,
      );
      denied = false;
      assert.equal(
        (await initializeModels(fallback, retention)).telemetryStorage,
        "collection",
      );
      const indexes = await fallback.db.collection("ichi_telemetry").indexes();
      assert.equal(
        indexes.find(({ name }) => name === "timestamp_1").expireAfterSeconds,
        retention.telemetrySeconds,
      );
    },
  );
});

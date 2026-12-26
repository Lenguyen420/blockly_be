import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { prefix, startSystem, waitFor } from "./systemFixture.js";

const origin = "http://localhost:3000";
const board = { name: "[FE05] ESP32", boardType: "esp32" };

function guest(url) {
  let cookie = "";
  return async (method, path, status, body) => {
    const response = await fetch(url + prefix + path, {
      method,
      headers: { Origin: origin, "X-Ichi-Guest": "1", Cookie: cookie,
        ...(body && { "Content-Type": "application/json" }) },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(response.status, status, method + " " + path);
    const cookies = response.headers.getSetCookie();
    if (cookies.length) cookie = cookies.map((item) => item.split(";")[0]).join("; ");
    assert.equal(response.headers.get("cache-control"), "no-store");
    return status === 204 ? undefined : (await response.json()).data;
  };
}

test("Guest device CRUD, token metadata, quota and device removal", { timeout: 65000 }, async (t) => {
  const system = await startSystem(t, "e2e", {
    NODE_ENV: "production",
    ICHI_GUEST_SIGNING_KEY: randomBytes(32).toString("base64url"),
    ICHI_GUEST_DEVICE_QUOTA: "1",
  });
  const owner = guest(system.url);
  const foreign = guest(system.url);
  await owner("POST", "/guest/session", 201);
  await foreign("POST", "/guest/session", 201);
  const { deviceId } = await owner("POST", "/devices", 201, board);
  const { deviceId: otherId } = await foreign("POST", "/devices", 201, board);
  const path = "/devices/" + deviceId;
  const tokenPath = path + "/token";
  await owner("POST", "/devices", 409, board);
  assert.equal((await owner("GET", "/devices?search=%5BFE05%5D&status=offline", 200)).length, 1);
  assert.deepEqual(await owner("GET", "/devices?status=online", 200), []);
  assert.deepEqual(await foreign("GET", "/devices?search=" + deviceId, 200), []);
  await foreign("GET", tokenPath, 404);
  await foreign("PATCH", path, 404, { name: "Wrong owner" });
  await foreign("DELETE", path, 404);
  assert.equal((await owner("PATCH", path, 200, { name: "Edited", firmwareVersion: "x".repeat(64) })).name, "Edited");
  assert.equal((await owner("GET", path, 200)).firmwareVersion.length, 64);
  assert.deepEqual(await owner("GET", tokenPath, 200), { state: "unissued", brokerReady: true });
  const credential = await owner("POST", tokenPath, 201);
  assert.deepEqual(await owner("GET", tokenPath, 200), { state: "issued", brokerReady: true });
  const mqtt = await system.mqttClient(credential);
  await mqtt.heartbeat();
  await waitFor(async () => (await owner("GET", "/devices?status=online", 200)).length,
    "Guest status filter did not reflect MQTT presence");

  const dashboardId = randomUUID();
  await owner("POST", "/dashboards", 201, { id: dashboardId, name: "Saved dashboard", deviceId, widgets: [], layouts: {} });
  const affected = ["ichi_datastreams", "ichi_device_states", "ichi_commands", "ichi_telemetry_receipts", "ichi_telemetry"];
  const field = (collection) => collection === "ichi_telemetry" ? "meta.deviceId" : "deviceId";
  for (const name of affected) {
    const records = [deviceId, otherId].map((id) => name === "ichi_telemetry"
      ? { meta: { deviceId: id, virtualPin: "V0" }, timestamp: new Date(), value: 20 }
      : { deviceId: id, virtualPin: "V0", messageId: randomUUID(), commandId: randomUUID() });
    await system.db.collection(name).insertMany(records);
  }

  const disconnected = nextDisconnect(mqtt.client);
  // Simulate interruption after the soft delete, before MQTT and collection cleanup.
  await system.db.collection("ichi_devices").updateOne({ deviceId }, {
    $set: { deletedAt: new Date(), status: "offline", mqttRevocationPending: true }, $unset: { tokenHash: 1 },
  });
  assert.deepEqual(await owner("GET", "/devices/pending-deletions", 200), [{ deviceId, name: "Edited" }]);
  assert.deepEqual(await foreign("GET", "/devices/pending-deletions", 200), []);
  await owner("DELETE", path, 204);
  await disconnected;
  await owner("DELETE", path, 204);
  await owner("GET", tokenPath, 404);
  assert.deepEqual(await owner("GET", "/devices/pending-deletions", 200), []);
  assert.deepEqual(await owner("GET", "/devices", 200), []);
  for (const name of affected) {
    assert.equal(await system.db.collection(name).countDocuments({ [field(name)]: deviceId }), 0, name);
    assert.equal(await system.db.collection(name).countDocuments({ [field(name)]: otherId }), 1, name);
  }
  assert.equal((await owner("GET", "/dashboards/" + dashboardId, 200)).deviceId, deviceId);
  await owner("POST", "/devices", 201, board);
});

function nextDisconnect(client) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Deleted Guest device stayed connected to MQTT")), 6000);
    client.once("close", () => { clearTimeout(timer); resolve(); });
  });
}

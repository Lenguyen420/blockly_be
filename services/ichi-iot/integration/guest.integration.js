import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import test from "node:test";
import { io } from "socket.io-client";
import { deviceTopic } from "../src/mqtt/deviceTopics.js";
import { nextEvent, prefix, startSystem, waitFor } from "./systemFixture.js";

const origin = "http://localhost:3000";
const board = { name: "Guest ESP32", boardType: "esp32-s3" };

function browser(url) {
  const cookies = new Map();
  return {
    cookies,
    header: () => Array.from(cookies.values()).join("; "),
    async request(path, status, { method = "GET", body, ...headers } = {}) {
      const response = await fetch(url + prefix + path, {
        method,
        headers: { Origin: origin, "X-Ichi-Guest": "1", Cookie: this.header(),
          ...(body && { "Content-Type": "application/json" }), ...headers },
        body: body && JSON.stringify(body),
      });
      assert.equal(response.status, status, `${method} ${path}`);
      assert.match(response.headers.get("cache-control") ?? "", /no-store/);
      for (const cookie of response.headers.getSetCookie()) {
        assert.match(cookie, /^__Host-ichi_guest_/);
        assert.match(cookie, /Path=\//);
        assert.match(cookie, /HttpOnly/);
        assert.match(cookie, /Secure/);
        assert.match(cookie, /SameSite=Strict/);
        assert.doesNotMatch(cookie, /Domain=/i);
        const [pair] = cookie.split(";");
        cookies.set(pair.split("=")[0], pair);
      }
      return response.status === 204 ? undefined : (await response.json()).data;
    },
    async socket(t) {
      const client = io(url + "/iot", {
        path: prefix + "/socket.io", transports: ["websocket"], forceNew: true,
        autoConnect: false, reconnection: false,
        extraHeaders: { Origin: origin, Cookie: this.header() },
      });
      t.after(() => client.disconnect());
      const open = once(client, "connect", { signal: AbortSignal.timeout(6000) });
      client.connect();
      await open;
      return client;
    },
  };
}

test("Guest ownership, MQTT ACK, recovery, expiry and revocation", { timeout: 80000 }, async (t) => {
  const system = await startSystem(t, "e2e", {
    NODE_ENV: "production",
    ICHI_GUEST_SIGNING_KEY: randomBytes(48).toString("base64url"),
    ICHI_GUEST_DEVICE_QUOTA: "1",
    ICHI_GUEST_DASHBOARD_QUOTA: "1",
    ICHI_GUEST_REQUESTS_PER_MINUTE: "120",
    ICHI_GUEST_SESSIONS_PER_IP_HOUR: "2",
  });
  const a = browser(system.url);
  const b = browser(system.url);
  const c = browser(system.url);
  const start = { method: "POST" };
  await c.request("/guest/session", 403, { ...start, Origin: "https://foreign.example" });
  await c.request("/guest/session", 403, { ...start, "X-Ichi-Guest": "" });
  const sessionA = await a.request("/guest/session", 201, start);
  const sessionB = await b.request("/guest/session", 201, start);
  await c.request("/guest/session", 429, start);
  assert.notEqual(sessionA.guestId, sessionB.guestId);
  assert.deepEqual(Object.keys(sessionA).sort(), ["accessExpiresAt", "guestId"]);
  await c.request("/devices", 401, { "X-Guest-Id": sessionA.guestId });
  const impostor = await fetch(system.url + prefix + "/devices", {
    headers: { Authorization: `Bearer ${sessionA.guestId.replace(":", "-")}` },
  });
  assert.equal(impostor.status, 401);

  const concurrent = await Promise.allSettled([
    a.request("/devices", 201, { ...start, body: board }),
    a.request("/devices", 201, { ...start, body: board }),
  ]);
  assert.equal(concurrent.filter((result) => result.status === "fulfilled").length, 1);
  const conflict = concurrent.find((result) => result.status === "rejected");
  assert.equal(conflict.reason.actual, 409);
  const [{ deviceId, ownerId }] = await a.request("/devices", 200);
  assert.equal(ownerId, sessionA.guestId);
  assert.deepEqual(await b.request("/devices", 200), []);
  await b.request("/devices", 409, { ...start, body: board, "X-Ichi-Guest-Owner": sessionA.guestId });
  const path = "/devices/" + deviceId;
  await a.request(path, 403, { method: "DELETE", Origin: "https://foreign.example" });
  await a.request("/devices", 409, { ...start, body: board });
  for (const suffix of ["", "/status", "/datastreams", "/state", "/telemetry", "/commands"])
    await b.request(path + suffix, 404);
  await b.request(path, 404, { method: "PATCH", body: { name: "Foreign" } });
  await b.request(path, 404, { method: "DELETE" });
  await b.request(path + "/token", 404, start);
  await b.request(path + "/token/rotate", 404, start);
  await b.request(path + "/token", 404, { method: "DELETE" });
  await b.request(path + "/commands", 404, { ...start, body: { virtualPin: "V0", value: true } });

  await a.request(path + "/datastreams", 201, { ...start, body: {
    virtualPin: "V0", name: "Relay", dataType: "boolean", direction: "bidirectional",
  } });
  await b.request(path + "/datastreams/V0", 404, { method: "PATCH", body: { name: "Foreign" } });
  const dashboard = { id: randomUUID(), name: "Guest dashboard", deviceId, widgets: [], layouts: {} };
  await a.request("/dashboards", 201, { ...start, body: dashboard });
  await a.request("/dashboards", 409, { ...start, body: { ...dashboard, id: randomUUID() } });
  await b.request("/dashboards", 404, { ...start, body: dashboard });
  assert.deepEqual(await b.request("/dashboards", 200), []);
  await b.request("/dashboards/" + dashboard.id, 404);
  await b.request("/dashboards/" + dashboard.id, 404, { method: "PUT", body: dashboard });
  await b.request("/dashboards/" + dashboard.id, 404, { method: "DELETE" });
  await a.request("/dashboards/" + dashboard.id, 200, { method: "PUT", body: { ...dashboard, name: "Renamed" } });

  const credential = await a.request(path + "/token", 201, start);
  const mqtt = await system.mqttClient(credential);
  await mqtt.heartbeat();
  const commandTopic = deviceTopic(deviceId, "command");
  await mqtt.client.subscribeAsync(commandTopic, { qos: 1 });
  const outside = await b.socket(t);
  assert.equal((await outside.timeout(5000).emitWithAck("device:subscribe", { deviceId })).status, 404);
  const inside = await a.socket(t);
  await system.subscribe(inside, deviceId);
  const received = once(mqtt.client, "message", { signal: AbortSignal.timeout(6000) });
  const waiting = await a.request(path + "/commands", 202, { ...start, body: { virtualPin: "V0", value: true } });
  const [topic, packet] = await received;
  assert.equal(topic, commandTopic);
  assert.equal(JSON.parse(packet).commandId, waiting.commandId);
  const ack = nextEvent(inside, "device:ack", ({ data }) => data.commandId === waiting.commandId);
  await mqtt.send("ack", { commandId: waiting.commandId, virtualPin: "V0", status: "acknowledged", value: true });
  await ack;
  assert.equal((await a.request(path + "/commands/" + waiting.commandId, 200)).status, "acknowledged");
  assert.equal((await a.request(path + "/state/V0", 200)).value, true);
  await mqtt.send("telemetry", {
    messageId: randomUUID(), values: [{ virtualPin: "V0", value: false }],
  });
  await waitFor(async () => (await a.request(path + "/telemetry", 200)).length, "Guest telemetry did not arrive");

  const refreshName = "__Host-ichi_guest_refresh";
  const accessName = "__Host-ichi_guest_access";
  const oldRefresh = a.cookies.get(refreshName);
  const guests = system.db.collection("ichi_guests");
  const soon = new Date(Date.now() + 60_000);
  await guests.updateOne({ _id: sessionA.guestId }, { $set: { "session.expiresAt": soon } });
  a.cookies.delete(accessName);
  assert.equal((await a.request("/guest/session/refresh", 200, start)).guestId, sessionA.guestId);
  assert.ok((await guests.findOne({ _id: sessionA.guestId })).session.expiresAt > soon);
  assert.notEqual(a.cookies.get(refreshName), oldRefresh);
  await c.request("/guest/session/refresh", 401, { ...start, Cookie: oldRefresh });
  const { code } = await a.request("/guest/recovery-code", 201, start);
  const disconnected = once(inside, "disconnect", { signal: AbortSignal.timeout(7000) });
  assert.equal((await c.request("/guest/recover", 200, { ...start, body: { code } })).guestId, sessionA.guestId);
  await disconnected;
  await a.request(path, 401);
  await a.request("/guest/session/refresh", 401, start);
  await b.request("/guest/recover", 401, { ...start, body: { code } });
  assert.equal((await c.request(path, 200)).deviceId, deviceId);
  assert.equal((await c.request("/dashboards/" + dashboard.id, 200)).name, "Renamed");
  await c.request(path, 204, { method: "DELETE" });
  const replacement = await c.request("/devices", 201, { ...start, body: board });
  await c.request("/dashboards/" + dashboard.id, 200, { method: "PUT", body: { ...dashboard, deviceId: replacement.deviceId } });
  const oldCookies = c.header();
  await c.request("/guest/session", 204, { method: "DELETE" });
  await c.request("/devices/" + replacement.deviceId, 401, { Cookie: oldCookies });
  await system.db.collection("ichi_guests").updateOne({ _id: sessionB.guestId }, {
    $set: { "session.expiresAt": new Date(0) },
  });
  await b.request("/devices", 401);
  await b.request("/guest/session/refresh", 401, start);
  await b.request("/guest/session", 401, { ...start, "X-Ichi-Guest-Owner": sessionB.guestId });
  await b.request("/guest/session", 429, start);
  for (const secret of [credential.token, code, oldRefresh.split("=")[1]])
    assert.equal(system.logContains(secret), false);
});

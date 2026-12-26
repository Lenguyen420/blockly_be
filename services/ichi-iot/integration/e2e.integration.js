import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { connectAsync } from "mqtt";
import { deviceTopic } from "../src/mqtt/deviceTopics.js";
import { nextEvent, startSystem, waitFor } from "./systemFixture.js";

const script = fileURLToPath(
  new URL("../scripts/simulate-esp32.js", import.meta.url),
);
const telemetryStream = {
  virtualPin: "V0",
  name: "Temperature",
  dataType: "float",
  direction: "input",
  unit: "°C",
  min: -20,
  max: 80,
};
const commandStream = {
  virtualPin: "V1",
  name: "Relay",
  dataType: "boolean",
  direction: "output",
};

function startSimulator(
  t,
  system,
  credentials,
  { listenMs = 20000, messages = 1, disconnect = "graceful" } = {},
) {
  const processOptions = {
    env: {
      ...process.env,
      ICHI_MQTT_URL: system.broker.url,
      ICHI_SIMULATOR_DEVICE_ID: credentials.deviceId,
      ICHI_SIMULATOR_TOKEN: credentials.token,
      ICHI_SIMULATOR_MESSAGES: String(messages),
      ICHI_SIMULATOR_PIN: "V0",
      ICHI_SIMULATOR_LISTEN_MS: String(listenMs),
      ICHI_SIMULATOR_PRESENCE: "1",
      ICHI_SIMULATOR_DISCONNECT: disconnect,
      ICHI_SIMULATOR_FAIL_COMMANDS: "0",
      ICHI_HEARTBEAT_INTERVAL_SECONDS: "1",
      ICHI_HEARTBEAT_TIMEOUT_SECONDS: "5",
    },
    windowsHide: true,
  };
  const child = spawn(process.execPath, [script], processOptions);
  const closed = once(child, "close");
  let output = "";
  for (const stream of [child.stdout, child.stderr])
    stream.on("data", (chunk) => {
      output = (output + chunk).slice(-16384);
    });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  });
  return { closed, output: () => output };
}

async function rejectToken(url, credentials) {
  await assert.rejects(
    connectAsync(
      url,
      {
        clientId: credentials.deviceId,
        username: credentials.deviceId,
        password: credentials.token,
        protocolVersion: 5,
        reconnectPeriod: 0,
        connectTimeout: 2500,
        log: () => {},
      },
      false,
    ),
    /not authorized|bad user name or password/i,
  );
}

test(
  "Ichi E2E with the production entry point, Docker MQTT and ESP32 simulator",
  { timeout: 95000 },
  async (t) => {
    const system = await startSystem(t, "e2e", {
      ICHI_HEARTBEAT_INTERVAL_SECONDS: "1",
      ICHI_HEARTBEAT_TIMEOUT_SECONDS: "5",
      ICHI_COMMAND_RETRY_MS: "600",
    });
    const { expect, request, db, broker } = system;
    const { data: device } = await expect("/devices", 201, {
      method: "POST",
      body: { name: "Ichi E2E ESP32", boardType: "esp32" },
    });
    const path = `/devices/${device.deviceId}`;
    const { data: credential } = await expect(path + "/token", 201, {
      method: "POST",
    });
    assert.equal(credential.username, device.deviceId);
    assert.ok(credential.token.length >= 32);
    for (const body of [telemetryStream, commandStream])
      await expect(path + "/datastreams", 201, { method: "POST", body });

    const { data: otherDevice } = await expect("/devices", 201, {
      method: "POST",
      token: system.foreign,
      body: { name: "Other ESP32", boardType: "esp32" },
    });
    const otherPath = `/devices/${otherDevice.deviceId}`;
    const { data: otherCredentials } = await expect(otherPath + "/token", 201, {
      method: "POST",
      token: system.foreign,
    });
    const foreignBoard = await system.mqttClient(otherCredentials);
    await assert.rejects(
      foreignBoard.client.publishAsync(
        deviceTopic(device.deviceId, "status"),
        "{}",
        { qos: 1 },
      ),
      /not authorized/i,
    );
    for (const endpoint of ["", "/state", "/telemetry", "/commands", "/status"])
      await expect(path + endpoint, 404, { token: system.foreign });
    const outsider = await system.socket(system.foreign);
    const rejected = await outsider
      .timeout(5000)
      .emitWithAck("device:subscribe", { deviceId: device.deviceId });
    assert.equal(rejected.status, 404);

    let dashboard = await system.socket();
    assert.equal(
      (await system.subscribe(dashboard, device.deviceId)).data.status.status,
      "offline",
    );
    const online = nextEvent(
      dashboard,
      "device:status",
      ({ data }) => data.status === "online",
    );
    const telemetry = nextEvent(dashboard, "device:telemetry");
    const stateEvent = nextEvent(dashboard, "device:state");
    const firstSimulator = startSimulator(t, system, credential);
    const [seenOnline, sample, state] = await Promise.all([
      online,
      telemetry,
      stateEvent,
    ]);
    assert.equal(sample.deviceId, device.deviceId);
    const measurement = sample.data.values[0].value;
    assert.equal(state.data.states[0].value, measurement);
    assert.equal(
      (await expect(path + "/state/V0", 200)).data.value,
      measurement,
    );
    assert.equal(
      (await expect(path + "/telemetry?virtualPin=V0&limit=1", 200)).data[0]
        .value,
      measurement,
    );
    await waitFor(async () => {
      const { json } = await request(path + "/status");
      return (
        Date.parse(json.data.lastSeen) >
        Date.parse(seenOnline.data.lastSeen) + 500
      );
    }, "Simulator did not send a heartbeat");

    const ack = nextEvent(dashboard, "device:ack");
    const relay = nextEvent(dashboard, "device:state", ({ data }) =>
      data.states.some(({ virtualPin }) => virtualPin === "V1"),
    );
    const { data: command } = await expect(path + "/commands", 202, {
      method: "POST",
      body: { virtualPin: "V1", value: true },
    });
    assert.equal(command.status, "pending");
    const [receipt, liveRelay] = await Promise.all([ack, relay]);
    assert.equal(receipt.data.commandId, command.commandId);
    assert.equal(receipt.data.status, "acknowledged");
    assert.equal(liveRelay.data.states[0].value, true);
    assert.equal(
      (await expect(path + "/commands/" + command.commandId, 200)).data
        .actualValue,
      true,
    );
    assert.equal((await expect(path + "/state/V1", 200)).data.value, true);

    const revokedSession = nextEvent(
      dashboard,
      "device:status",
      ({ data }) => data.status === "offline",
    );
    const { data: rotated } = await expect(path + "/token/rotate", 200, {
      method: "POST",
    });
    assert.notEqual(rotated.token, credential.token);
    await revokedSession;
    await rejectToken(broker.url, credential);
    await firstSimulator.closed;
    assert.match(
      firstSimulator.output(),
      /executed command .* with status acknowledged/,
    );
    assert.equal(firstSimulator.output().includes(credential.token), false);

    const reconnect = nextEvent(
      dashboard,
      "device:status",
      ({ data }) => data.status === "online",
    );
    const lwt = nextEvent(
      dashboard,
      "device:status",
      ({ data }) => data.status === "offline",
    );
    const restarted = startSimulator(t, system, rotated, {
      listenMs: 2200,
      disconnect: "unexpected",
    });
    await reconnect;
    assert.equal((await lwt).data.reason, "offline");
    assert.deepEqual(await restarted.closed, [0, null]);
    const { data: afterLwt } = await expect(path + "/status", 200);
    assert.equal(afterLwt.status, "offline");

    // The dashboard and the broker can both reconnect without losing saved state.
    dashboard.disconnect();
    await broker.stop();
    await waitFor(
      async () => (await request("/health")).status === 503,
      "Ichi health did not detect broker outage",
    );
    await broker.start();
    await waitFor(
      async () => (await request("/health")).status === 200,
      "Ichi did not reconnect to Mosquitto",
    );
    dashboard = await system.socket();
    const snapshot = await system.subscribe(dashboard, device.deviceId);
    assert.equal(
      snapshot.data.states.find(({ virtualPin }) => virtualPin === "V1").value,
      true,
    );
    assert.equal(snapshot.data.commands[0].status, "acknowledged");

    const rotatedBoard = await system.mqttClient(rotated);
    const restored = nextEvent(
      dashboard,
      "device:status",
      ({ data }) => data.status === "online",
    );
    await rotatedBoard.heartbeat();
    await restored;
    const revokeDisconnect = once(rotatedBoard.client, "close", {
      signal: AbortSignal.timeout(5000),
    });
    await expect(path + "/token", 204, { method: "DELETE" });
    await revokeDisconnect;
    await rejectToken(broker.url, rotated);
    const current = await expect(path, 200);
    assert.doesNotMatch(
      JSON.stringify(current),
      /tokenHash|mqttRevocationPending|credentialVersion|password/,
    );

    const { data: finalToken } = await expect(path + "/token", 201, {
      method: "POST",
    });
    const finalBoard = await system.mqttClient(finalToken);
    const deleted = nextEvent(dashboard, "device:deleted");
    const deleteDisconnect = once(finalBoard.client, "close", {
      signal: AbortSignal.timeout(5000),
    });
    await expect(path, 204, { method: "DELETE" });
    await Promise.all([deleted, deleteDisconnect]);
    await rejectToken(broker.url, finalToken);
    await expect(path, 404);
    for (const [collection, selector] of [
      ["ichi_telemetry", { "meta.deviceId": device.deviceId }],
      ...[
        "ichi_device_states",
        "ichi_commands",
        "ichi_datastreams",
        "ichi_telemetry_receipts",
      ].map((name) => [name, { deviceId: device.deviceId }]),
    ])
      assert.equal(await db.collection(collection).countDocuments(selector), 0);

    assert.equal(await system.stop(), 0);
    assert.equal(system.logContains("Shutdown complete"), true);
    assert.equal(system.credentialsHidden(), true);
    for (const { token } of [credential, rotated, finalToken, otherCredentials])
      assert.equal(system.logContains(token), false);
  },
);

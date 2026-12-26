import { createHash, randomInt, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import debug from "debug";
import { connectAsync } from "mqtt";
import { deviceTopic, ichiDeviceIdPattern } from "../src/mqtt/deviceTopics.js";
import { virtualPinPattern } from "../src/services/virtualPinService.js";
import { loadPresenceConfig } from "../src/config/presence.js";
import { presenceCredentialVersion } from "../src/mqtt/presenceProtocol.js";

function createSimulatedPresence(deviceId, token) {
  const topic = deviceTopic(deviceId, "status");
  const session = {
    sessionId: randomUUID(),
    startedAt: new Date().toISOString(),
    credentialVersion: presenceCredentialVersion(
      `sha256:${createHash("sha256").update(token).digest("hex")}`,
    ),
  };
  const offline = JSON.stringify({ ...session, status: "offline" });
  let sequence = 0;
  return {
    will: { topic, payload: offline, qos: 1, retain: false },
    async publish(client, status) {
      const payload =
        status === "offline"
          ? offline
          : JSON.stringify({
              ...session,
              status,
              sequence: sequence++,
              sentAt: new Date().toISOString(),
            });
      let deadline;
      try {
        await Promise.race([
          client.publishAsync(topic, payload, { qos: 1, retain: false }),
          new Promise((_, reject) => {
            deadline = setTimeout(
              () => reject(new Error("Ichi status PUBACK timed out.")),
              3000,
            );
          }),
        ]);
      } finally {
        clearTimeout(deadline);
      }
    },
  };
}

async function listenForCommands(client, deviceId, fail) {
  const topic = deviceTopic(deviceId, "command");
  const replies = new Map();
  client.handleMessage = (packet, done) => {
    let command;
    try {
      command = JSON.parse(packet.payload.toString("utf8"));
    } catch {
      done();
      return;
    }
    if (
      packet.topic !== topic ||
      packet.retain ||
      packet.qos !== 1 ||
      typeof command?.commandId !== "string" ||
      !virtualPinPattern.test(command.virtualPin) ||
      !(Date.parse(command.expiresAt) > Date.now())
    ) {
      done();
      return;
    }
    const { commandId, virtualPin, value } = command;
    for (const [id, reply] of replies) {
      if (reply.expiresAt <= Date.now()) replies.delete(id);
    }
    let reply = replies.get(commandId);
    if (!reply) {
      if (replies.size >= 2048) {
        done();
        return;
      }
      const result = fail
        ? { status: "failed", error: "Simulated actuator failure." }
        : { status: "acknowledged", value };
      reply = {
        expiresAt: Date.parse(command.expiresAt),
        payload: { commandId, virtualPin, ...result },
      };
      replies.set(commandId, reply);
      console.log(
        `Ichi ESP32 executed command ${commandId} on ${virtualPin} with status ${result.status}.`,
      );
    }
    // Cache the result and resend the same ACK on retry. Finish the MQTT
    // receive callback immediately so its packet loop can process our PUBACK.
    client.publish(
      deviceTopic(deviceId, "ack"),
      JSON.stringify(reply.payload),
      { qos: 1, retain: false },
      (error) => {
        if (error) console.error("Ichi ESP32 could not publish command ACK.");
      },
    );
    done();
  };
  const [grant] = await client.subscribeAsync(topic, {
    qos: 1,
    rh: 2,
    rap: true,
  });
  if (grant?.qos !== 1) throw new Error("Ichi command subscription denied.");
}

async function simulate() {
  const {
    ICHI_SIMULATOR_DEVICE_ID: deviceId,
    ICHI_SIMULATOR_TOKEN: token,
    ICHI_SIMULATOR_PIN: pin = "V0",
    ICHI_SIMULATOR_MESSAGES: messages = "1",
    ICHI_SIMULATOR_LISTEN_MS: listen = "0",
    ICHI_SIMULATOR_FAIL_COMMANDS: fail = "0",
    ICHI_SIMULATOR_PRESENCE: enablePresence = "0",
    ICHI_SIMULATOR_DISCONNECT: disconnect = "graceful",
    ICHI_MQTT_URL: url = "mqtt://127.0.0.1:1883",
  } = process.env;
  const count = Number(messages);
  const listenMs = Number(listen);
  if (
    !ichiDeviceIdPattern.test(deviceId) ||
    !token ||
    !virtualPinPattern.test(pin) ||
    !Number.isSafeInteger(count) ||
    count < 0 ||
    !Number.isSafeInteger(listenMs) ||
    listenMs < 0 ||
    listenMs > 3600000 ||
    (count === 0 && listenMs === 0) ||
    !["0", "1"].includes(fail) ||
    !["0", "1"].includes(enablePresence) ||
    !["graceful", "unexpected"].includes(disconnect)
  ) {
    console.error(
      "Set ICHI_SIMULATOR_DEVICE_ID and ICHI_SIMULATOR_TOKEN. Use a valid pin and enable telemetry or command listening.",
    );
    process.exitCode = 1;
    return;
  }
  const presence =
    enablePresence === "1" && createSimulatedPresence(deviceId, token);
  const presenceConfig = presence && loadPresenceConfig(process.env);
  debug.enable(`${debug.namespaces ?? ""},-mqttjs:*,-mqtt-packet:*`);
  const client = await connectAsync(
    url,
    {
      clientId: deviceId,
      username: deviceId,
      password: token,
      protocolVersion: 5,
      reconnectPeriod: 0,
      connectTimeout: 5000,
      log: () => {},
      ...(presence && { will: presence.will, keepalive: 20 }),
    },
    false,
  );
  client.on("error", () => {});
  const stop = new AbortController();
  const interrupt = () => stop.abort();
  const sleep = (ms) => delay(ms, undefined, { signal: stop.signal });
  let heartbeat;
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  client.once("close", interrupt);
  try {
    if (presence) {
      await presence.publish(client, "online");
      console.log("Ichi ESP32 announced online.");
      heartbeat = (async () => {
        while (!stop.signal.aborted) {
          await sleep(presenceConfig.intervalMs);
          await presence.publish(client, "heartbeat");
        }
      })().catch((error) => {
        if (error.name === "AbortError") return;
        console.error("Ichi ESP32 heartbeat failed.");
        process.exitCode = 1;
        stop.abort();
      });
    }
    if (listenMs) await listenForCommands(client, deviceId, fail === "1");
    for (let index = 0; index < count; index++) {
      if (index > 0) await sleep(2000);
      await client.publishAsync(
        deviceTopic(deviceId, "telemetry"),
        JSON.stringify({
          messageId: randomUUID(),
          timestamp: new Date().toISOString(),
          virtualPin: pin,
          value: randomInt(200, 320) / 10,
        }),
        { qos: 1 },
      );
      console.log(`Ichi ESP32 published sample ${index + 1} on ${pin}.`);
    }
    if (listenMs) await sleep(listenMs);
  } catch (error) {
    if (error.name !== "AbortError") throw error;
  } finally {
    stop.abort();
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
    client.off("close", interrupt);
    await heartbeat;
    if (disconnect === "unexpected" && client.connected) {
      client.stream.destroy();
      await client.endAsync(true);
    } else {
      let force = !client.connected;
      try {
        if (presence && client.connected)
          await presence.publish(client, "offline");
      } catch (error) {
        force = true;
        throw error;
      } finally {
        await client.endAsync(force || !client.connected);
      }
    }
  }
}

simulate().catch(() => {
  console.error("Ichi ESP32 simulator could not connect or publish to MQTT.");
  process.exitCode = 1;
});

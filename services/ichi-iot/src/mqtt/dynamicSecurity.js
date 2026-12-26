import { randomUUID } from "node:crypto";
import debug from "debug";
import { connect } from "mqtt";
import { logger } from "../utils/logger.js";
import {
  deviceEvents,
  deviceTopic,
  ichiDeviceIdPattern,
} from "./deviceTopics.js";

const control = "$CONTROL/dynamic-security/v1";
const responseTopic = `${control}/response`;
const deviceRole = "ichi-device";
const serviceRole = "ichi-service";
const acl = (acltype, topic) => ({ acltype, topic, priority: 0, allow: true });
const deviceAcls = [
  ...deviceEvents.map((event) =>
    acl("publishClientSend", deviceTopic("%u", event)),
  ),
  acl("subscribePattern", deviceTopic("%u", "command")),
  acl("publishClientReceive", deviceTopic("%u", "command")),
];
const serviceAcls = [
  ...deviceEvents.flatMap((event) =>
    ["subscribeLiteral", "publishClientReceive"].map((type) =>
      acl(type, deviceTopic("+", event)),
    ),
  ),
  acl("publishClientSend", deviceTopic("+", "command")),
  ...["publishClientSend", "publishClientReceive", "subscribePattern"].map(
    (type) => acl(type, "ichi/local/#"),
  ),
];

function aclKeys(acls) {
  return acls
    .map(({ acltype, topic, allow, priority }) =>
      JSON.stringify([acltype, topic, allow, priority]),
    )
    .sort()
    .join("\n");
}

export function createDynamicSecurity({ url, username, password }, service) {
  // Packet-level debugging includes credential control payloads.
  debug.enable(`${debug.namespaces ?? ""},-mqttjs:*,-mqtt-packet:*`);
  const mqtt = connect(url, {
    username,
    password,
    manualConnect: true,
    reconnectPeriod: 2000,
    reconnectOnConnackError: true,
    connectTimeout: 5000,
    queueQoSZero: false,
    log: () => {}, // MQTT.js debug output can include raw PUBLISH and CONNECT packets.
  });
  const pending = new Map();
  let subscribed = false;
  let ready = false;
  let generation = 0;
  let started = false;
  let bootstrapRetry;

  function disconnect() {
    generation++;
    subscribed = false;
    ready = false;
    clearTimeout(bootstrapRetry);
    for (const complete of pending.values()) complete(null);
  }

  mqtt.on("close", disconnect);
  mqtt.on("error", () => logger.warn("Ichi MQTT control connection failed"));
  mqtt.on("message", (topic, body) => {
    if (topic !== responseTopic || body.length > 64 * 1024) return;
    let responses;
    try {
      ({ responses } = JSON.parse(body.toString()));
    } catch {
      return;
    }
    if (!Array.isArray(responses)) return;
    for (const reply of responses) {
      pending.get(reply?.correlationData)?.(reply);
    }
  });

  function command(commandName, fields = {}, acceptedError) {
    if (!subscribed || !mqtt.connected || pending.size >= 64) {
      throw new Error("Ichi MQTT control is unavailable.");
    }

    return new Promise((resolve, reject) => {
      const correlationData = randomUUID();
      const complete = (reply) => {
        clearTimeout(deadline);
        pending.delete(correlationData);
        if (
          !reply ||
          reply.command !== commandName ||
          (reply.error && reply.error !== acceptedError)
        ) {
          reject(new Error("Ichi MQTT control did not confirm the operation."));
        } else {
          resolve(reply.data);
        }
      };
      const deadline = setTimeout(() => complete(null), 3000);
      pending.set(correlationData, complete);
      // No automatic retransmission of credential mutations after reconnect.
      mqtt.publish(
        control,
        JSON.stringify({
          commands: [{ ...fields, command: commandName, correlationData }],
        }),
        { qos: 0, retain: false },
        (error) => {
          if (error) complete(null);
        },
      );
    });
  }

  async function ensureRole(rolename, acls, allowwildcardsubs) {
    const existing = (await command("getRole", { rolename }, "Role not found"))
      ?.role;
    if (!existing) {
      await command("createRole", { rolename, acls, allowwildcardsubs });
    } else if (
      existing.allowwildcardsubs !== allowwildcardsubs ||
      aclKeys(existing.acls) !== aclKeys(acls)
    ) {
      await command("modifyRole", { rolename, acls, allowwildcardsubs });
    }
  }

  async function initialize(current) {
    try {
      const grants = await mqtt.subscribeAsync(responseTopic);
      if (current !== generation) return;
      if (grants[0]?.qos === 128)
        throw new Error("Ichi MQTT control subscription denied.");
      subscribed = true;
      await command(
        "deleteClient",
        { username: "democlient" },
        "Client not found",
      );
      await command("setDefaultACLAccess", {
        acls: [
          { acltype: "publishClientSend", allow: false },
          { acltype: "publishClientReceive", allow: false },
          { acltype: "subscribe", allow: false },
          { acltype: "unsubscribe", allow: true },
        ],
      });
      await ensureRole(deviceRole, deviceAcls, false);
      await ensureRole(serviceRole, serviceAcls, true);

      const fields = {
        username: service.username,
        roles: [{ rolename: serviceRole }],
      };
      const existing = (
        await command(
          "getClient",
          { username: fields.username },
          "Client not found",
        )
      )?.client;
      if (!existing) {
        await command("createClient", {
          ...fields,
          password: service.password,
        });
      } else if (
        existing.disabled ||
        existing.groups.length ||
        existing.roles.length !== 1 ||
        existing.roles[0].rolename !== serviceRole
      ) {
        throw new Error("Ichi MQTT service account has unexpected roles.");
      }
      if (current === generation) ready = true;
    } catch {
      if (current !== generation) return;
      logger.warn("Ichi MQTT access policy is unavailable");
      bootstrapRetry = setTimeout(() => void initialize(current), 5000);
      bootstrapRetry.unref();
    }
  }

  mqtt.on("connect", () => void initialize(++generation));

  function requireDevice(deviceId) {
    if (!ready || !ichiDeviceIdPattern.test(deviceId)) {
      throw new Error("Ichi MQTT device policy is unavailable.");
    }
  }

  return {
    get ready() {
      return ready;
    },
    start() {
      mqtt.connect();
      started = true;
    },
    async close() {
      disconnect();
      if (started) await mqtt.endAsync(true);
    },
    async createDevice(deviceId, token) {
      requireDevice(deviceId);
      await command("createClient", {
        username: deviceId,
        clientid: deviceId,
        password: token,
        roles: [{ rolename: deviceRole }],
      });
    },
    async removeDevice(deviceId) {
      requireDevice(deviceId);
      await command("deleteClient", { username: deviceId }, "Client not found");
    },
    async setDevicePaused(deviceId, paused) {
      requireDevice(deviceId);
      await command(paused ? "disableClient" : "enableClient", { username: deviceId });
    },
  };
}

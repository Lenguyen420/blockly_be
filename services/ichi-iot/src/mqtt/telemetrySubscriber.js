import { logger } from "../utils/logger.js";
import { parseTelemetry } from "../validation/telemetry.js";
import { parseCommandAck } from "../validation/command.js";
import { deviceTopic, ichiDeviceIdPattern } from "./deviceTopics.js";
import { parsePresence } from "./presenceProtocol.js";
import { createInboundWindow } from "./inboundWindow.js";

export function attachTelemetrySubscriber(
  client,
  ingest,
  limits,
  acknowledge,
  presence,
) {
  const handlers = new Map([
    ["telemetry", [ingest, (body) => parseTelemetry(body, limits)]],
  ]);
  if (acknowledge) handlers.set("ack", [acknowledge, parseCommandAck]);
  if (presence) handlers.set("status", [presence, parsePresence]);
  const topicFilters = Array.from(handlers.keys(), (event) =>
    deviceTopic("+", event),
  );
  let ready = false;
  let stopped = false;
  const active = new Set();
  const warn = (event) =>
    logger.warn("Ichi MQTT write deferred until redelivery", { event });
  const concurrency = limits.concurrency ?? 1;
  const window =
    concurrency > 1 && createInboundWindow(client, concurrency, warn);

  client.on("connect", async () => {
    if (stopped) return;
    const stream = client.stream;
    try {
      const grants = await client.subscribeAsync(topicFilters, {
        qos: 1,
        rh: 2,
        rap: true,
      });
      if (
        grants.length !== topicFilters.length ||
        grants.some(({ qos }) => qos !== 1)
      )
        throw new Error("Ichi subscriptions require QoS 1.");
      if (!stopped && client.connected && client.stream === stream)
        ready = true;
    } catch {
      // A fresh connection retries subscriptions, including after ACL setup.
      logger.warn("Ichi MQTT subscription unavailable");
      if (!stopped) stream.destroy();
    }
  });
  client.on("close", () => {
    ready = false;
  });

  // Retain MQTT.js native backpressure for explicitly sequential ingestion.
  client.handleMessage = (packet, done) => {
    const stream = client.stream;
    if (stopped) {
      stream.destroy();
      done(new Error("Ichi MQTT subscriber is shutting down."));
      return;
    }
    if (packet.qos !== 1) {
      done();
      return;
    }
    const parts = packet.topic.split("/");
    const deviceId = parts[2];
    if (
      packet.retain ||
      parts.length !== 4 ||
      !ichiDeviceIdPattern.test(deviceId) ||
      parts[0] !== "ichi" ||
      parts[1] !== "devices"
    ) {
      if (window) window.receive(packet, done);
      else done();
      return;
    }
    const event = parts[3];
    const [handler, parse] = handlers.get(event) ?? [];
    const data = parse?.(packet.payload);
    if (!data) {
      if (window) window.receive(packet, done);
      else done();
      return;
    }

    if (window) {
      window.receive(packet, done, {
        deviceId,
        event,
        run: () => handler(deviceId, data),
      });
      return;
    }
    const work = handler(deviceId, data)
      .then(() => done())
      .catch(() => {
        warn(event);
        stream.destroy();
        done(new Error("Ichi MQTT processing deferred."));
      })
      .finally(() => active.delete(work));
    active.add(work);
  };

  return {
    get ready() {
      return ready;
    },
    async stop() {
      stopped = true;
      ready = false;
      if (window) await window.stop();
      await Promise.allSettled(active);
    },
  };
}

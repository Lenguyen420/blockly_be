import { guestIdPattern } from "./guestSessions.js";
import { createHash } from "node:crypto";
import { writeDeviceStates } from "./deviceStateWriter.js";
import { validateVirtualPinValue } from "./virtualPinService.js";
import { publishDeviceEvent } from "./deviceEvents.js";
import { publicStateFields } from "./telemetryReadService.js";

const futureSkewMs = 5 * 60 * 1000;
const durable = { writeConcern: { w: "majority" } };

function messageFingerprint({ timestamp, values }) {
  const sorted = [...values].sort((a, b) =>
    a.virtualPin.localeCompare(b.virtualPin),
  );
  return createHash("sha256")
    .update(JSON.stringify([timestamp ?? null, sorted]))
    .digest("hex");
}

export function createTelemetryIngest(
  { Device, Datastream, DeviceState, Telemetry, TelemetryReceipt },
  locks,
  limits,
  retentionSeconds,
  touchPresence,
  events,
  guest,
) {
  const retentionMs = retentionSeconds * 1000;
  const counts = new Map();

  function allowMessage(deviceId, receivedAt) {
    const now = receivedAt.getTime();
    let entry = counts.get(deviceId);
    if (!entry || entry.expiresAt <= now) {
      if (!entry && counts.size >= 10000) {
        for (const [id, window] of counts) {
          if (window.expiresAt <= now) counts.delete(id);
        }
        if (counts.size >= 10000) return false;
      }
      entry = { count: 0, expiresAt: now + 60000 };
      counts.set(deviceId, entry);
    }
    if (entry.count >= limits.messagesPerMinute) return false;
    entry.count++;
    return true;
  }

  return function ingest(deviceId, packet, receivedAt = new Date()) {
    return locks.withLock(deviceId, async () => {
      const device = await Device.findOne({
        deviceId,
        deletedAt: null,
        tokenHash: { $type: "string" },
        mqttRevocationPending: { $ne: true },
        mqttPaused: { $ne: true },
      }).select("ownerId -_id").read("primary").lean();
      if (!device) return "unauthorized-device";

      const { messageId, timestamp: deviceTimestamp, values } = packet;
      const identity = { deviceId, messageId };
      const fingerprint = messageFingerprint(packet);
      let receipt = await TelemetryReceipt.findOne(identity)
        .read("primary")
        .lean();
      if (receipt && receipt.fingerprint !== fingerprint)
        return "message-id-conflict";
      if (receipt?.complete) return "duplicate";
      const firstReceivedAt = receipt?.receivedAt ?? receivedAt;
      const timestamp = deviceTimestamp ?? firstReceivedAt;
      const elapsed = firstReceivedAt.getTime() - timestamp.getTime();
      if (elapsed < -futureSkewMs || elapsed >= retentionMs)
        return "invalid-timestamp";
      if (!receipt && !allowMessage(deviceId, receivedAt))
        return "rate-limited";

      const datastreams = await Datastream.find({
        deviceId,
        deletedAt: null,
        virtualPin: { $in: values.map(({ virtualPin }) => virtualPin) },
      })
        .read("primary")
        .lean();
      const channels = new Map(
        datastreams.map((entry) => [entry.virtualPin, entry]),
      );
      if (
        values.some(({ virtualPin, value }) => {
          const channel = channels.get(virtualPin);
          return !channel || validateVirtualPinValue(channel, value, "input");
        })
      )
        return "invalid-datastream";

      if (!receipt) {
        if (guest && guestIdPattern.test(device.ownerId) &&
          !(await guest.allowTelemetry(device.ownerId, values.length)))
          return "rate-limited";
        receipt = await TelemetryReceipt.findOneAndUpdate(
          identity,
          {
            $setOnInsert: {
              fingerprint,
              receivedAt: firstReceivedAt,
              // Include the future-clock allowance and the time-series bucket span.
              expiresAt: new Date(
                firstReceivedAt.getTime() +
                  retentionMs +
                  futureSkewMs +
                  3600000,
              ),
            },
          },
          { upsert: true, returnDocument: "after", ...durable },
        ).lean();
        if (receipt.fingerprint !== fingerprint) return "message-id-conflict";
        if (receipt.complete) return "duplicate";
      }
      const fields = {
        messageId,
        receivedAt: receipt.receivedAt,
        timestamp: deviceTimestamp ?? receipt.receivedAt,
        deviceTimestamp: deviceTimestamp ?? null,
      };
      const rows = values.map(({ virtualPin, value }) => ({
        meta: { deviceId, virtualPin },
        ...fields,
        value,
      }));
      // Time-series writes are not transactional or unique. The durable receipt and
      // the per-device lock allow a redelivery to resume a partially written batch.
      const existing = await Telemetry.find({
        "meta.deviceId": deviceId,
        timestamp: fields.timestamp,
        messageId,
      })
        .select("meta.virtualPin")
        .read("primary")
        .lean();
      const savedPins = new Set(existing.map((entry) => entry.meta.virtualPin));
      const missing = rows.filter(
        ({ meta }) => !savedPins.has(meta.virtualPin),
      );
      if (missing.length)
        await Telemetry.insertMany(missing, { ordered: true, ...durable });
      await writeDeviceStates(DeviceState, rows, limits.stateBatchSize ?? 1);
      await touchPresence?.(deviceId, receipt.receivedAt);
      // Re-read the pins that survived the monotonic update. A delayed sensor
      // sample can enter history without rolling back the live state.
      const states =
        events &&
        (await DeviceState.find({
          deviceId,
          messageId,
          timestamp: fields.timestamp,
          receivedAt: fields.receivedAt,
          virtualPin: { $in: values.map(({ virtualPin }) => virtualPin) },
        })
          .select(publicStateFields)
          .lean());
      await TelemetryReceipt.updateOne(
        identity,
        { $set: { complete: true } },
        durable,
      );
      publishDeviceEvent(events, "device:telemetry", deviceId, {
        ...fields,
        values,
      });
      if (states?.length)
        publishDeviceEvent(events, "device:state", deviceId, { states });
      return "accepted";
    });
  };
}

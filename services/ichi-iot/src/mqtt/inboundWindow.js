// MQTT.js 5.18 calls handleMessage's callback with an error to advance its
// parser without sending PUBACK. The window sends ordered PUBACKs once the
// corresponding work has completed. Keep this adapter tied to the tested version.
const deferPuback = new Error("Ichi owns the deferred PUBACK.");

export function createInboundWindow(client, capacity, onFailure) {
  if (typeof client._sendPacket !== "function")
    throw new Error(
      "Ichi parallel MQTT ingestion requires the pinned MQTT.js PUBACK adapter.",
    );

  let current;
  let stopped = false;
  const running = new Set();
  const runningDevices = new Set();

  function usable(session) {
    return (
      session &&
      current === session &&
      client.stream === session.stream &&
      client.connected &&
      !session.stream.destroyed
    );
  }

  function retire(session) {
    if (current !== session) return;
    session.stream.off("close", session.onClose);
    current = undefined;
    session.queue.length = 0;
  }

  function fail(session, event) {
    if (!usable(session)) return;
    onFailure(event);
    retire(session);
    session.stream.destroy();
  }

  function advance() {
    const session = current;
    if (!usable(session)) return;
    // MQTT 5 requires PUBACKs in PUBLISH receive order on the connection,
    // even when a later device's work finishes first.
    while (usable(session) && session.queue[0]?.complete) {
      const { packetId } = session.queue.shift();
      try {
        client._sendPacket(
          { cmd: "puback", messageId: packetId, reasonCode: 0 },
          (error) => {
            if (error) fail(session, "puback");
          },
        );
      } catch {
        fail(session, "puback");
      }
    }
    for (const entry of session.queue) {
      if (!usable(session) || running.size >= capacity) break;
      if (entry.started || entry.complete || runningDevices.has(entry.deviceId))
        continue;
      entry.started = true;
      runningDevices.add(entry.deviceId);
      const work = Promise.resolve()
        .then(entry.run)
        .then(() => {
          entry.complete = true;
        })
        .catch(() => fail(session, entry.event))
        .finally(() => {
          runningDevices.delete(entry.deviceId);
          running.delete(work);
          advance();
        });
      running.add(work);
    }
  }

  return {
    receive(packet, done, job) {
      const stream = client.stream;
      done(deferPuback);
      if (stopped || stream.destroyed || !client.connected) return;
      if (current?.stream !== stream) {
        if (current) retire(current);
        const session = { stream, queue: [], onClose: () => retire(session) };
        current = session;
        stream.once("close", session.onClose);
      }
      const packetId = packet.messageId;
      if (
        current.queue.length >= capacity ||
        current.queue.some((entry) => entry.packetId === packetId)
      ) {
        fail(current, "receive-window");
        return;
      }
      current.queue.push({ ...job, packetId, complete: !job });
      advance();
    },
    async stop() {
      stopped = true;
      if (current) retire(current);
      await Promise.allSettled(running);
    },
  };
}

import { randomUUID } from "node:crypto";
import { realtimeCommand } from "../services/deviceEvents.js";
import { HttpError } from "../utils/httpError.js";
import { deviceId as validateDeviceId } from "../validation/device.js";
import { z } from "zod";

const subscription = z.strictObject({ deviceId: validateDeviceId });
const limits = {
  roomsPerSocket: 16,
  rooms: 512,
  operations: 24,
  windowMs: 10000,
  queue: 256,
  bufferedPackets: 64,
  ownershipBatch: 128,
};
const errorMessages = {
  400: "Invalid subscription.",
  401: "A valid Ichi access token is required.",
  404: "Device not found.",
  409: "Subscription is busy. Retry shortly.",
  429: "Ichi realtime subscription limit reached.",
  503: "Ichi realtime is temporarily unavailable.",
};
const commandOrder = {
  pending: 0,
  sent: 1,
  acknowledged: 2,
  failed: 2,
  expired: 2,
};

export function attachIchiRealtime(
  namespace,
  { verifyUser, verifyGuest, Device, devices, telemetry, commands, events },
) {
  const streamId = randomUUID();
  const rooms = new Map();
  const queue = [];
  let revision = 0;
  let delivering;
  let checking;
  let stopped = false;

  function ownerQuery(ids) {
    return Device.find({ deviceId: { $in: ids } })
      .select("deviceId ownerId deletedAt -_id")
      .read("primary")
      .lean();
  }

  function valid(client) {
    if (!client.socket.connected || stopped) return false;
    if (client.socket.data.expiresAt > Date.now()) return true;
    client.socket.disconnect(true);
    return false;
  }

  function readyToSend(client) {
    if (!valid(client)) return false;
    if (client.buffered < limits.bufferedPackets) return true;
    client.socket.disconnect(true);
    return false;
  }

  function detach(client, room, reason) {
    client.subscriptions.delete(room.deviceId);
    room.clients.delete(client);
    if (room.clients.size === 0 && rooms.get(room.deviceId) === room)
      rooms.delete(room.deviceId);
    void client.socket.leave(`device:${room.deviceId}`);
    if (reason && readyToSend(client)) {
      client.socket.emit("device:unsubscribe", {
        deviceId: room.deviceId,
        reason,
      });
    }
  }

  function disconnectRoom(room) {
    for (const client of room.clients.keys()) client.socket.disconnect(true);
  }

  async function sessionActive(client) {
    if (!valid(client)) return false;
    const check = client.socket.data.isActive;
    if (!check || await check()) return valid(client);
    client.socket.disconnect(true);
    return false;
  }

  async function drain() {
    while (!stopped && queue.length) {
      const { room, event, envelope, ownerId } = queue.shift();
      if (rooms.get(room.deviceId) !== room) continue;
      try {
        const [owner] = await ownerQuery([room.deviceId]);
        if (stopped || rooms.get(room.deviceId) !== room) continue;

        for (const [client, subscribed] of room.clients) {
          if (!(await sessionActive(client))) continue;
          if (event === "device:deleted") {
            if (
              owner?.deletedAt &&
              owner.ownerId === ownerId &&
              client.socket.data.ownerId === ownerId &&
              readyToSend(client)
            ) {
              client.socket.emit(event, envelope);
              detach(client, room);
            } else {
              detach(client, room, "access-revoked");
            }
            continue;
          }
          if (
            !owner ||
            owner.deletedAt ||
            owner.ownerId !== client.socket.data.ownerId
          ) {
            // A committed deletion has its own terminal event in the queue.
            if (!room.deletionQueued) detach(client, room, "access-revoked");
            continue;
          }
          if (
            subscribed.ready &&
            subscribed.revision < envelope.revision &&
            readyToSend(client)
          ) {
            client.socket.emit(event, envelope);
            subscribed.revision = envelope.revision;
          }
        }
      } catch {
        disconnectRoom(room);
      }
    }
  }

  function startDrain() {
    delivering ??= drain().finally(() => {
      delivering = undefined;
      if (!stopped && queue.length) startDrain();
    });
  }

  function onDeviceEvent({ event, deviceId, data, ownerId }) {
    const room = rooms.get(deviceId);
    if (stopped || !room) return;
    if (event === "device:command") {
      const stage = commandOrder[data.status];
      if (room.commandStages.get(data.commandId) >= stage) return;
      if (
        !room.commandStages.has(data.commandId) &&
        room.commandStages.size >= 64
      )
        room.commandStages.delete(room.commandStages.keys().next().value);
      room.commandStages.set(data.commandId, stage);
    }
    if (queue.length >= limits.queue) {
      disconnectRoom(room);
      return;
    }
    const envelope = { deviceId, streamId, revision: ++revision, data };
    room.revision = envelope.revision;
    if (event === "device:deleted") room.deletionQueued = true;
    queue.push({ room, event, envelope, ownerId });
    startDrain();
  }

  function onStatus({ deviceId, status, lastSeen, reason, mqttPaused }) {
    if (reason !== "deleted")
      onDeviceEvent({
        event: "device:status",
        deviceId,
        data: { status, lastSeen, reason, mqttPaused },
      });
  }

  async function checkOwnership() {
    // Rotate the inspected rooms to the back of the map to bound and share each pass.
    const batch = Array.from(rooms.values()).slice(0, limits.ownershipBatch);
    if (!batch.length) return;
    for (const room of batch) {
      rooms.delete(room.deviceId);
      rooms.set(room.deviceId, room);
    }
    try {
      const owners = new Map(
        (await ownerQuery(batch.map(({ deviceId }) => deviceId))).map((row) => [
          row.deviceId,
          row,
        ]),
      );
      for (const room of batch) {
        if (rooms.get(room.deviceId) !== room || room.deletionQueued) continue;
        const owner = owners.get(room.deviceId);
        for (const client of room.clients.keys()) {
          if (!(await sessionActive(client))) continue;
          if (
            !owner ||
            owner.deletedAt ||
            owner.ownerId !== client.socket.data.ownerId
          )
            detach(client, room, "access-revoked");
        }
      }
    } catch {
      for (const room of batch) disconnectRoom(room);
    }
  }

  async function subscribe(client, id) {
    const { socket, subscriptions } = client;
    const { ownerId } = socket.data;
    if (!subscriptions.has(id) && subscriptions.size >= limits.roomsPerSocket)
      throw new HttpError(429);
    await devices.getStatus(ownerId, id);
    if (!(await sessionActive(client))) throw new HttpError(401);

    let room = rooms.get(id);
    if (!room) {
      if (rooms.size >= limits.rooms) throw new HttpError(429);
      room = {
        deviceId: id,
        revision,
        clients: new Map(),
        commandStages: new Map(),
      };
      rooms.set(id, room);
    }
    const subscribed = { ready: false, revision: 0 };
    room.clients.set(client, subscribed);
    subscriptions.set(id, room);
    try {
      await socket.join(`device:${id}`);
      for (let attempt = 0; attempt < 3; attempt++) {
        const baseline = room.revision;
        const [states, recent] = await Promise.all([
          telemetry.listState(ownerId, id),
          commands.list(ownerId, id, { limit: 20, offset: 0 }),
        ]);
        // Final primary read authorizes the snapshot after its other reads complete.
        const status = await devices.getStatus(ownerId, id);
        if (!(await sessionActive(client)) || !readyToSend(client)) throw new HttpError(401);
        if (subscriptions.get(id) !== room) throw new HttpError(404);
        if (baseline !== room.revision) continue;

        socket.emit("device:snapshot", {
          deviceId: id,
          streamId,
          revision: baseline,
          data: {
            status,
            states: states.slice(0, 256),
            commands: recent.data.map(realtimeCommand),
          },
        });
        subscribed.revision = baseline;
        subscribed.ready = true;
        return { streamId, revision: baseline };
      }
      throw new HttpError(409);
    } catch (error) {
      detach(client, room);
      throw error;
    }
  }

  namespace.use(async (socket, next) => {
    try {
      const token = socket.handshake.auth?.token;
      if (token === undefined && !verifyGuest) throw new HttpError(401);
      if (token !== undefined && (typeof token !== "string" || token.length > 8192))
        throw new HttpError(401);
      const user = token === undefined
        ? await verifyGuest(socket.handshake.headers)
        : await verifyUser(token);
      if (!Number.isSafeInteger(user.expiresAt) || user.expiresAt <= Date.now())
        throw new HttpError(401);
      socket.data = user;
      next();
    } catch (error) {
      const status = error.status === 401 ? 401 : 503;
      next(
        Object.assign(new Error(errorMessages[status]), { data: { status } }),
      );
    }
  });

  namespace.on("connection", (socket) => {
    const client = {
      socket,
      subscriptions: new Map(),
      buffered: 0,
      requests: 0,
      resetAt: 0,
      busy: false,
    };
    const packetCreated = () => {
      client.buffered++;
    };
    const drained = () => {
      client.buffered = 0;
    };
    socket.conn.on("packetCreate", packetCreated);
    socket.conn.on("drain", drained);
    let expiry;
    function scheduleExpiry() {
      if (valid(client)) {
        expiry = setTimeout(
          scheduleExpiry,
          Math.min(socket.data.expiresAt - Date.now(), 2147483647),
        );
        expiry.unref();
      }
    }
    socket.once("disconnect", () => {
      clearTimeout(expiry);
      socket.conn.off("packetCreate", packetCreated);
      socket.conn.off("drain", drained);
      for (const room of client.subscriptions.values()) detach(client, room);
    });
    scheduleExpiry();

    function handle(operation) {
      return async (body, reply) => {
        if (typeof reply !== "function" || !readyToSend(client)) return;
        const now = Date.now();
        if (now >= client.resetAt) {
          client.requests = 0;
          client.resetAt = now + limits.windowMs;
        }
        function fail(status) {
          if (readyToSend(client))
            reply({ ok: false, status, message: errorMessages[status] });
        }
        if (++client.requests > limits.operations) return fail(429);
        const parsed = subscription.safeParse(body);
        if (!parsed.success) return fail(400);
        if (client.busy) return fail(409);
        client.busy = true;
        try {
          const { deviceId } = parsed.data;
          const result = await operation(client, deviceId);
          if (readyToSend(client)) reply({ ok: true, deviceId, ...result });
        } catch (error) {
          fail(errorMessages[error.status] ? error.status : 503);
        } finally {
          client.busy = false;
        }
      };
    }
    socket.on("device:subscribe", handle(subscribe));
    socket.on(
      "device:unsubscribe",
      handle((member, id) => {
        const room = member.subscriptions.get(id);
        if (room) detach(member, room);
      }),
    );
  });

  events.on("device.realtime", onDeviceEvent);
  events.on("device.status.changed", onStatus);
  const watchdog = setInterval(() => {
    checking ??= checkOwnership().finally(() => {
      checking = undefined;
    });
  }, 1000);
  watchdog.unref();

  return async () => {
    stopped = true;
    clearInterval(watchdog);
    events.off("device.realtime", onDeviceEvent);
    events.off("device.status.changed", onStatus);
    queue.length = 0;
    await Promise.allSettled([delivering, checking]);
  };
}

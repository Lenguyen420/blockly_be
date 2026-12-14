import { randomUUID } from "node:crypto";
import { HttpError } from "../utils/httpError.js";
import { StudioService } from "./studioService.js";

const maxHistory = 60;
const demoRobot = "esp32-001";
const directions = new Set(["stop", "forward", "left", "right", "backward"]);
const demoSensors = {
  "esp32-002": { V1: 28.5, V2: 65 },
  "esp32-003": { V1: 26, V2: 72 },
};

function replaceChannel(device, id, value) {
  return device.channels.map((channel) =>
    channel.id === id ? { ...channel, value } : channel,
  );
}

function stopRobot(device) {
  const direction = device.channels.find(
    (channel) => channel.id === "direction" && channel.type === "string",
  );
  return direction && direction.value !== "stop"
    ? { ...device, channels: replaceChannel(device, "direction", "stop") }
    : device;
}

function effectiveDevice(document, now) {
  const { record, state } = document;
  if (
    record.id === demoRobot &&
    (record.status === "offline" ||
      (state?.directionExpiresAt && state.directionExpiresAt <= now))
  ) {
    return stopRobot(record);
  }
  return record;
}

function assertOnline(device) {
  if (device.status !== "online")
    throw new HttpError(409, "Thiết bị đang ngoại tuyến.");
}

function findChannel(device, id) {
  const channel = device.channels.find((item) => item.id === id);
  if (!channel) throw new HttpError(404, "Không tìm thấy kênh dữ liệu.");
  return channel;
}

function assertValue(channel, value) {
  if (typeof value !== channel.type)
    throw new HttpError(400, "Sai kiểu dữ liệu của kênh.");
  if (
    channel.type === "number" &&
    (value < (channel.min ?? -Infinity) || value > (channel.max ?? Infinity))
  ) {
    throw new HttpError(400, "Giá trị vượt ngoài giới hạn của kênh.");
  }
}

function assertDeviceId(id, deviceId) {
  if (deviceId !== undefined && deviceId !== id) {
    throw new HttpError(
      400,
      "deviceId không khớp với thiết bị trên đường dẫn.",
    );
  }
}

function reading(id, channel, now) {
  const base =
    Object.hasOwn(demoSensors, id) && Object.hasOwn(demoSensors[id], channel.id)
      ? demoSensors[id][channel.id]
      : undefined;
  if (
    base === undefined ||
    channel.type !== "number" ||
    channel.access !== "read"
  )
    return channel;
  const amplitude = channel.id === "V1" ? 0.8 : 2;
  const value =
    Math.round((base + Math.sin(now / 18000) * amplitude) * 10) / 10;
  return {
    ...channel,
    value: Math.max(
      channel.min ?? -Infinity,
      Math.min(channel.max ?? Infinity, value),
    ),
  };
}

function addSample(samples, sample) {
  const matching = samples.filter(
    (item) => item.channelId === sample.channelId,
  ).length;
  const retained = [...samples];
  if (matching >= maxHistory)
    retained.splice(
      retained.findIndex((item) => item.channelId === sample.channelId),
      1,
    );
  retained.push(sample);
  return retained;
}

function duplicateError() {
  return new HttpError(409, "Mã bản ghi đã được dùng với dữ liệu khác.");
}

export class DeviceService extends StudioService {
  constructor(model) {
    super(model, {
      label: "thiết bị",
      listFields: "record state.directionExpiresAt",
      defaults: (input) => {
        const device = {
          status: "offline",
          lastSeen: null,
          firmwareVersion: "",
          channels: [],
          ...input,
        };
        return device.id === demoRobot && device.status === "offline"
          ? stopRobot(device)
          : device;
      },
    });
  }

  view(document) {
    return effectiveDevice(document, Date.now());
  }

  patch(id, input, revision) {
    return this.mutate(
      id,
      (document) => {
        const current = this.view(document);
        const state = { ...document.state };
        let record = { ...current, ...input };
        if (
          record.status === "online" &&
          current.status !== "online" &&
          input.lastSeen === undefined
        ) {
          record.lastSeen = new Date().toISOString();
        }
        if (record.id === demoRobot && record.status === "offline") {
          record = stopRobot(record);
          delete state.directionExpiresAt;
        }
        if (input.channels) {
          const retained = new Set(
            input.channels
              .filter((next) =>
                current.channels.some(
                  (prev) => prev.id === next.id && prev.type === next.type,
                ),
              )
              .map((channel) => channel.id),
          );
          state.telemetry = (state.telemetry ?? []).filter(({ channelId }) =>
            retained.has(channelId),
          );
        }
        return { record, state, result: record };
      },
      revision,
    );
  }

  async history(id) {
    const document = await this.model
      .findById(id)
      .select("state.telemetry state.commands")
      .lean();
    if (!document) throw this.missing();
    return {
      telemetry: (document.state?.telemetry ?? []).sort((a, b) =>
        a.timestamp.localeCompare(b.timestamp),
      ),
      commands: (document.state?.commands ?? [])
        .reverse()
        .sort((a, b) => b.issuedAt.localeCompare(a.issuedAt)),
    };
  }

  sendCommand(id, input) {
    assertDeviceId(id, input.deviceId);
    const commandId = input.commandId ?? randomUUID();
    return this.mutate(id, (document) => {
      const state = { ...document.state };
      const commands = state.commands ?? [];
      const old = commands.find((command) => command.commandId === commandId);
      if (old) {
        if (
          old.channelId !== input.channelId ||
          old.value !== input.value ||
          (input.issuedAt !== undefined && input.issuedAt !== old.issuedAt) ||
          (input.ttlMs !== undefined && input.ttlMs !== old.ttlMs)
        )
          throw duplicateError();
        return { result: old.ack };
      }

      const now = Date.now();
      const timestamp = new Date(now).toISOString();
      const current = effectiveDevice(document, now);
      assertOnline(current);
      const channel = findChannel(current, input.channelId);
      if (channel.access === "read")
        throw new HttpError(409, "Kênh này chỉ đọc.");
      assertValue(channel, input.value);
      const robotDirection = id === demoRobot && channel.id === "direction";
      if (robotDirection && !directions.has(input.value)) {
        throw new HttpError(400, "Hướng di chuyển không hợp lệ.");
      }

      const issuedAt = input.issuedAt ?? timestamp;
      const issuedMs = Date.parse(issuedAt);
      if (issuedMs > now + 5000)
        throw new HttpError(400, "Thời điểm gửi lệnh nằm trong tương lai.");
      const ttlMs = input.ttlMs ?? 2500;
      const expiresAt = Math.min(now, issuedMs) + ttlMs;
      const command = {
        commandId,
        deviceId: id,
        channelId: channel.id,
        value: input.value,
        issuedAt,
        ttlMs,
      };

      let record = current;
      let ack;
      if (expiresAt <= now) {
        ack = { commandId, status: "expired", error: "Lệnh đã hết thời hạn." };
      } else if (
        robotDirection &&
        commands.some(
          (entry) =>
            entry.channelId === channel.id &&
            entry.ack.status === "ack" &&
            (Date.parse(entry.issuedAt) > issuedMs ||
              (Date.parse(entry.issuedAt) === issuedMs &&
                entry.value === "stop" &&
                command.value !== "stop")),
        )
      ) {
        ack = {
          commandId,
          status: "failed",
          error: "Đã có lệnh di chuyển mới hơn.",
        };
      } else {
        record = {
          ...current,
          lastSeen: timestamp,
          channels: replaceChannel(current, channel.id, command.value),
        };
        ack = { commandId, status: "ack", reportedValue: command.value };
        if (channel.access !== "write") {
          state.telemetry = addSample(state.telemetry ?? [], {
            id: randomUUID(),
            deviceId: id,
            channelId: channel.id,
            value: command.value,
            timestamp,
          });
        }
        if (robotDirection)
          state.directionExpiresAt =
            command.value === "stop" ? null : expiresAt;
      }

      state.commands = [
        ...commands.slice(-(maxHistory - 1)),
        { ...command, ack },
      ];
      return { record, state, result: ack };
    });
  }

  reportTelemetry(id, input) {
    assertDeviceId(id, input.deviceId);
    const sampleId = input.id ?? randomUUID();
    return this.mutate(id, (document) => {
      const state = { ...document.state };
      const samples = state.telemetry ?? [];
      const old = samples.find((sample) => sample.id === sampleId);
      if (old) {
        if (
          old.channelId !== input.channelId ||
          old.value !== input.value ||
          (input.timestamp !== undefined && input.timestamp !== old.timestamp)
        )
          throw duplicateError();
        return { result: old };
      }

      const current = this.view(document);
      assertOnline(current);
      const channel = findChannel(current, input.channelId);
      if (channel.access === "write")
        throw new HttpError(409, "Kênh này chỉ ghi.");
      assertValue(channel, input.value);
      const now = new Date().toISOString();
      const sample = {
        id: sampleId,
        deviceId: id,
        channelId: channel.id,
        value: input.value,
        timestamp: input.timestamp ?? now,
      };
      const record = {
        ...current,
        lastSeen: now,
        channels: replaceChannel(current, channel.id, input.value),
      };
      state.telemetry = addSample(samples, sample);
      return { record, state, result: sample };
    });
  }

  snapshot(id) {
    return this.mutate(id, (document) => {
      const now = Date.now();
      const current = effectiveDevice(document, now);
      assertOnline(current);
      const timestamp = new Date(now).toISOString();
      const channels = current.channels.map((channel) =>
        reading(id, channel, now),
      );
      const state = { ...document.state };
      const telemetry = channels
        .filter((channel) => channel.access !== "write")
        .map((channel) => ({
          id: randomUUID(),
          deviceId: id,
          channelId: channel.id,
          value: channel.value,
          timestamp,
        }));
      state.telemetry = telemetry.reduce(addSample, state.telemetry ?? []);
      const record = { ...current, lastSeen: timestamp, channels };
      return { record, state, result: { device: record, telemetry } };
    });
  }
}

import { connectAsync } from "mqtt";
import { deviceTopic } from "./deviceTopics.js";

export function createCommandPublisher({ url, username, password }) {
  return {
    async open(expiresAt) {
      const remaining = expiresAt.getTime() - Date.now();
      if (remaining <= 0) throw new Error("Ichi command expired.");

      // MongoDB owns retries. This per-attempt session does not replay an
      // outgoing packet after reconnect or maintain an offline client queue.
      const client = await connectAsync(
        url,
        {
          username,
          password,
          protocolVersion: 5,
          clean: true,
          reconnectPeriod: 0,
          queueQoSZero: false,
          connectTimeout: Math.min(1500, remaining),
          log: () => {},
        },
        false,
      );
      client.on("error", () => {});
      return {
        send(deviceId, command) {
          const remainingMs = Date.parse(command.expiresAt) - Date.now();
          if (!client.connected || remainingMs <= 0)
            return Promise.resolve(false);
          return new Promise((resolve) => {
            let reason;
            const onPacket = (packet) => {
              if (packet.cmd === "puback") reason = packet.reasonCode ?? 0;
            };
            const onClose = () => finish(false);
            function finish(sent) {
              clearTimeout(timeout);
              client.off("packetreceive", onPacket);
              client.off("close", onClose);
              resolve(sent);
            }
            const timeout = setTimeout(onClose, Math.min(1500, remainingMs));
            client.on("packetreceive", onPacket);
            client.once("close", onClose);
            client.publish(
              deviceTopic(deviceId, "command"),
              JSON.stringify(command),
              {
                qos: 1,
                retain: false,
                properties: {
                  messageExpiryInterval: Math.floor(remainingMs / 1000),
                },
              },
              (error) => finish(!error && reason === 0),
            );
          });
        },
        close: () => client.endAsync(true),
      };
    },
  };
}

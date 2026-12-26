import { Server } from "socket.io";
import { attachIchiRealtime } from "./realtime.js";

export function createSocketServer(httpServer, origins, realtime) {
  const io = new Server(httpServer, {
    path: "/api/v1/iot/socket.io",
    serveClient: false,
    maxHttpBufferSize: 16384,
    connectTimeout: 5000,
    cors: { origin: Array.from(origins), ...(realtime.verifyGuest && { credentials: true }) },
    allowRequest(req, callback) {
      const origin = req.headers.origin;
      callback(
        null,
        io.engine.clientsCount < 256 &&
          (origin === undefined || origins.has(origin)),
      );
    },
  });
  const dispose = attachIchiRealtime(io.of("/iot"), realtime);
  io.use((_socket, next) =>
    next(new Error("Connect to the Ichi /iot namespace.")),
  );
  return {
    async close() {
      await Promise.all([dispose(), io.close()]);
    },
  };
}

import { setServers } from "node:dns";
import mongoose from "mongoose";
import { logger } from "../utils/logger.js";

export async function connectDatabase(uri, dnsServers) {
  if (uri.startsWith("mongodb+srv://") && dnsServers.length) {
    setServers(dnsServers);
  }

  const connection = mongoose.createConnection(uri, {
    bufferCommands: false,
    maxPoolSize: 10,
    serverSelectionTimeoutMS: 5000,
  });

  connection.on("connected", () => logger.info("MongoDB connected"));
  connection.on("disconnected", () => logger.warn("MongoDB disconnected"));
  connection.on("error", (error) =>
    logger.error("MongoDB connection error", { errorType: error.name }),
  );

  try {
    await connection.asPromise();
    return connection;
  } catch {
    await connection.close().catch(() => {});
    throw new Error("Cannot connect to MongoDB. Check MONGODB_URI.");
  }
}

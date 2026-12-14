import { setServers } from "node:dns";
import mongoose from "mongoose";

export default async function connectDB(uri, dnsServers = []) {
  if (uri.startsWith("mongodb+srv://") && dnsServers.length) {
    setServers(dnsServers);
  }
  const connection = mongoose.createConnection(uri, {
    bufferCommands: false,
    maxPoolSize: 10,
    serverSelectionTimeoutMS: 10000,
    waitQueueTimeoutMS: 5000,
  });

  try {
    await connection.asPromise();
  } catch {
    await connection.close().catch(() => {});
    throw new Error(
      "Không kết nối được MongoDB. Kiểm tra MONGODB_URI và quyền truy cập.",
    );
  }
  console.log(
    `[MongoDB] Kết nối thành công với database ${JSON.stringify(connection.name)}`,
  );
  return connection;
}

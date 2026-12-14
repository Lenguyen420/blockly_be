export function isMongoUnavailable(error) {
  return (
    [50, 91, 189, 262].includes(error?.code) ||
    [
      "MongoWaitQueueTimeoutError",
      "MongoServerSelectionError",
      "MongoNetworkError",
      "MongoNetworkTimeoutError",
      "MongoOperationTimeoutError",
      "MongooseServerSelectionError",
    ].includes(error?.name) ||
    (error?.name === "MongooseError" &&
      error?.message?.includes("bufferCommands = false"))
  );
}

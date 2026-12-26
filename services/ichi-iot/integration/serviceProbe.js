// Loaded through --import only in isolated integration child processes.
process.on("message", (message) => {
  if (message?.kind === "ichi-test-sample") {
    process.send?.({
      kind: "ichi-test-sample",
      id: message.id,
      cpu: process.cpuUsage(),
      rss: process.memoryUsage.rss(),
    });
  }
  if (message === "ichi-test-stop") process.emit("SIGTERM", "SIGTERM");
});
process.channel?.unref();

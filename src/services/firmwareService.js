import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const defaultProjectRoot = fileURLToPath(
  new URL("../../../kido_code_blockly", import.meta.url),
);
const liveMarkers = ["KIDO/1 LIVE ", "KIDO/1 ACK ", "kido_live"];

export class FirmwareUnavailableError extends Error {
  constructor() {
    super("Dịch vụ biên dịch firmware chưa sẵn sàng.");
    this.code = "unavailable";
  }
}

export function createFirmwareService(config) {
  const enabled = Boolean(
    config?.enabled && ["linux", "win32"].includes(process.platform),
  );
  const shutdown = new AbortController();
  const queue = new Set();
  let loading;
  let activeBuild;

  function busy() {
    return Object.assign(
      new Error("Trình biên dịch đang bận. Vui lòng thử lại."),
      { code: "busy" },
    );
  }

  function load() {
    loading ??= (async () => {
      const { build } = await import("esbuild");
      const root = resolve(config.root || defaultProjectRoot);
      const { outputFiles } = await build({
        absWorkingDir: root,
        entryPoints: ["src/services/compiler/server/firmware-compiler.ts"],
        tsconfig: resolve(root, "tsconfig.json"),
        alias: { zod: fileURLToPath(import.meta.resolve("zod")) },
        platform: "node",
        target: "node22",
        format: "esm",
        bundle: true,
        write: false,
        logLevel: "silent",
      });
      const source = Buffer.from(outputFiles[0].contents).toString("base64");
      // Keep the shared TypeScript bundle in this process alongside its build lock.
      const { createFirmwareCompiler } = await import(
        "data:text/javascript;base64," + source
      );
      return createFirmwareCompiler(root, config.timeoutMs, shutdown.signal);
    })().catch((error) => {
      console.error(
        "[Firmware] Không tải được mã nguồn hoặc cấu hình trình biên dịch.",
        error.code ?? error.name,
      );
      loading = undefined;
      throw new FirmwareUnavailableError();
    });
    return loading;
  }

  async function run(input, emit, signal) {
    signal?.throwIfAborted();
    const compiler = await load();
    shutdown.signal.throwIfAborted();
    signal?.throwIfAborted();
    await compiler.start(input, (event) => {
      if (event.type === "success") {
        const otaImages = event.firmware.filter(
          (image) => image.otaApplication,
        );
        const app =
          otaImages.length === 1 && Buffer.from(otaImages[0].data, "base64");
        if (!app || !liveMarkers.every((marker) => app.includes(marker))) {
          emit({
            type: "error",
            code: "build_failed",
            message:
              "Application thiếu Live Runtime hoặc BLE OTA. Cần cập nhật template firmware Studio.",
          });
          return;
        }
      }
      emit(event);
    });
  }

  function dispatch() {
    if (activeBuild || shutdown.signal.aborted) return;
    const next = queue.values().next().value;
    if (!next) return;
    next.remove();
    activeBuild = run(next.input, next.emit, next.signal).finally(() => {
      activeBuild = undefined;
      dispatch();
    });
    activeBuild.then(next.resolve, next.reject);
  }

  return {
    get available() {
      return enabled && !shutdown.signal.aborted;
    },
    async prepare() {
      if (!enabled || shutdown.signal.aborted)
        throw new FirmwareUnavailableError();
      await load();
    },
    async start(input, emit, signal) {
      if (!enabled || shutdown.signal.aborted)
        throw new FirmwareUnavailableError();
      signal?.throwIfAborted();
      if (activeBuild && queue.size >= (config.queueSize ?? 0)) throw busy();
      return new Promise((resolve, reject) => {
        const job = { input, emit, signal, resolve, reject, remove, cancel };
        const deadline = setTimeout(
          () => cancel(busy()),
          config.queueTimeoutMs ?? 120000,
        );
        deadline.unref();
        function remove() {
          clearTimeout(deadline);
          signal?.removeEventListener("abort", disconnect);
          queue.delete(job);
        }
        function cancel(error) {
          remove();
          reject(error);
        }
        function disconnect() {
          cancel(signal.reason);
        }
        signal?.addEventListener("abort", disconnect, { once: true });
        queue.add(job);
        dispatch();
      });
    },
    async close() {
      shutdown.abort(new FirmwareUnavailableError());
      for (const job of queue) job.cancel(shutdown.signal.reason);
      await activeBuild?.catch(() => {});
    },
  };
}

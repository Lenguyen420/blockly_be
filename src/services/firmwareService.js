import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const defaultProjectRoot = fileURLToPath(
  new URL("../../../kido_code_blockly", import.meta.url),
);

export class FirmwareUnavailableError extends Error {
  constructor() {
    super("Dịch vụ biên dịch firmware chưa sẵn sàng.");
    this.code = "unavailable";
  }
}

export function createFirmwareService(config) {
  const available = Boolean(
    config?.enabled && ["linux", "win32"].includes(process.platform),
  );
  const shutdown = new AbortController();
  let loading;
  let activeBuild;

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

  return {
    available,
    async prepare() {
      if (!available) throw new FirmwareUnavailableError();
      await load();
    },
    async start(input, emit) {
      if (!available || shutdown.signal.aborted)
        throw new FirmwareUnavailableError();
      const compiler = await load();
      if (shutdown.signal.aborted) throw new FirmwareUnavailableError();
      const job = compiler.start(input, emit);
      activeBuild = job;
      try {
        await job;
      } finally {
        if (activeBuild === job) activeBuild = undefined;
      }
    },
    async close() {
      shutdown.abort();
      await activeBuild?.catch(() => {});
    },
  };
}

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { copyFile, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

// Keep the broker and plugin version aligned with deploy/local/ichi-compose.yaml.
const image = "eclipse-mosquitto:2.1.4-alpine";
const configDirectory = new URL(
  "../../../deploy/local/ichi-mosquitto/",
  import.meta.url,
);
const exec = promisify(execFile);

async function requireLinuxDocker() {
  const override = process.env.ICHI_DOCKER_BIN?.trim();
  let executable = override || "docker";
  if (!override && process.platform === "win32" && process.env.ProgramFiles) {
    const desktopPath = join(
      process.env.ProgramFiles,
      "Docker",
      "Docker",
      "resources",
      "bin",
      "docker.exe",
    );
    if ((await stat(desktopPath).catch(() => null))?.isFile()) {
      executable = desktopPath;
    }
  }
  const docker = (args, timeout = 15000) =>
    exec(executable, args, { timeout, windowsHide: true });

  let osType;
  try {
    ({ stdout: osType } = await docker(["info", "--format", "{{.OSType}}"]));
  } catch (error) {
    const message =
      error.code === "ENOENT"
        ? "Docker CLI is unavailable. Install Docker Desktop on Windows or Docker Engine on Linux, or set ICHI_DOCKER_BIN to an existing Docker CLI."
        : "Docker Engine is unavailable. Start Docker Desktop or the local Docker daemon.";
    throw new Error(message, { cause: error });
  }
  if (osType.trim() !== "linux") {
    throw new Error(
      "Ichi Device Auth tests require Docker in Linux containers mode.",
    );
  }
  return docker;
}

async function allocatePort() {
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  await new Promise((resolve, reject) => {
    probe.close((error) => (error ? reject(error) : resolve()));
  });
  return port;
}

export async function createDockerBroker(t, password) {
  const docker = await requireLinuxDocker();
  try {
    await docker(["image", "inspect", image]);
  } catch {
    await docker(["image", "pull", image], 180000);
  }

  // An explicit ephemeral host port remains the same during the stop/start test.
  const port = await allocatePort();
  const name = `ichi-device-auth-test-${randomUUID()}`;
  t.after(async () => {
    try {
      // Only this test's container and its anonymous data/log volumes are removed.
      await docker(["container", "rm", "--force", "--volumes", name]);
    } catch (error) {
      if (!/No such container/i.test(error.stderr ?? "")) throw error;
    }
  });

  await docker([
    "container",
    "create",
    "--name",
    name,
    "--label",
    "com.ichi.test=device-auth",
    "--publish",
    `127.0.0.1:${port}:1883`,
    "--mount",
    "type=volume,target=/mosquitto/data",
    "--tmpfs",
    "/run/ichi-mosquitto",
    "--entrypoint",
    "/bin/sh",
    image,
    "-ec",
    "umask 077; mkdir -p /ichi /run/secrets; chmod 0755 /ichi; " +
      "chmod 0600 /ichi-test/admin-password; " +
      "cp /ichi-test/mosquitto-dynsec.conf /ichi/mosquitto-dynsec.conf; " +
      "cp /ichi-test/admin-password /run/secrets/ichi_mqtt_admin_password; " +
      "exec /bin/sh /ichi-test/start-dynsec.sh",
  ]);

  // docker cp avoids host bind mounts and keeps the generated password out of
  // Docker command arguments, container environment and inspect output.
  const inputs = await mkdtemp(join(tmpdir(), "ichi-mqtt-docker-"));
  try {
    for (const file of ["mosquitto-dynsec.conf", "start-dynsec.sh"]) {
      await copyFile(new URL(file, configDirectory), join(inputs, file));
    }
    await writeFile(join(inputs, "admin-password"), password + "\n", {
      mode: 0o600,
    });
    await docker(["container", "cp", inputs, `${name}:/ichi-test`]);
  } finally {
    await rm(inputs, { recursive: true, force: true });
  }

  return {
    url: `mqtt://127.0.0.1:${port}`,

    async start() {
      await docker(["container", "start", name]);
      const deadline = Date.now() + 20000;
      do {
        const { stdout } = await docker([
          "container",
          "inspect",
          "--format",
          "{{.State.Running}}",
          name,
        ]);
        if (stdout.trim() !== "true") break;

        try {
          await docker(
            [
              "container",
              "exec",
              name,
              "mosquitto_ctrl",
              "-o",
              "/run/ichi-mosquitto/admin.conf",
              "-h",
              "127.0.0.1",
              "dynsec",
              "getDefaultACLAccess",
            ],
            2500,
          );
          return;
        } catch {
          await delay(200);
        }
      } while (Date.now() < deadline);

      const { stdout, stderr } = await docker([
        "container",
        "logs",
        "--tail",
        "30",
        name,
      ]);
      throw new Error(
        `Mosquitto Dynamic Security did not become ready.\n${stdout}${stderr}`,
      );
    },

    async stop() {
      await docker(["container", "stop", "--timeout", "5", name]);
    },
  };
}

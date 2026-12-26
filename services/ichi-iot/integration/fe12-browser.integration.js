import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { startSystem } from "./systemFixture.js";

const backend = fileURLToPath(new URL("../", import.meta.url));
const frontend = process.env.KIDO_FE_WORKSPACE || resolve(backend, "../../../kido_code_blockly");
const specs = ["ichi-project-link", "ichi-guest", "ichi-realtime", "ichi-device-management", "studio", "kido-usb", "ble"];
const cases = "Blockly Quick Setup|Phiên khách Ichi lưu|Ichi realtime uses one socket|Device CRUD|kéo khối thật|xuất mẫu LED|nạp PlatformIO tự build|xác minh profile ESP32|xác minh ESP32 qua PONG";

test("FE 12 browser integration on local MongoDB and Mosquitto", { timeout: 240_000 }, async (t) => {
  const system = await startSystem(t, "e2e", {
    NODE_ENV: "development", ICHI_CORS_ORIGINS: "http://127.0.0.1:3100",
    ICHI_GUEST_SIGNING_KEY: randomBytes(48).toString("base64url"),
    ICHI_HEARTBEAT_INTERVAL_SECONDS: "1", ICHI_HEARTBEAT_TIMEOUT_SECONDS: "5",
  });
  const child = spawn(process.execPath, ["node_modules/@playwright/test/cli.js", "test",
    ...specs.map((spec) => `tests/e2e/${spec}.spec.ts`), "--workers=1", "--grep", process.env.KIDO_FE12_GREP || cases], {
    cwd: frontend, stdio: "inherit", windowsHide: true,
    env: { ...process.env, KIDO_E2E_ICHI_URL: system.url, KIDO_E2E_ICHI_MQTT_URL: system.broker.url,
      KIDO_E2E_ICHI_MONGO_URI: system.mongoUri, KIDO_E2E_ICHI_BACKEND_DIR: backend },
  });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
  const [code] = await once(child, "close");
  assert.equal(code, 0, "Focused Playwright suite failed");
});

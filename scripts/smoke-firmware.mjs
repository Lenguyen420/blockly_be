import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";

const base = process.env.SMOKE_FIRMWARE_URL ?? "http://127.0.0.1:3050/api/v1";
const board = process.env.SMOKE_FIRMWARE_BOARD ?? "esp32-devkit-v1";
const origin = process.env.SMOKE_ORIGIN;

const headers = { "Content-Type": "application/json" };
if (origin) headers.Origin = origin;
const marker = "blockly-smoke-" + randomUUID();
const program = {
  version: 1,
  startup: [{ kind: "log", value: { kind: "text", value: marker } }],
  forever: [],
};

async function compile(compiler) {
  const guest = await fetch(base.replace(/\/$/, "") + "/firmware/guest-token", {
    method: "POST",
    headers,
  });
  assert.equal(guest.status, 200);
  const response = await fetch(base.replace(/\/$/, "") + "/firmware/compile", {
    method: "POST",
    headers: { ...headers, "X-Guest-Token": (await guest.json()).token },
    body: JSON.stringify({ board, compiler, program }),
    signal: AbortSignal.timeout(2_100_000),
  });
  assert.equal(
    response.status,
    200,
    response.ok ? undefined : await response.text(),
  );
  assert.match(response.headers.get("content-type"), /^application\/x-ndjson/);
  if (origin)
    assert.equal(response.headers.get("access-control-allow-origin"), origin);
  const lines = createInterface({ input: Readable.fromWeb(response.body) });
  let cache;
  let firmware;
  for await (const line of lines) {
    if (!line.trim()) continue;
    const event = JSON.parse(line);
    if (event.type === "line") console.log(`[${compiler}] ${event.text}`);
    if (event.type === "error")
      throw new Error(`${event.code}: ${event.message}`);
    if (event.stage === "Cache Lookup") cache = event.cache;
    if (event.type === "success") firmware = event.firmware;
  }
  assert.ok(cache === "hit" || cache === "miss", "Không tạo được khóa cache");
  assert.ok(firmware?.length >= 3, "Thiếu các vùng flash");
  assert.equal(firmware[0].address, board === "esp32-devkit-v1" ? 0x1000 : 0);
  let previousEnd = 0;
  for (const image of firmware) {
    const binary = Buffer.from(image.data, "base64");
    const padding = Buffer.alloc((4 - (binary.length % 4)) % 4, 0xff);
    assert.ok(
      binary.length > 0 &&
        image.address % 4096 === 0 &&
        image.address >= previousEnd,
    );
    assert.equal(
      createHash("md5").update(binary).update(padding).digest("hex"),
      image.md5,
    );
    previousEnd = image.address + binary.length;
  }
  const ota = firmware.find((image) => image.otaApplication);
  assert.ok(ota, "Thiếu application cho Bluetooth OTA");
  const app = Buffer.from(ota.data, "base64");
  assert.equal(app[0], 0xe9);
  for (const signature of ["KIDO/1 LIVE ", "KIDO/1 ACK ", "kido_live"]) {
    assert.ok(
      app.includes(signature),
      `Application thiếu Live Runtime (${signature})`,
    );
  }
  assert.ok(
    app.includes(marker),
    "Firmware thiếu chuỗi kiểm tra từ IR vừa gửi",
  );
  console.log(
    `[${compiler}] ${board}: ${firmware.length} vùng flash, OTA ${app.length} byte, cache ${cache}`,
  );
  return cache;
}

for (const compiler of (
  process.env.SMOKE_COMPILERS ?? "esp-idf,platformio"
).split(",")) {
  assert.equal(await compile(compiler), "miss");
  // A first build can install dependencies or finalize sdkconfig before caching.
  let cache = await compile(compiler);
  if (cache === "miss") cache = await compile(compiler);
  assert.equal(cache, "hit");
}

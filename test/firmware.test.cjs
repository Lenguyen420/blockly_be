const assert = require("node:assert/strict");
const { test } = require("node:test");
const express = require("express");

test("firmware worker phục vụ API riêng mà không khởi tạo MongoDB", async (t) => {
  const { createFirmwareWorker } = await import("../src/firmware-worker.js");
  const { listen } = await import("../src/main.js");
  const origin = "https://kidocodeblockly.vercel.app";
  const app = createFirmwareWorker(
    {
      available: true,
      async start(body, emit) {
        assert.equal(body.board, "esp32-devkit-v1");
        emit({
          type: "success",
          firmware: [{ address: 65536, data: "AA==", md5: "0".repeat(32) }],
        });
      },
    },
    { corsOrigins: origin, trustProxyHops: 0, rateLimit: 10 },
  );
  const server = await listen(app, 0, "127.0.0.1");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = "http://127.0.0.1:" + server.address().port + "/api/v1";
  const health = await fetch(base + "/health", { headers: { Origin: origin } });
  assert.equal(health.status, 200);
  assert.equal(health.headers.get("Access-Control-Allow-Origin"), origin);
  assert.deepEqual(await health.json(), {
    status: "ok",
    service: "blockly-firmware",
  });
  const result = await fetch(base + "/firmware/compile", {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({ board: "esp32-devkit-v1" }),
  });
  assert.equal(result.status, 200);
  assert.equal(result.headers.get("Access-Control-Allow-Origin"), origin);
  assert.equal(JSON.parse((await result.text()).trim()).type, "success");
});

test("firmware API trả NDJSON và lỗi HTTP đúng hợp đồng", async (t) => {
  const { default: firmwareRouter } =
    await import("../src/routers/firmwareRouter.js");
  const { listen } = await import("../src/main.js");
  const origin = "http://localhost:3000";
  const app = express();
  let calls = 0;
  const image = { address: 65536, data: "AA==", md5: "0".repeat(32) };
  const service = {
    available: true,
    async start(body, emit) {
      calls++;
      if (body.busy)
        throw Object.assign(new Error("Đang bận."), { code: "busy" });
      if (!body.program)
        throw Object.assign(new Error("IR thiếu."), {
          code: "invalid_request",
        });
      emit({ type: "timing", stage: "Generate Code", ms: 1 });
      emit({ type: "line", level: "Info", text: "Đang build" });
      if (body.fail) throw new Error("Adapter error");
      emit({ type: "success", firmware: [image] });
    },
  };
  app.use("/api/v1/firmware", firmwareRouter(service, origin));
  const server = await listen(app, 0, "127.0.0.1");
  t.after(
    () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  );

  const url =
    "http://127.0.0.1:" + server.address().port + "/api/v1/firmware/compile";
  const program = { version: 1, startup: [], forever: [] };
  const post = (body, headers = {}) =>
    fetch(url, {
      method: "POST",
      headers: {
        Origin: origin,
        "Content-Type": "application/json",
        ...headers,
      },
      body,
    });

  const denied = await post("{}", { Origin: "https://unknown.example" });
  assert.equal(denied.status, 403);
  assert.equal((await denied.json()).code, "forbidden");
  const media = await post("{}", { "Content-Type": "text/plain" });
  assert.equal(media.status, 415);
  await media.json();
  const malformed = await post("{");
  assert.equal(malformed.status, 400);
  assert.equal((await malformed.json()).code, "invalid_request");
  const oversized = await post(
    JSON.stringify({ code: "x".repeat(512 * 1024) }),
  );
  assert.equal(oversized.status, 413);
  await oversized.json();
  service.available = false;
  const disabled = await post("{}");
  assert.equal(disabled.status, 503);
  assert.equal((await disabled.json()).code, "unavailable");
  assert.equal(calls, 0);
  service.available = true;

  const invalid = await post("{}");
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.json()).code, "invalid_request");
  const busy = await post(JSON.stringify({ busy: true }));
  assert.equal(busy.status, 409);
  assert.equal((await busy.json()).code, "busy");

  const readEvents = async (response) => {
    assert.equal(response.status, 200);
    assert.match(
      response.headers.get("Content-Type"),
      /^application\/x-ndjson/,
    );
    return (await response.text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  };
  const failure = await readEvents(
    await post(JSON.stringify({ program, fail: true })),
  );
  assert.equal(failure.at(-1).code, "build_failed");
  const events = await readEvents(await post(JSON.stringify({ program })));
  assert.deepEqual(
    events.map(({ type }) => type),
    ["timing", "line", "success"],
  );
  assert.deepEqual(events.at(-1).firmware, [image]);
});

test("Guest Mode tự cấp token, kiểm tra thời hạn và giới hạn theo IP", async (t) => {
  const { createFirmwareWorker } = await import("../src/firmware-worker.js");
  const { listen } = await import("../src/main.js");
  const origin = "https://kidocodeblockly.vercel.app";
  let builds = 0;
  const app = createFirmwareWorker(
    {
      available: true,
      async start(_body, emit) {
        builds++;
        emit({ type: "success", firmware: [] });
      },
    },
    { corsOrigins: origin, trustProxyHops: 1, rateLimit: 5 },
  );
  const server = await listen(app, 0, "127.0.0.1");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base =
    "http://127.0.0.1:" + server.address().port + "/api/v1/firmware/";
  const post = (path, extra = {}) =>
    fetch(base + path, {
      method: "POST",
      headers: {
        Origin: origin,
        "Content-Type": "application/json",
        "X-Forwarded-For": "192.0.2.2",
        ...extra,
      },
      body: "{}",
    });
  const legacy = await post("compile");
  assert.equal(legacy.status, 200);
  assert.ok(legacy.headers.get("X-Guest-Token"));
  const guest = await post("guest-token");
  const { token, expiresAt } = await guest.json();
  assert.equal(guest.headers.get("Cache-Control"), "no-store");
  assert.ok(Math.abs(expiresAt - Date.now() / 1000 - 300) < 2);
  const headers = { "X-Guest-Token": token };
  assert.equal((await post("compile", headers)).status, 200);
  assert.equal(
    (await post("compile", { ...headers, "X-Forwarded-For": "192.0.2.3" }))
      .status,
    401,
  );
  assert.equal(
    (await post("compile", { "X-Guest-Token": token + "x" })).status,
    401,
  );
  const clock = t.mock.method(Date, "now", () => expiresAt * 1000);
  assert.equal((await post("compile", { ...headers })).status, 401);
  clock.mock.restore();
  assert.equal(builds, 2);
  for (let i = 0; i < 5; i++) await post("guest-token");
  assert.equal((await post("compile")).status, 429);
});

test("compiler worker rejects images without Live Runtime or BLE OTA", async (t) => {
  const fs = require("node:fs/promises");
  const path = require("node:path");
  const { createFirmwareService } =
    await import("../src/services/firmwareService.js");
  const root = await fs.mkdtemp(
    path.join(require("node:os").tmpdir(), "blockly-runtime-"),
  );
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const dir = path.join(root, "src/services/compiler/server");
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(root, "tsconfig.json"), "{}");
  await fs.writeFile(
    path.join(dir, "firmware-compiler.ts"),
    'export function createFirmwareCompiler() { return { start: (firmware, emit) => emit({ type: "success", firmware }) }; }',
  );

  const service = createFirmwareService({ enabled: true, root });
  t.after(() => service.close());
  const events = [];
  const compile = (firmware) =>
    service.start(firmware, (event) => events.push(event));
  const application = {
    otaApplication: true,
    data: Buffer.from("KIDO/1 LIVE \0KIDO/1 ACK \0kido_live\0").toString(
      "base64",
    ),
  };
  await compile([{ ...application, data: "AA==" }]);
  await compile([{ ...application, otaApplication: false }]);
  await compile([application]);
  assert.deepEqual(
    events.map(({ type }) => type),
    ["error", "error", "success"],
  );
  assert.equal(events[0].code, "build_failed");
  assert.equal(events[1].code, "build_failed");
  assert.deepEqual(events[2].firmware, [application]);
});

test("Hàng đợi chỉ chạy một build, từ chối khi đầy và hết hạn", async (t) => {
  const fs = require("node:fs/promises");
  const path = require("node:path");
  const { createFirmwareService } =
    await import("../src/services/firmwareService.js");
  const root = await fs.mkdtemp(
    path.join(require("node:os").tmpdir(), "blockly-queue-"),
  );
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const dir = path.join(root, "src/services/compiler/server");
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(root, "tsconfig.json"), "{}");
  await fs.writeFile(
    path.join(dir, "firmware-compiler.ts"),
    "export function createFirmwareCompiler(){return {start: (job) => job()}}",
  );
  const service = createFirmwareService({
    enabled: true,
    root,
    queueSize: 1,
    queueTimeoutMs: 40,
  });
  await service.prepare();
  const active = service.start(
    () => new Promise((resolve) => setTimeout(resolve, 120)),
  );
  const queued = service.start(() => assert.fail("queued build started"));
  await assert.rejects(
    service.start(() => {}),
    { code: "busy" },
  );
  await assert.rejects(queued, { code: "busy" });
  await active;
  await service.close();
});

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

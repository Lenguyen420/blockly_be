const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { test } = require("node:test");
const express = require("express");
const { MongoMemoryServer } = require("mongodb-memory-server");

test("khởi động báo EADDRINUSE khi cổng đã được sử dụng", async (t) => {
  const { listen } = await import("../src/main.js");
  const host = "127.0.0.1";
  const server = await listen(express(), 0, host);
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await assert.rejects(listen(express(), server.address().port, host), {
    code: "EADDRINUSE",
  });
});

test("API kết nối MongoDB qua MONGODB_URI", async (t) => {
  const { createApp, listen, closeApp } = await import("../src/main.js");
  const mongo = await MongoMemoryServer.create();
  let app;
  let server;
  t.after(async () => {
    try {
      if (app) await closeApp(app, server);
    } finally {
      await mongo.stop();
    }
  });

  process.env.MONGODB_URI = mongo.getUri("blockly_test");
  process.env.CORS_ORIGINS = "http://localhost:3000";
  process.env.ENFORCE_WRITE_ORIGINS = "1";
  app = await createApp();
  assert.equal(app.locals.db.name, "blockly_test");
  const ping = await app.locals.db.db.command({ ping: 1 });
  assert.equal(ping.ok, 1);

  server = await listen(app, 0, "127.0.0.1");
  const base = "http://127.0.0.1:" + server.address().port;
  const health = await fetch(base + "/api/v1/health", {
    headers: { Origin: "http://localhost:3000" },
  });
  assert.equal(health.status, 200);
  assert.equal(
    health.headers.get("Access-Control-Allow-Origin"),
    "http://localhost:3000",
  );
  assert.deepEqual(await health.json(), {
    status: "ok",
    service: "blockly-backend",
  });

  const unauthorizedOrigin = await fetch(base + "/api/v1/projects", {
    method: "POST",
    headers: { Origin: "https://unknown.example" },
  });
  assert.equal(unauthorizedOrigin.status, 403);
  assert.equal(
    unauthorizedOrigin.headers.get("Access-Control-Allow-Origin"),
    null,
  );

  for (const path of ["/api/v1/auth/admin-login", "/api/v1/auth/register"]) {
    const response = await fetch(base + path, { method: "POST" });
    assert.equal(response.status, 404);
    await response.json();
  }

  async function api(method, path, expectedStatus, payload) {
    const response = await fetch(base + "/api/v1" + path, {
      method,
      ...(payload === undefined
        ? {}
        : {
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
          }),
    });
    const body = response.status === 204 ? undefined : await response.json();
    assert.equal(
      response.status,
      expectedStatus,
      method + " " + path + " " + JSON.stringify(body),
    );
    return body;
  }

  await t.test("danh mục bo mạch, mẫu dự án và thư viện", async () => {
    const { data: boards } = await api("GET", "/boards", 200);
    assert.deepEqual(
      boards.map(({ id }) => id),
      ["esp32-devkit-v1", "esp32-s3", "esp32-c3", "yolobit", "yolobit-rover"],
    );
    const { data: template } = await api("GET", "/templates/auto-light", 200);
    assert.equal(template.workspace.blocks.blocks[1].type, "kido_forever");
    const { data: extensions } = await api(
      "GET",
      "/extensions?boardId=yolobit-rover",
      200,
    );
    assert.deepEqual(
      extensions.map(({ id }) => id),
      ["rover", "homebit-v3"],
    );
    for (const { id } of boards) {
      const { data } = await api("GET", "/extensions?boardId=" + id, 200);
      assert.ok(data.some(({ id }) => id === "homebit-v3"));
    }
    await api("GET", "/boards/unknown", 404);
  });

  await t.test("tạo và lưu dự án Yolo:Bit với đúng mã bo mạch", async (t) => {
    const { data: created } = await api("POST", "/projects", 201, {
      name: "Yolo:Bit mới",
      boardId: "yolobit",
    });
    const path = "/projects/" + created.id;
    t.after(() => api("DELETE", path, 204));
    assert.equal(created.boardId, "yolobit");
    assert.deepEqual(
      created.workspace.blocks.blocks.map(({ type }) => type),
      ["kido_start"],
    );
    const { data: updated } = await api("PATCH", path, 200, {
      boardId: "yolobit",
      description: "Đã chỉnh",
    });
    assert.equal(updated.boardId, "yolobit");
    const { data: stored } = await api("GET", path, 200);
    assert.equal(stored.boardId, "yolobit");
    assert.equal(stored.description, "Đã chỉnh");
  });

  await t.test("lưu toàn bộ dự án Blockly và cập nhật đồng thời", async () => {
    const { data: created } = await api("POST", "/projects", 201, {
      name: "LED",
      boardId: "esp32-devkit-v1",
      deviceId: "esp32-002",
    });
    const path = "/projects/" + created.id;
    assert.equal(created.workspace.blocks.blocks.length, 2);
    const { data: template } = await api("GET", "/templates/led", 200);

    await Promise.all([
      api("PATCH", path, 200, {
        workspace: template.workspace,
        deviceId: null,
      }),
      api("PATCH", path, 200, {
        editedCode: { python: "# " + "đ".repeat(150000) },
      }),
    ]);

    const { data: stored } = await api("GET", path, 200);
    assert.equal(stored.createdAt, created.createdAt);
    assert.equal(stored.deviceId, undefined);
    assert.equal(stored.editedCode.python.length, 150002);
    assert.deepEqual(stored.workspace, template.workspace);

    const snapshot = await fetch(base + "/api/v1" + path, {
      headers: { Origin: "http://localhost:3000" },
    });
    const revision = snapshot.headers.get("X-Studio-Revision");
    assert.ok(revision);
    assert.match(
      snapshot.headers.get("Access-Control-Expose-Headers"),
      /X-Studio-Revision/i,
    );
    await snapshot.json();
    await api("PATCH", path, 200, { description: "Đã chỉnh" });
    const stale = await fetch(base + "/api/v1" + path, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        "X-Studio-Revision": revision,
      },
      body: JSON.stringify({ description: "Bản cũ" }),
    });
    assert.equal(stale.status, 412);
    await stale.json();
    const list = await api("GET", "/projects?limit=1", 200);
    assert.deepEqual(list.pagination, { limit: 1, offset: 0, hasMore: false });
    assert.equal(list.data[0].name, "LED");
    assert.equal(list.data[0].workspace, undefined);
    await api("PATCH", path, 400, {
      workspace: { blocks: { languageVersion: 1, blocks: [] } },
    });
    await api("PATCH", path, 400, {
      workspace: JSON.parse(
        '{"blocks":{"languageVersion":0,"blocks":[]},"__proto__":{}}',
      ),
    });
    await api("POST", "/projects", 409, {
      id: created.id,
      name: "Duplicate",
      boardId: "esp32-s3",
    });
    await api("DELETE", path, 204);
    await api("GET", path, 404);
  });

  await t.test("thiết bị, bảng IoT, lịch sử lệnh và mẫu dữ liệu", async () => {
    const path = "/devices/esp32-002";
    const led = {
      id: "V3",
      name: "Đèn",
      access: "read-write",
      type: "boolean",
      value: false,
    };
    const temperature = {
      id: "V1",
      name: "Nhiệt độ",
      access: "read",
      type: "number",
      value: 28,
      min: 0,
      max: 60,
    };
    await api("POST", "/devices", 201, {
      id: "esp32-002",
      name: "Smart Home",
      boardId: "esp32-devkit-v1",
      channels: [temperature, led],
    });
    await api("POST", path + "/snapshot", 409);
    await api("PATCH", path, 400, { channels: [led, led] });
    await api("PATCH", path, 200, { status: "online" });
    await api("POST", path + "/commands", 409, { channelId: "V1", value: 29 });
    await api("POST", path + "/commands", 400, { channelId: "V3", value: 29 });

    const command = { commandId: randomUUID(), channelId: "V3", value: true };
    const [first, retry] = await Promise.all([
      api("POST", path + "/commands", 200, command),
      api("POST", path + "/commands", 200, command),
    ]);
    assert.deepEqual(first.data, {
      commandId: command.commandId,
      status: "ack",
      reportedValue: true,
    });
    assert.deepEqual(retry, first);
    await api("POST", path + "/commands", 409, { ...command, value: false });

    const { data: expired } = await api("POST", path + "/commands", 200, {
      channelId: "V3",
      value: false,
      issuedAt: "2020-01-01T00:00:00.000Z",
      ttlMs: 100,
    });
    assert.equal(expired.status, "expired");
    await api("POST", path + "/telemetry", 400, {
      channelId: "V1",
      value: 100,
    });
    const sample = { id: randomUUID(), channelId: "V1", value: 30 };
    const reported = await api("POST", path + "/telemetry", 200, sample);
    assert.deepEqual(
      await api("POST", path + "/telemetry", 200, sample),
      reported,
    );
    const { data: snapshot } = await api("POST", path + "/snapshot", 200);
    assert.equal(snapshot.telemetry.length, 2);
    assert.equal(
      snapshot.device.channels.find(({ id }) => id === "V3").value,
      true,
    );
    const { data: history } = await api("GET", path + "/history", 200);
    assert.equal(history.commands.length, 2);
    assert.equal(history.telemetry.length, 4);

    const layout = { x: 0, y: 0, w: 4, h: 3 };
    const widget = {
      id: "light",
      type: "switch",
      deviceId: "esp32-002",
      channelId: "V3",
      config: { title: "Đèn phòng" },
      layout,
    };
    const { data: dashboard } = await api("POST", "/dashboards", 201, {
      name: "Nhà thông minh",
      deviceId: "esp32-002",
      widgets: [widget],
    });
    const dashboardPath = "/dashboards/" + dashboard.id;
    await api("PATCH", dashboardPath, 200, {
      layouts: { lg: { light: layout } },
    });
    assert.deepEqual(
      (await api("GET", dashboardPath, 200)).data.layouts.lg.light,
      layout,
    );
    assert.equal(
      (await api("GET", "/dashboards", 200)).data[0].name,
      dashboard.name,
    );
    assert.equal((await api("GET", "/devices", 200)).data[0].id, "esp32-002");

    await api("PATCH", path, 200, { channels: [led] });
    const { data: remaining } = await api("GET", path + "/telemetry", 200);
    assert.ok(remaining.every(({ channelId }) => channelId === "V3"));
    await api("DELETE", dashboardPath, 204);
    await api("DELETE", path, 204);
    await api("GET", path + "/history", 404);
  });
});

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { cpus, platform } from "node:os";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { nextEvent, startSystem, waitFor } from "./systemFixture.js";

const rounds = 3;
const concurrency = [10, 50, 100];
const telemetryConcurrency = process.env.ICHI_TELEMETRY_CONCURRENCY ?? "4";
const stateBatchSize = process.env.ICHI_TELEMETRY_STATE_BATCH_SIZE ?? "16";
const round2 = (number) => Number(number.toFixed(2));

function percentile(ordered, percentage) {
  return round2(ordered[Math.ceil(ordered.length * percentage) - 1]);
}

async function sampleMetrics(child) {
  const id = randomUUID();
  const measured = nextEvent(
    child,
    "message",
    (sample) => sample.kind === "ichi-test-sample" && sample.id === id,
    3000,
  );
  child.send({ kind: "ichi-test-sample", id });
  return measured;
}

test(
  "bounded Ichi load on an isolated Mosquitto container and MongoDB",
  { timeout: 160000 },
  async (t) => {
    const system = await startSystem(t, "load", {
      ICHI_HEARTBEAT_INTERVAL_SECONDS: "30",
      ICHI_HEARTBEAT_TIMEOUT_SECONDS: "90",
      ICHI_TELEMETRY_CONCURRENCY: telemetryConcurrency,
      ICHI_TELEMETRY_STATE_BATCH_SIZE: stateBatchSize,
    });
    const results = [];
    for (const count of concurrency) {
      const credentials = [];
      for (let offset = 0; offset < count; offset += 8) {
        const batch = Array.from(
          { length: Math.min(8, count - offset) },
          async (_, index) => {
            const { data } = await system.expect("/devices", 201, {
              method: "POST",
              body: {
                name: `Load ${count}-${offset + index}`,
                boardType: "esp32",
              },
            });
            const path = `/devices/${data.deviceId}`;
            await system.expect(path + "/datastreams", 201, {
              method: "POST",
              body: {
                virtualPin: "V0",
                name: "Sensor",
                dataType: "integer",
                direction: "input",
              },
            });
            return (
              await system.expect(path + "/token", 201, { method: "POST" })
            ).data;
          },
        );
        credentials.push(...(await Promise.all(batch)));
      }
      const boards = await Promise.all(credentials.map(system.mqttClient));
      const sockets = [];
      const latencies = [];
      const inFlight = new Map();
      const receive = ({ data }) => {
        for (const state of data.states) {
          const sent = inFlight.get(state.messageId);
          if (sent !== undefined) {
            latencies.push(performance.now() - sent);
            inFlight.delete(state.messageId);
          }
        }
      };
      for (let offset = 0; offset < count; offset += 16) {
        const socket = await system.socket();
        sockets.push(socket);
        socket.on("device:state", receive);
        for (const { deviceId } of credentials.slice(offset, offset + 16))
          await system.subscribe(socket, deviceId);
      }
      const mongoBefore = await system.db.admin().command({ serverStatus: 1 });
      const sample = await sampleMetrics(system.child);
      let peak = sample.rss;
      const rssListener = (message) => {
        if (message.kind === "ichi-test-sample")
          peak = Math.max(peak, message.rss);
      };
      system.child.on("message", rssListener);
      const sampler = setInterval(
        () => system.child.send({ kind: "ichi-test-sample" }),
        150,
      );
      const started = performance.now();
      try {
        for (let run = 0; run < rounds; run++) {
          await Promise.all(
            boards.map((board, index) => {
              const messageId = randomUUID();
              inFlight.set(messageId, performance.now());
              const sample = board.send("telemetry", {
                messageId,
                virtualPin: "V0",
                value: run * count + index,
              });
              return run === 0
                ? Promise.all([board.heartbeat(), sample])
                : sample;
            }),
          );
          await waitFor(
            () => !inFlight.size,
            `Some samples were not stored and delivered for the ${count}-device tier`,
            20000,
          );
        }
      } finally {
        clearInterval(sampler);
        system.child.off("message", rssListener);
      }
      const elapsedMs = performance.now() - started;
      const measured = await sampleMetrics(system.child);
      const mongoAfter = await system.db.admin().command({ serverStatus: 1 });
      const cpuMicros =
        measured.cpu.user +
        measured.cpu.system -
        sample.cpu.user -
        sample.cpu.system;
      const ids = credentials.map(({ deviceId }) => deviceId);
      const documents = await system.db
        .collection("ichi_telemetry")
        .countDocuments({ "meta.deviceId": { $in: ids } });
      assert.equal(documents, rounds * count);
      assert.equal(latencies.length, documents);
      assert.equal(
        await system.db
          .collection("ichi_device_states")
          .countDocuments({ deviceId: { $in: ids } }),
        count,
      );
      assert.equal(
        await system.db
          .collection("ichi_devices")
          .countDocuments({ deviceId: { $in: ids }, status: "online" }),
        count,
      );
      const telemetryQuery = { "meta.deviceId": ids[0] };
      const plan = await system.db
        .collection("ichi_telemetry")
        .find(telemetryQuery)
        .sort({ timestamp: -1 })
        .limit(20)
        .explain("executionStats");
      const winningPlan =
        plan.queryPlanner?.winningPlan ??
        plan.stages?.find((stage) => stage.$cursor)?.$cursor.queryPlanner
          .winningPlan;
      const indexUsed = /IXSCAN|DISTINCT_SCAN/.test(
        JSON.stringify(winningPlan),
      );
      latencies.sort((a, b) => a - b);
      const liveSeconds = elapsedMs / 1000;
      const result = {
        devices: count,
        documents,
        rounds,
        wallMs: round2(elapsedMs),
        telemetryConcurrency: Number(telemetryConcurrency),
        stateBatchSize: Number(stateBatchSize),
        latencyMs: {
          p50: percentile(latencies, 0.5),
          p95: percentile(latencies, 0.95),
          max: round2(latencies.at(-1)),
        },
        ichiCpuPercentOfOneCore: round2(cpuMicros / (elapsedMs * 10)),
        ichiBaselineRssMiB: round2(sample.rss / 1048576),
        ichiPeakRssMiB: round2(Math.max(peak, measured.rss) / 1048576),
        telemetryDocumentsPerSecond: round2(documents / liveSeconds),
        mongoDocumentsInserted:
          mongoAfter.metrics.document.inserted -
          mongoBefore.metrics.document.inserted,
        mongoDocumentsUpdated:
          mongoAfter.metrics.document.updated -
          mongoBefore.metrics.document.updated,
        telemetryHistoryIndexUsed: indexUsed,
      };
      results.push(result);
      t.diagnostic(JSON.stringify(result));
      for (const socket of sockets) socket.disconnect();
      await Promise.all(boards.map(({ client }) => client.endAsync()));
    }
    t.diagnostic(
      JSON.stringify({
        node: process.version,
        platform: platform(),
        cpu: cpus()[0]?.model,
        logicalCpus: cpus().length,
        results,
      }),
    );
  },
);

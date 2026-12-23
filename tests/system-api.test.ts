import os from "os";
import { expect, test, vi, beforeEach } from "vitest";
import { createActor } from "../src/services/actors.js";
import { app } from "../src/api/app.js";
import { getSystemMetrics, __resetCpuSample } from "../src/services/system.js";

vi.mock("../src/forge/runs.js", () => ({
  listRuns: () => [],
  listRunsWithHistory: async () => [
    {
      id: "fake-run-123456",
      ticketId: "t1",
      status: "passed",
      stage: "review",
      agents: { plan: "a", work: "b", review: "c" },
      startedAt: new Date("2026-07-18T10:00:00Z").toISOString(),
      finishedAt: new Date("2026-07-18T10:05:00Z").toISOString()
    }
  ]
}));

test("REST: retrieve system endpoints", async () => {
  const { apiKey } = await createActor({ name: "sys", kind: "human", role: "admin" });
  const h = { Authorization: `Bearer ${apiKey}` };

  let res = await app.request("/system/metrics", { headers: h });
  expect(res.status).toBe(200);
  let data = await res.json();
  expect(data.uptimeMs).toBeGreaterThan(0);
  expect(data.uptimeMs).toBeLessThan(process.uptime() * 1000 + 1000);
  expect(data).not.toHaveProperty("ping");
  expect(data).not.toHaveProperty("clusterHealth");
  expect(typeof data.cpuLoad).toBe("number");
  expect(typeof data.memoryUsed).toBe("number");

  res = await app.request("/system/topology", { headers: h });
  expect(res.status).toBe(404);

  res = await app.request("/system/logs", { headers: h });
  expect(res.status).toBe(200);
  data = await res.json();
  expect(Array.isArray(data)).toBe(true);
  
  // Verify derived rows
  const bootLog = data.find((l: any) => l.message === "Server booted");
  expect(bootLog).toBeDefined();
  
  const startLog = data.find((l: any) => l.message.includes("Forge run fake-run started"));
  expect(startLog).toBeDefined();
  expect(startLog.level).toBe("info");

  const settleLog = data.find((l: any) => l.message.includes("Forge run fake-run settled"));
  expect(settleLog).toBeDefined();
  expect(settleLog.level).toBe("info");
});

test("the metrics response has no ioWait", async () => {
  const { apiKey } = await createActor({ name: "sys-io", kind: "human", role: "admin" });
  const res = await app.request("/system/metrics", { headers: { Authorization: `Bearer ${apiKey}` } });
  expect(res.status).toBe(200);
  expect(await res.json()).not.toHaveProperty("ioWait");
});

function cpuSample(busy: number, idle: number) {
  return [{ model: "test", speed: 0, times: { user: busy, nice: 0, sys: 0, idle, irq: 0 } }] as unknown as ReturnType<typeof os.cpus>;
}

beforeEach(() => {
  __resetCpuSample();
});

test("cpu load reflects the time between two samples", async () => {
  // Since-boot average would be 10%; the interval between the first two samples is 100% busy.
  const samples = [cpuSample(100, 900), cpuSample(200, 900)];
  const cpus = vi.spyOn(os, "cpus").mockImplementation(() => samples.shift()!);
  try {
    expect((await getSystemMetrics()).cpuLoad).toBe(100);
    expect(cpus).toHaveBeenCalledTimes(2);

    // Within 200 ms of the last sample: previous value, no new os.cpus() call.
    expect((await getSystemMetrics()).cpuLoad).toBe(100);
    expect(cpus).toHaveBeenCalledTimes(2);

    // After 200 ms: load of that interval only (no busy time, so 0%).
    await new Promise((resolve) => setTimeout(resolve, 210));
    samples.push(cpuSample(200, 1800));
    expect((await getSystemMetrics()).cpuLoad).toBe(0);
    expect(cpus).toHaveBeenCalledTimes(3);
  } finally {
    cpus.mockRestore();
  }
});

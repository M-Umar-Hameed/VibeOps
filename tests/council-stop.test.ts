import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { tmpdir } from "node:os";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import type { RelayConfig } from "../src/relay/config.js";

const spawned = vi.hoisted(() => ({ children: [] as ChildProcess[] }));

vi.mock("../src/relay/invoke.js", () => ({
  runAgent: vi.fn(async (_a: unknown, _p: string, _w: string, _d?: unknown, onSpawn?: (c: ChildProcess) => void) => {
    const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
    spawned.children.push(child);
    onSpawn?.(child);
    await new Promise((r) => child.once("exit", r));
    return { ok: false, output: "killed" };
  }),
  substituteCmd: vi.fn((cmd: string[]) => cmd),
  killTree: vi.fn((child: ChildProcess) => { child.kill(); return Promise.resolve(); }),
}));

import { restoreCouncilSessions, getCouncil, startCouncil, stopCouncil, listCouncils } from "../src/council/runs.js";
import { app } from "../src/api/app.js";
import { createActor } from "../src/services/actors.js";

const config: RelayConfig = {
  workdir: tmpdir(),
  agents: {
    fake: {
      cmd: ["node", "unused", "--model", "{model}"],
      roles: ["plan", "work", "review"],
      models: [{ name: "fast", tier: "free", quality: 2 }, { name: "smart", tier: "expensive", quality: 5 }],
    },
  },
};
const relayConfigPath = join(mkdtempSync(join(tmpdir(), "council-stop-relay-")), "relay.json");
let prevRelayEnv: string | undefined;
beforeAll(() => {
  writeFileSync(relayConfigPath, JSON.stringify(config));
  prevRelayEnv = process.env.VIBEOPS_RELAY_CONFIG;
  process.env.VIBEOPS_RELAY_CONFIG = relayConfigPath;
});
afterAll(() => {
  spawned.children.forEach((c) => c.kill());
  if (prevRelayEnv === undefined) delete process.env.VIBEOPS_RELAY_CONFIG;
  else process.env.VIBEOPS_RELAY_CONFIG = prevRelayEnv;
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitSpawned(n: number) {
  for (let i = 0; i < 500 && spawned.children.length < n; i++) await sleep(10);
  expect(spawned.children.length).toBeGreaterThanOrEqual(n);
}
const active = () => listCouncils().filter((s) => s.status === "running" || s.status === "awaiting-answers").length;
const PROMPT = "a long enough idea prompt";

describe("council stop", () => {
  it("stops a running session: kills the agent, marks stopped, frees a slot", async () => {
    const before = spawned.children.length;
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) ids.push((await startCouncil("a", config, { prompt: PROMPT })).councilId);
    await waitSpawned(before + 9);
    await expect(startCouncil("a", config, { prompt: PROMPT })).rejects.toThrow(/too many/);

    const mine = spawned.children.slice(before, before + 3);
    const res = stopCouncil(ids[0]);
    expect((res as any).status).toBe("stopped");
    await sleep(100);
    expect(getCouncil(ids[0]).status).toBe("stopped");
    expect(getCouncil(ids[0]).finishedAt).toBeTruthy();
    expect(mine.some((c) => c.killed || c.exitCode !== null || c.signalCode !== null)).toBe(true);
    expect(active()).toBe(2);

    const fourth = await startCouncil("a", config, { prompt: PROMPT });
    expect(getCouncil(fourth.councilId).status).toBe("running");
    stopCouncil(fourth.councilId);
    stopCouncil(ids[1]);
    stopCouncil(ids[2]);
    await sleep(100);
    expect(active()).toBe(0);
  });

  it("dismisses an awaiting-answers session, also after restore", async () => {
    const id = `await-${Date.now()}`;
    await restoreCouncilSessions([{
      id, prompt: PROMPT, status: "awaiting-answers", round: 1, output: "",
      startedAt: new Date().toISOString(),
    } as any]);
    expect(getCouncil(id).status).toBe("awaiting-answers");
    stopCouncil(id);
    expect(getCouncil(id).status).toBe("stopped");
    expect(getCouncil(id).finishedAt).toBeTruthy();
  });

  it("rejects non-active and unknown sessions", async () => {
    const id = `decided-${Date.now()}`;
    await restoreCouncilSessions([{
      id, prompt: PROMPT, status: "decided", round: 1, output: "", startedAt: new Date().toISOString(),
    } as any]);
    expect(() => stopCouncil(id)).toThrow(/council not running/);
    expect(() => stopCouncil("nope")).toThrow(/not found/);
  });

  it("route: 200, 404, 409, and stopped is not resumable", async () => {
    const { apiKey } = await createActor({ name: `council-stop-${Date.now()}`, kind: "human", role: "admin" });
    const h = { Authorization: `Bearer ${apiKey}` };
    const id = `route-${Date.now()}`;
    await restoreCouncilSessions([{
      id, prompt: PROMPT, status: "awaiting-answers", round: 1, output: "", startedAt: new Date().toISOString(),
    } as any]);
    const ok = await app.request(`/council/${id}/stop`, { method: "POST", headers: h });
    expect(ok.status).toBe(200);
    expect((await ok.json()).status).toBe("stopped");
    expect((await app.request(`/council/${id}/stop`, { method: "POST", headers: h })).status).toBe(409);
    expect((await app.request(`/council/missing/stop`, { method: "POST", headers: h })).status).toBe(404);
    expect((await app.request(`/council/${id}/resume`, { method: "POST", headers: h })).status).toBe(409);
  });
});

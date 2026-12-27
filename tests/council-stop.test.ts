import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { tmpdir } from "node:os";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import type { RelayConfig } from "../src/relay/config.js";

const spawned = vi.hoisted(() => ({
  children: [] as ChildProcess[],
  calls: 0,
  personaMode: "hang" as "hang" | "gate-ok" | "late-spawn",
  chairmanMode: "hang" as "hang" | "gate-ok",
  gate: Promise.resolve() as Promise<void>,
  chairmanGate: Promise.resolve() as Promise<void>,
}));

vi.mock("../src/relay/invoke.js", () => ({
  runAgent: vi.fn(async (_a: unknown, p: string, _w: string, _d?: unknown, onSpawn?: (c: ChildProcess) => void) => {
    spawned.calls++;
    const chairman = !/optimist|realist|roaster/.test(p);
    const mode = chairman ? spawned.chairmanMode : spawned.personaMode;
    if (mode === "late-spawn") await spawned.gate;
    const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
    spawned.children.push(child);
    onSpawn?.(child);
    if (mode === "gate-ok") {
      await (chairman ? spawned.chairmanGate : spawned.gate);
      child.kill();
      return {
        ok: true,
        output: chairman ? "x\nRATING: 8/10\nDECISION: GO\nTITLE: T\nSPEC:\nspec" : "persona view",
      };
    }
    await new Promise((r) => child.once("exit", r));
    return { ok: false, output: "killed" };
  }),
  substituteCmd: vi.fn((cmd: string[]) => cmd),
  killTree: vi.fn((child: ChildProcess) => { child.kill(); return Promise.resolve(); }),
}));

import { restoreCouncilSessions, getCouncil, startCouncil, stopCouncil, listCouncils, submitAnswers, createTicketFromCouncil } from "../src/council/runs.js";
import { app } from "../src/api/app.js";
import { loadCouncilSessions } from "../src/council/store.js";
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
const dead = (c: ChildProcess) => c.exitCode !== null || c.signalCode !== null;
function reset() {
  spawned.personaMode = "hang";
  spawned.chairmanMode = "hang";
  spawned.gate = Promise.resolve();
  spawned.chairmanGate = Promise.resolve();
}
function gateControl() {
  let open!: () => void;
  spawned.gate = new Promise<void>((r) => { open = r; });
  return open;
}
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
    expect(mine.length).toBe(3);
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

  it("kills every child of the stopped session and none of another", async () => {
    reset();
    const before = spawned.children.length;
    const a = (await startCouncil("a", config, { prompt: PROMPT })).councilId;
    await waitSpawned(before + 3);
    const b = (await startCouncil("a", config, { prompt: PROMPT })).councilId;
    await waitSpawned(before + 6);
    const aKids = spawned.children.slice(before, before + 3);
    const bKids = spawned.children.slice(before + 3, before + 6);
    stopCouncil(a);
    await sleep(300);
    expect(aKids.every(dead)).toBe(true);
    expect(bKids.some(dead)).toBe(false);
    stopCouncil(b);
    await sleep(100);
  });

  it("persona path: agent finishing ok after stop leaves status stopped", async () => {
    reset();
    spawned.personaMode = "gate-ok";
    const open = gateControl();
    const before = spawned.children.length;
    const { councilId } = await startCouncil("a", config, { prompt: PROMPT });
    await waitSpawned(before + 3);
    stopCouncil(councilId);
    const calls = spawned.calls;
    open();
    await sleep(300);
    expect(getCouncil(councilId).status).toBe("stopped");
    expect(spawned.calls).toBe(calls);
    expect((getCouncil(councilId) as any).personaRounds ?? []).toHaveLength(0);
  });

  it("chairman path: agent finishing ok after stop leaves status stopped", async () => {
    reset();
    spawned.personaMode = "gate-ok";
    spawned.chairmanMode = "gate-ok";
    let open!: () => void;
    spawned.chairmanGate = new Promise<void>((r) => { open = r; });
    const before = spawned.children.length;
    const { councilId } = await startCouncil("a", config, { prompt: PROMPT });
    for (let i = 0; i < 500 && spawned.children.length < before + 4; i++) await sleep(10);
    expect(spawned.children.length).toBe(before + 4);
    stopCouncil(councilId);
    open();
    await sleep(300);
    const c: any = getCouncil(councilId);
    expect(c.status).toBe("stopped");
    expect(c.decision).toBeUndefined();
  });

  it("stop before any spawn: no agent is started", async () => {
    reset();
    const calls = spawned.calls;
    const { councilId } = await startCouncil("a", config, { prompt: PROMPT });
    stopCouncil(councilId);
    await sleep(400);
    expect(spawned.calls).toBe(calls);
    expect(getCouncil(councilId).status).toBe("stopped");
  });

  it("a child spawned after stop is killed at once", async () => {
    reset();
    spawned.personaMode = "late-spawn";
    const open = gateControl();
    const before = spawned.children.length;
    const calls = spawned.calls;
    const { councilId } = await startCouncil("a", config, { prompt: PROMPT });
    await vi.waitFor(() => expect(spawned.calls).toBe(calls + 3), { timeout: 10_000 });
    stopCouncil(councilId);
    open();
    await waitSpawned(before + 3);
    await vi.waitFor(() => expect(spawned.children.slice(before).every(dead)).toBe(true), { timeout: 10_000 });
    expect(getCouncil(councilId).status).toBe("stopped");
  });

  it("persists stopped and restore keeps it stopped and inactive", async () => {
    reset();
    const id = `persist-${Date.now()}`;
    await restoreCouncilSessions([{
      id, prompt: PROMPT, status: "awaiting-answers", round: 1, output: "", startedAt: new Date().toISOString(),
    } as any]);
    stopCouncil(id);
    const row: any = await vi.waitFor(async () => {
      const found: any = (await loadCouncilSessions()).find((r: any) => r.id === id);
      expect(found?.status).toBe("stopped");
      return found;
    });
    const copy = { ...row, id: `${id}-copy` };
    const activeBefore = active();
    await restoreCouncilSessions([copy]);
    expect(getCouncil(copy.id).status).toBe("stopped");
    expect(active()).toBe(activeBefore);
  });

  it("answers and ticket creation reject a stopped session", async () => {
    const id = `rej-${Date.now()}`;
    await restoreCouncilSessions([{
      id, prompt: PROMPT, status: "awaiting-answers", round: 1, output: "", startedAt: new Date().toISOString(),
    } as any]);
    stopCouncil(id);
    await expect(submitAnswers(id, config, ["x"])).rejects.toThrow(/not awaiting/);
    await expect(createTicketFromCouncil("a", id, "p", true)).rejects.toThrow(/not decided/);
  });

  it("start rejects a projectId that is not an existing project", async () => {
    const before = listCouncils().length;
    await expect(startCouncil("a", config, { prompt: PROMPT, projectId: "nope" })).rejects.toThrow(/project not found/);
    await expect(startCouncil("a", config, { prompt: PROMPT, projectId: "00000000-0000-0000-0000-000000000000" })).rejects.toThrow(/project not found/);
    expect(listCouncils().length).toBe(before);
  });
});

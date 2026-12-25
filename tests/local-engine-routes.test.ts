import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  acquire: vi.fn(),
  stop: vi.fn(),
  start: vi.fn(),
  state: vi.fn(),
  stopRun: vi.fn(),
}));

vi.mock("../src/local-llm/engine.js", async (orig) => ({
  ...(await orig<typeof import("../src/local-llm/engine.js")>()),
  engine: {
    acquire: h.acquire,
    stop: h.stop,
    start: h.start,
    state: h.state,
  },
}));

vi.mock("../src/forge/runs.js", async (orig) => {
  const actual = await orig<typeof import("../src/forge/runs.js")>();
  h.stopRun.mockImplementation(actual.stopRun);
  return {
    ...actual,
    stopRun: h.stopRun,
  };
});

import { app } from "../src/api/app.js";
import { emitEvent, events } from "../src/api/events.js";
import { reviewStage } from "../src/forge/review-stage.js";
import { runs, type Run } from "../src/forge/run-state.js";
import { createEngineManager, type EngineState } from "../src/local-llm/engine.js";
import { createActor } from "../src/services/actors.js";
import { deleteSetting, getSetting, setSetting } from "../src/services/settings.js";

function uniq(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

async function adminHeaders(): Promise<Record<string, string>> {
  const { apiKey } = await createActor({ name: uniq("engine-admin"), kind: "human", role: "admin" });
  return { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
}

function defaultState(patch: Partial<EngineState> = {}): EngineState {
  return {
    lane: null,
    status: "off",
    since: Date.now(),
    reason: null,
    pid: null,
    inFlight: 0,
    blocked: null,
    ...patch,
  };
}

let tempRoot: string;
let tempHome: string;
let relayConfigPath: string;
let ggufFile: string;
let txtFile: string;
let prevHome: string | undefined;
let prevRelayConfig: string | undefined;
let prevEngineDir: string | undefined;

function seedRelayConfig(extraAgents: Record<string, unknown> = {}): void {
  writeFileSync(
    relayConfigPath,
    JSON.stringify(
      {
        workdir: tempRoot,
        agents: {
          fake: { cmd: [process.execPath, "-e", "0", "{prompt}"], roles: ["plan", "work", "review"] },
          ...extraAgents,
        },
      },
      null,
      2,
    ),
    "utf-8",
  );
}

function readRelayConfig(): Record<string, any> {
  return JSON.parse(readFileSync(relayConfigPath, "utf-8"));
}

function makeRun(overrides: Partial<Run> = {}): Run {
  return {
    id: uniq("run"),
    ticketId: uniq("ticket"),
    stage: "work",
    status: "running",
    agents: { plan: "fake", work: "q4", review: "fake" },
    logPath: join(tempRoot, "run.log"),
    runToken: uniq("tok"),
    output: "",
    startedAt: new Date().toISOString(),
    stopped: false,
    done: Promise.resolve(),
    ...overrides,
  };
}

beforeEach(() => {
  prevHome = process.env.VIBEOPS_HOME;
  prevRelayConfig = process.env.VIBEOPS_RELAY_CONFIG;
  prevEngineDir = process.env.VIBEOPS_ENGINE_DIR;
  tempRoot = mkdtempSync(join(tmpdir(), "vibeops-engine-routes-"));
  tempHome = join(tempRoot, "home");
  mkdirSync(tempHome, { recursive: true });
  relayConfigPath = join(tempRoot, "relay.json");
  ggufFile = join(tempRoot, "model.gguf");
  txtFile = join(tempRoot, "notes.txt");
  writeFileSync(ggufFile, "gguf");
  writeFileSync(txtFile, "not a model");
  process.env.VIBEOPS_HOME = tempHome;
  process.env.VIBEOPS_RELAY_CONFIG = relayConfigPath;
  seedRelayConfig();
  h.acquire.mockReset();
  h.stop.mockReset().mockResolvedValue(undefined);
  h.start.mockReset().mockResolvedValue(undefined);
  h.state.mockReset().mockReturnValue(defaultState());
  h.stopRun.mockClear();
});

afterEach(async () => {
  runs.clear();
  await deleteSetting("local-engine.q4").catch(() => {});
  await deleteSetting("local-engine.x").catch(() => {});
  if (prevHome === undefined) delete process.env.VIBEOPS_HOME;
  else process.env.VIBEOPS_HOME = prevHome;
  if (prevEngineDir === undefined) delete process.env.VIBEOPS_ENGINE_DIR;
  else process.env.VIBEOPS_ENGINE_DIR = prevEngineDir;
  if (prevRelayConfig === undefined) delete process.env.VIBEOPS_RELAY_CONFIG;
  else process.env.VIBEOPS_RELAY_CONFIG = prevRelayConfig;
  if (existsSync(tempRoot)) rmSync(tempRoot, { recursive: true, force: true });
});

describe("local engine routes", () => {
  function engineDirWith(gate: boolean): string {
    const dir = join(tempRoot, gate ? "engine" : "no-engine");
    mkdirSync(dir, { recursive: true });
    if (gate) writeFileSync(join(dir, "gate.mjs"), "");
    return dir;
  }

  it("a lane can have its own program", async () => {
    process.env.VIBEOPS_ENGINE_DIR = engineDirWith(false);
    const program = join(tempRoot, "llama-server.exe");
    writeFileSync(program, "x");
    const headers = await adminHeaders();
    const res = await app.request("/local-engine/lanes", {
      method: "POST",
      headers,
      body: JSON.stringify({ path: ggufFile, name: "q4", idleMinutes: 20, program }),
    });
    expect(res.status).toBe(201);
    expect(JSON.parse((await getSetting("local-engine.q4")) ?? "null")).toEqual({
      modelPath: ggufFile,
      idleMinutes: 20,
      program,
      args: ["-c", "65536"],
    });
  });

  it("refuses a program that does not exist or has another name", async () => {
    process.env.VIBEOPS_ENGINE_DIR = engineDirWith(true);
    const headers = await adminHeaders();
    for (const program of [join(tempRoot, "llama-server.exe"), txtFile]) {
      const res = await app.request("/local-engine/lanes", {
        method: "POST",
        headers,
        body: JSON.stringify({ path: ggufFile, name: "q4", program }),
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: "program must be the full path of an existing llama-server or llama-server.exe",
      });
    }
    expect(readRelayConfig().agents.q4).toBeUndefined();
  });

  it("needs a program when there is no built-in engine", async () => {
    process.env.VIBEOPS_ENGINE_DIR = engineDirWith(false);
    const headers = await adminHeaders();
    const res = await app.request("/local-engine/lanes", {
      method: "POST",
      headers,
      body: JSON.stringify({ path: ggufFile, name: "q4", program: "  " }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: "this installation has no built-in engine: enter the path of llama-server",
    });
    expect(readRelayConfig().agents.q4).toBeUndefined();
  });

  it("GET /local-engine tells whether there is a built-in engine", async () => {
    const headers = await adminHeaders();
    process.env.VIBEOPS_ENGINE_DIR = engineDirWith(false);
    expect((await (await app.request("/local-engine", { headers })).json()).builtIn).toBe(false);
    process.env.VIBEOPS_ENGINE_DIR = engineDirWith(true);
    expect((await (await app.request("/local-engine", { headers })).json()).builtIn).toBe(true);
  });

  it("POST /local-engine/lanes registers a lane and its engine setting", async () => {
    process.env.VIBEOPS_ENGINE_DIR = engineDirWith(true);
    const headers = await adminHeaders();
    const res = await app.request("/local-engine/lanes", {
      method: "POST",
      headers,
      body: JSON.stringify({ path: ggufFile, name: "q4", idleMinutes: 20 }),
    });
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ name: "q4" });
    expect(readRelayConfig().agents.q4.baseUrl).toBe("http://127.0.0.1:8090/v1");
    expect(JSON.parse((await getSetting("local-engine.q4")) ?? "null")).toEqual({
      modelPath: ggufFile,
      idleMinutes: 20,
    });
  });

  it("rejects a path that is not an existing .gguf file", async () => {
    const headers = await adminHeaders();
    const missing = await app.request("/local-engine/lanes", {
      method: "POST",
      headers,
      body: JSON.stringify({ path: join(tempRoot, "nope.gguf"), name: "x" }),
    });
    expect(missing.status).toBe(400);
    const wrongExt = await app.request("/local-engine/lanes", {
      method: "POST",
      headers,
      body: JSON.stringify({ path: txtFile, name: "x" }),
    });
    expect(wrongExt.status).toBe(400);
  });

  it("rejects idleMinutes outside 1..1440", async () => {
    const headers = await adminHeaders();
    const res = await app.request("/local-engine/lanes", {
      method: "POST",
      headers,
      body: JSON.stringify({ path: ggufFile, name: "x", idleMinutes: 0 }),
    });
    expect(res.status).toBe(400);
  });

  it("stop without force lists active runs using the lane", async () => {
    const headers = await adminHeaders();
    const run = makeRun();
    runs.set(run.id, run);
    const res = await app.request("/local-engine/q4/stop", {
      method: "POST",
      headers,
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ activeRuns: [run.id] });
    expect(h.stop).not.toHaveBeenCalled();
  });

  it("stop with force stops those runs with cause local_model_stopped and start returns their tickets", async () => {
    const headers = await adminHeaders();
    const run = makeRun();
    runs.set(run.id, run);
    const stopRes = await app.request("/local-engine/q4/stop", {
      method: "POST",
      headers,
      body: JSON.stringify({ force: true }),
    });
    expect(stopRes.status).toBe(200);
    expect(await stopRes.json()).toEqual({ stoppedRuns: [run.id] });
    expect(h.stopRun).toHaveBeenCalledWith(run.id, "local_model_stopped");
    expect(h.stop).toHaveBeenCalledWith("q4", "stopped by the user", { byUser: true });

    await setSetting("local-engine.x", JSON.stringify({ modelPath: ggufFile, idleMinutes: 15 }));
    const otherStart = await app.request("/local-engine/x/start", {
      method: "POST",
      headers,
      body: JSON.stringify({}),
    });
    expect(otherStart.status).toBe(202);
    expect(await otherStart.json()).toEqual({ resumeTickets: [] });

    await setSetting("local-engine.q4", JSON.stringify({ modelPath: ggufFile, idleMinutes: 15 }));
    const startRes = await app.request("/local-engine/q4/start", {
      method: "POST",
      headers,
      body: JSON.stringify({}),
    });
    expect(startRes.status).toBe(202);
    expect(await startRes.json()).toEqual({ resumeTickets: [run.ticketId] });

    const startAgain = await app.request("/local-engine/q4/start", {
      method: "POST",
      headers,
      body: JSON.stringify({}),
    });
    expect(startAgain.status).toBe(202);
    expect(await startAgain.json()).toEqual({ resumeTickets: [] });
  });

  it("start for a lane without an engine setting is 404 and does not touch the engine", async () => {
    const headers = await adminHeaders();
    const res = await app.request("/local-engine/nosuch/start", {
      method: "POST",
      headers,
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(404);
    expect(h.start).not.toHaveBeenCalled();
  });

  it("a stopped run settles with the stop cause it was given", async () => {
    const run = makeRun({ stopped: true, stopCause: "local_model_stopped" });
    runs.set(run.id, run);
    await reviewStage(
      run,
      "actor-1",
      { cmd: [process.execPath, "-e", "0"], roles: ["review"] },
      tempRoot,
      tempRoot,
      { id: run.ticketId, title: "t", body: "" } as any,
      "",
      "",
      "",
      { workdir: tempRoot, agents: {} },
    );
    expect(run.status).toBe("stopped");
    expect(run.cause).toBe("local_model_stopped");
  });

  it("removing an engine-managed lane stops its engine and deletes the setting", async () => {
    const headers = await adminHeaders();
    seedRelayConfig({
      q4: {
        local: true,
        baseUrl: "http://127.0.0.1:8090/v1",
        roles: ["work"],
        models: [{ name: "q4", tier: "free", quality: 1 }],
        cmd: ["claude", "-p"],
        env: {},
      },
    });
    await setSetting("local-engine.q4", JSON.stringify({ modelPath: ggufFile, idleMinutes: 15 }));
    h.state.mockReturnValue(defaultState({ lane: "q4", status: "ready" }));

    const res = await app.request("/relay/agents/local/q4", {
      method: "DELETE",
      headers,
    });
    expect(res.status).toBe(200);
    expect(h.stop).toHaveBeenCalledWith("q4", "lane removed");
    expect(await getSetting("local-engine.q4")).toBeNull();
  });

  it("engine state changes go out as engine.changed", async () => {
    const received: Array<{ type: string; payload: unknown }> = [];
    const listener = (evt: { type: string; payload: unknown }) => received.push(evt);
    events.on("event", listener);
    try {
      const actual = await vi.importActual<typeof import("../src/local-llm/engine.js")>(
        "../src/local-llm/engine.js",
      );
      await actual.engine.stop("q4", "test emit");
      expect(received).toContainEqual({
        type: "engine.changed",
        payload: expect.objectContaining({ status: "off", reason: "test emit" }),
      });
      const emitted = received.find((e) => e.type === "engine.changed");
      expect(emitted?.payload).not.toHaveProperty("pid");

      received.length = 0;
      await setSetting("local-engine.q4", JSON.stringify({ modelPath: ggufFile, idleMinutes: 15 }));
      const manager = createEngineManager({
        runGate: async () => ({ ok: true, args: [], env: {}, message: "ok" }),
        clearStale: async () => {},
        spawnServer: () => ({ pid: 1234, on: () => {} }),
        waitHealthy: async () => {},
        killChild: async () => {},
        logTail: () => "",
        onChange: (s) => emitEvent("engine.changed", s),
      });
      await manager.start("q4");
      try {
        expect(received).toContainEqual({
          type: "engine.changed",
          payload: expect.objectContaining({ status: "loading" }),
        });
      } finally {
        await manager.stop("q4", "test cleanup");
      }
    } finally {
      events.off("event", listener);
    }
  });
});

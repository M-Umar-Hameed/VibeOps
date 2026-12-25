import type { ChildProcess } from "node:child_process";
import { emitEvent } from "../api/events.js";
import { killTree } from "../relay/invoke.js";
import { deleteSetting } from "../services/settings.js";
import {
  buildServeArgs,
  engineDir,
  engineLogPath,
  enginePort,
  readEngineLane,
  runGate,
  type GateResult,
} from "./engine-config.js";
import {
  killStaleEngine,
  logTail,
  spawnServer,
  waitHealthy,
} from "./engine-process.js";

export type EngineStatus = "off" | "loading" | "ready" | "busy";

export type EngineState = {
  lane: string | null;
  status: EngineStatus;
  since: number;
  reason: string | null;
  pid: number | null;
  inFlight: number;
  blocked: string | null;
};

export class EngineUnavailable extends Error {
  code: "stopped_by_user" | "gate_failed" | "crashed_twice" | "start_failed";
  constructor(code: EngineUnavailable["code"], message: string) {
    super(message);
    this.name = "EngineUnavailable";
    this.code = code;
  }
}

export type EngineChild = {
  pid?: number;
  on(event: "exit", cb: (code: number | null) => void): unknown;
};

export type EngineDeps = {
  runGate(modelPath: string): Promise<GateResult>;
  clearStale(): Promise<void>;
  spawnServer(args: string[], env: Record<string, string>, logPath: string, program?: string): EngineChild;
  waitHealthy(port: number, child: EngineChild, timeoutMs: number): Promise<void>;
  killChild(child: EngineChild): Promise<void>;
  logTail(logPath: string): string;
  onChange(state: EngineState): void;
};

const START_TIMEOUT_MS = 300000;
const CRASH_WINDOW_MS = 600000;

function childEnv(gateEnv: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) env[k] = v;
  }
  return { ...env, ...gateEnv };
}

// ponytail: one engine at a time, no pool; add a pool only if several local models must stay loaded
export function createEngineManager(deps: EngineDeps): {
  acquire(name: string): Promise<() => void>;
  stop(name: string, reason: string, opts?: { byUser?: boolean }): Promise<void>;
  start(name: string): Promise<void>;
  state(): EngineState;
} {
  let st: EngineState = {
    lane: null,
    status: "off",
    since: Date.now(),
    reason: null,
    pid: null,
    inFlight: 0,
    blocked: null,
  };
  let child: EngineChild | null = null;
  let startP: Promise<void> | null = null;
  let startName: string | null = null;
  let stopP: Promise<void> | null = null;
  let curLogPath = "";
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let idleMinutes = 15;
  let epoch = 0;
  let lastCrashAt: number | null = null;
  let blockedCode: EngineUnavailable["code"] = "stopped_by_user";
  let blockedReason = "stopped by the user";
  const expectedExit = new WeakSet<EngineChild>();
  const quietWaiters: (() => void)[] = [];

  function set(patch: Partial<EngineState>): void {
    const statusChanged = patch.status !== undefined && patch.status !== st.status;
    st = { ...st, ...patch, ...(statusChanged ? { since: Date.now() } : {}) };
    deps.onChange({ ...st });
    if (st.inFlight === 0 && quietWaiters.length > 0) {
      for (const resolve of quietWaiters.splice(0)) resolve();
    }
  }

  function waitQuiet(): Promise<void> {
    if (st.inFlight === 0) return Promise.resolve();
    return new Promise((resolve) => {
      quietWaiters.push(resolve);
    });
  }

  function clearIdle(): void {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function armIdle(name: string): void {
    clearIdle();
    idleTimer = setTimeout(() => {
      void stop(name, "idle");
    }, idleMinutes * 60000);
  }

  function onExit(c: EngineChild, code: number | null): void {
    if (expectedExit.has(c) || child !== c || st.status === "loading") return;
    epoch++;
    clearIdle();
    child = null;
    const tail = deps.logTail(curLogPath).trim();
    const now = Date.now();
    const repeat = lastCrashAt !== null && now - lastCrashAt <= CRASH_WINDOW_MS;
    lastCrashAt = now;
    let reason = tail ? "crashed: " + tail : "crashed (exit code " + code + ")";
    let blocked = st.blocked;
    if (repeat) {
      reason = tail
        ? "crashed twice within 10 minutes: " + tail
        : "crashed twice within 10 minutes (exit code " + code + ")";
      blocked = st.lane;
      blockedCode = "crashed_twice";
      blockedReason = reason;
    }
    set({ status: "off", reason, pid: null, inFlight: 0, blocked });
  }

  function cancelled(name: string): EngineUnavailable {
    return new EngineUnavailable(
      st.blocked === name ? blockedCode : "start_failed",
      st.reason ?? "engine stopped while loading",
    );
  }

  async function doStart(name: string): Promise<void> {
    const myEpoch = epoch;
    if (st.blocked === name) throw new EngineUnavailable(blockedCode, blockedReason);
    const lane = await readEngineLane(name);
    if (!lane) {
      throw new EngineUnavailable("start_failed", "no engine settings for lane " + name);
    }
    if (epoch !== myEpoch) throw cancelled(name);
    idleMinutes = lane.idleMinutes;
    set({ lane: name, status: "loading", reason: null });
    await deps.clearStale();
    if (epoch !== myEpoch) throw cancelled(name);
    // The check knows only the built-in engine; the settings of an own program are the owner's.
    const gate: GateResult = lane.program ? { ok: true, args: [], env: {}, message: "own program" } : await deps.runGate(lane.modelPath);
    if (epoch !== myEpoch) throw cancelled(name);
    if (!gate.ok) {
      epoch++;
      set({ status: "off", reason: gate.message, pid: null });
      throw new EngineUnavailable("gate_failed", gate.message);
    }
    const port = await enginePort();
    if (epoch !== myEpoch) throw cancelled(name);
    const args = buildServeArgs(name, lane, gate, port);
    const logPath = engineLogPath(name);
    curLogPath = logPath;
    const spawned = deps.spawnServer(args, childEnv(gate.env), logPath, lane.program);
    child = spawned;
    spawned.on("exit", (code) => onExit(spawned, code));
    const killSpawned = async () => {
      if (child !== spawned) return;
      child = null;
      expectedExit.add(spawned);
      await deps.killChild(spawned);
    };
    try {
      await deps.waitHealthy(port, spawned, START_TIMEOUT_MS);
    } catch (err) {
      if (epoch !== myEpoch) {
        await killSpawned();
        throw cancelled(name);
      }
      epoch++;
      await killSpawned();
      const message = err instanceof Error ? err.message : String(err);
      set({ status: "off", reason: message, pid: null });
      throw new EngineUnavailable("start_failed", message);
    }
    if (epoch !== myEpoch) {
      await killSpawned();
      throw cancelled(name);
    }
    set({ status: "ready", pid: spawned.pid ?? null });
  }

  async function ensure(name: string): Promise<void> {
    while (true) {
      if (stopP) {
        await stopP.catch(() => {});
        continue;
      }
      if (startP) {
        if (startName === name) return startP;
        await startP.catch(() => {});
        continue;
      }
      if (st.lane === name && st.status !== "off") return;
      if (st.status !== "off" && st.lane !== null && st.lane !== name) {
        const runningLane = st.lane;
        await waitQuiet();
        if (st.inFlight > 0 || startP || st.lane !== runningLane) continue;
        startName = name;
        startP = (async () => {
          await stop(runningLane, "switching lane");
          await doStart(name);
        })().finally(() => {
          startP = null;
          startName = null;
        });
        return startP;
      }
      startName = name;
      startP = doStart(name).finally(() => {
        startP = null;
        startName = null;
      });
      return startP;
    }
  }

  async function acquire(name: string): Promise<() => void> {
    if (st.blocked === name) {
      throw new EngineUnavailable(blockedCode, blockedReason);
    }
    await ensure(name);
    clearIdle();
    const myEpoch = epoch;
    set({ status: "busy", inFlight: st.inFlight + 1 });
    let done = false;
    return () => {
      if (done || myEpoch !== epoch) return;
      done = true;
      const next = Math.max(0, st.inFlight - 1);
      if (next === 0) {
        set({ status: "ready", inFlight: 0 });
        armIdle(name);
      } else {
        set({ inFlight: next });
      }
    };
  }

  async function stop(name: string, reason: string, opts?: { byUser?: boolean }): Promise<void> {
    if (opts?.byUser) {
      blockedCode = "stopped_by_user";
      blockedReason = "stopped by the user";
    }
    if (st.lane !== null && st.lane !== name) {
      if (opts?.byUser) set({ blocked: name });
      return;
    }
    epoch++;
    clearIdle();
    const c = child;
    child = null;
    set({
      status: "off",
      reason: opts?.byUser ? "stopped by the user" : reason,
      pid: null,
      inFlight: 0,
      blocked: opts?.byUser ? name : st.blocked,
    });
    if (!c) return;
    expectedExit.add(c);
    const p = deps.killChild(c);
    stopP = p;
    try {
      await p;
    } finally {
      if (stopP === p) stopP = null;
    }
  }

  async function start(name: string): Promise<void> {
    lastCrashAt = null;
    if (st.blocked === name) {
      set({ blocked: null, reason: null });
    }
    await ensure(name);
    if (st.inFlight === 0 && st.status === "ready") {
      armIdle(name);
    }
  }

  function state(): EngineState {
    return { ...st };
  }

  return { acquire, stop, start, state };
}

const realDeps: EngineDeps = {
  clearStale: async () => { await killStaleEngine(); },
  runGate: (modelPath) => runGate(engineDir(), modelPath),
  spawnServer,
  waitHealthy,
  killChild: async (c) => {
    try {
      await killTree(c as ChildProcess);
    } finally {
      await deleteSetting("local-engine-pid").catch(() => {});
    }
  },
  logTail,
  onChange: ({ pid: _pid, ...rest }) => emitEvent("engine.changed", rest),
};

export const engine = createEngineManager(realDeps);

export async function stopEngine(): Promise<void> {
  const s = engine.state();
  if (s.lane !== null && s.status !== "off") {
    await engine.stop(s.lane, "server shutdown");
  }
}

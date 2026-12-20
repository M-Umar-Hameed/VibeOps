import {
  buildServeArgs,
  engineLogPath,
  enginePort,
  readEngineLane,
  type GateResult,
} from "./engine-config.js";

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
  spawnServer(args: string[], env: Record<string, string>, logPath: string): EngineChild;
  waitHealthy(port: number, child: EngineChild, timeoutMs: number): Promise<void>;
  killChild(child: EngineChild): Promise<void>;
  logTail(logPath: string): string;
  onChange(state: EngineState): void;
};

const START_TIMEOUT_MS = 300000;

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
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let idleMinutes = 15;
  let stopping = false;

  function set(patch: Partial<EngineState>): void {
    const statusChanged = patch.status !== undefined && patch.status !== st.status;
    st = { ...st, ...patch, ...(statusChanged ? { since: Date.now() } : {}) };
    deps.onChange({ ...st });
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

  async function doStart(name: string): Promise<void> {
    const lane = await readEngineLane(name);
    if (!lane) {
      throw new EngineUnavailable("start_failed", "no engine settings for lane " + name);
    }
    idleMinutes = lane.idleMinutes;
    set({ lane: name, status: "loading", reason: null });
    const gate = await deps.runGate(lane.modelPath);
    if (!gate.ok) {
      set({ status: "off", reason: gate.message, pid: null });
      throw new EngineUnavailable("gate_failed", gate.message);
    }
    const port = await enginePort();
    const args = buildServeArgs(name, lane, gate, port);
    const logPath = engineLogPath(name);
    const spawned = deps.spawnServer(args, childEnv(gate.env), logPath);
    child = spawned;
    spawned.on("exit", () => {
      if (stopping) return;
    });
    try {
      await deps.waitHealthy(port, spawned, START_TIMEOUT_MS);
    } catch (err) {
      stopping = true;
      try {
        await deps.killChild(spawned);
      } finally {
        stopping = false;
        child = null;
      }
      const message = err instanceof Error ? err.message : String(err);
      set({ status: "off", reason: message, pid: null });
      throw new EngineUnavailable("start_failed", message);
    }
    set({ status: "ready", pid: spawned.pid ?? null });
  }

  function ensure(name: string): Promise<void> {
    if (st.lane === name && st.status !== "off") {
      return startP ?? Promise.resolve();
    }
    if (startP) return startP;
    startP = doStart(name).finally(() => {
      startP = null;
    });
    return startP;
  }

  async function acquire(name: string): Promise<() => void> {
    if (st.blocked === name) {
      throw new EngineUnavailable("stopped_by_user", st.reason ?? "stopped by the user");
    }
    await ensure(name);
    clearIdle();
    set({ status: "busy", inFlight: st.inFlight + 1 });
    let done = false;
    return () => {
      if (done) return;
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

  async function stop(_name: string, reason: string, opts?: { byUser?: boolean }): Promise<void> {
    clearIdle();
    if (child) {
      const c = child;
      stopping = true;
      try {
        await deps.killChild(c);
      } finally {
        stopping = false;
        child = null;
      }
    }
    set({
      status: "off",
      reason: opts?.byUser ? "stopped by the user" : reason,
      pid: null,
      inFlight: 0,
      blocked: opts?.byUser ? _name : st.blocked,
    });
  }

  async function start(name: string): Promise<void> {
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

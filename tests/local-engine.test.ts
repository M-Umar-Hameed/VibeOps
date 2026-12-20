import { EventEmitter } from "node:events";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createEngineManager, type EngineChild, type EngineDeps } from "../src/local-llm/engine.js";
import { withSetting, withSettings } from "./helpers/settings.js";

function makeFakeDeps() {
  const child: EngineChild & EventEmitter = Object.assign(new EventEmitter(), { pid: 4242 });
  const child2: EngineChild & EventEmitter = Object.assign(new EventEmitter(), { pid: 4243 });
  let spawnCount = 0;
  const deps: EngineDeps = {
    runGate: vi.fn().mockResolvedValue({ ok: true, args: [], env: {}, message: "ok" }),
    spawnServer: vi.fn(() => {
      spawnCount++;
      if (spawnCount === 1) return child;
      if (spawnCount === 2) return child2;
      return Object.assign(new EventEmitter(), { pid: 4242 + spawnCount - 1 });
    }),
    waitHealthy: vi.fn().mockResolvedValue(undefined),
    killChild: vi.fn(async (c) => {
      (c as EventEmitter).emit("exit", null);
    }),
    logTail: vi.fn(() => ""),
    onChange: vi.fn(),
  };
  return { child, child2, deps };
}

const Q_SETTINGS = {
  "local-engine.q": JSON.stringify({ modelPath: "F:/m.gguf", idleMinutes: 15 }),
  "local-engine-port": "8090",
};

const Q_R_SETTINGS = {
  ...Q_SETTINGS,
  "local-engine.r": JSON.stringify({ modelPath: "F:/m2.gguf", idleMinutes: 15 }),
};

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

it("two concurrent acquires run the gate and spawn once", async () => {
  await withSettings(Q_SETTINGS, async () => {
    const { deps } = makeFakeDeps();
    const m = createEngineManager(deps);
    const [r1, r2] = await Promise.all([m.acquire("q"), m.acquire("q")]);
    expect(deps.runGate).toHaveBeenCalledTimes(1);
    expect(deps.spawnServer).toHaveBeenCalledTimes(1);
    expect(m.state()).toMatchObject({ lane: "q", status: "busy", inFlight: 2 });
    r1();
    r2();
    expect(m.state()).toMatchObject({ status: "ready", inFlight: 0 });
  });
});

it("release is idempotent", async () => {
  await withSettings(Q_SETTINGS, async () => {
    const { deps } = makeFakeDeps();
    const m = createEngineManager(deps);
    const r = await m.acquire("q");
    r();
    r();
    expect(m.state().inFlight).toBe(0);
  });
});

it("unloads after idleMinutes without requests", async () => {
  await withSettings(Q_SETTINGS, async () => {
    const { deps } = makeFakeDeps();
    const m = createEngineManager(deps);
    (await m.acquire("q"))();
    await vi.advanceTimersByTimeAsync(15 * 60000);
    expect(m.state()).toMatchObject({ status: "off", reason: "idle" });
    expect(deps.killChild).toHaveBeenCalledTimes(1);
  });
});

it("a request before the idle deadline resets the timer", async () => {
  await withSettings(Q_SETTINGS, async () => {
    const { deps } = makeFakeDeps();
    const m = createEngineManager(deps);
    (await m.acquire("q"))();
    await vi.advanceTimersByTimeAsync(14 * 60000);
    (await m.acquire("q"))();
    await vi.advanceTimersByTimeAsync(14 * 60000);
    expect(m.state().status).toBe("ready");
  });
});

it("gate refusal throws gate_failed and leaves the engine off with the gate message", async () => {
  await withSettings(Q_SETTINGS, async () => {
    const { deps } = makeFakeDeps();
    const m = createEngineManager(deps);
    vi.mocked(deps.runGate).mockResolvedValueOnce({ ok: false, message: "too little VRAM" });
    await expect(m.acquire("q")).rejects.toMatchObject({ code: "gate_failed", message: "too little VRAM" });
    expect(m.state()).toMatchObject({ status: "off", reason: "too little VRAM" });
  });
});

it("user stop blocks acquire until start", async () => {
  await withSettings(Q_SETTINGS, async () => {
    const { deps } = makeFakeDeps();
    const m = createEngineManager(deps);
    await m.acquire("q");
    await m.stop("q", "stopped by the user", { byUser: true });
    await expect(m.acquire("q")).rejects.toMatchObject({ code: "stopped_by_user" });
    await m.start("q");
    expect(m.state()).toMatchObject({ status: "ready", blocked: null });
  });
});

it("release after user stop leaves the engine off and next start respawns", async () => {
  await withSettings(Q_SETTINGS, async () => {
    const { deps } = makeFakeDeps();
    const m = createEngineManager(deps);
    const release = await m.acquire("q");
    await m.stop("q", "stopped by the user", { byUser: true });
    release();
    expect(m.state()).toMatchObject({ status: "off", inFlight: 0, blocked: "q" });
    await m.start("q");
    expect(deps.spawnServer).toHaveBeenCalledTimes(2);
    expect(m.state()).toMatchObject({ status: "ready", inFlight: 0, blocked: null });
  });
});

it("a lane without engine settings throws start_failed", async () => {
  await withSetting("local-engine.nolane", "", async () => {
    const { deps } = makeFakeDeps();
    const m = createEngineManager(deps);
    await expect(m.acquire("nolane")).rejects.toMatchObject({ code: "start_failed" });
  });
});

it("onChange sees loading then ready", async () => {
  await withSettings(Q_SETTINGS, async () => {
    const { deps } = makeFakeDeps();
    const m = createEngineManager(deps);
    (await m.acquire("q"))();
    expect(vi.mocked(deps.onChange).mock.calls.map((c) => c[0].status)).toEqual(
      expect.arrayContaining(["loading", "busy", "ready"]),
    );
  });
});

it("an unexpected exit sets off with reason crashed and the log tail", async () => {
  await withSettings(Q_SETTINGS, async () => {
    const { child, deps } = makeFakeDeps();
    const m = createEngineManager(deps);
    vi.mocked(deps.logTail).mockReturnValue("CUDA error: out of memory");
    await m.acquire("q");
    child.emit("exit", 1);
    expect(m.state()).toMatchObject({ status: "off", reason: "crashed: CUDA error: out of memory", inFlight: 0 });
  });
});

it("the next request after one crash restarts the engine", async () => {
  await withSettings(Q_SETTINGS, async () => {
    const { child, deps } = makeFakeDeps();
    const m = createEngineManager(deps);
    await m.acquire("q");
    child.emit("exit", 1);
    await m.acquire("q");
    expect(deps.spawnServer).toHaveBeenCalledTimes(2);
  });
});

it("a second crash within 10 minutes blocks the lane with crashed_twice", async () => {
  await withSettings(Q_SETTINGS, async () => {
    const { child, child2, deps } = makeFakeDeps();
    const m = createEngineManager(deps);
    await m.acquire("q");
    child.emit("exit", 1);
    await m.acquire("q");
    await vi.advanceTimersByTimeAsync(5 * 60000);
    child2.emit("exit", 1);
    await expect(m.acquire("q")).rejects.toMatchObject({ code: "crashed_twice" });
    await m.start("q");
    expect(m.state().status).toBe("ready");
  });
});

it("a second crash after 10 minutes restarts again", async () => {
  await withSettings(Q_SETTINGS, async () => {
    const { child, child2, deps } = makeFakeDeps();
    const m = createEngineManager(deps);
    await m.acquire("q");
    child.emit("exit", 1);
    await m.acquire("q");
    await vi.advanceTimersByTimeAsync(11 * 60000);
    child2.emit("exit", 1);
    await expect(m.acquire("q")).resolves.toBeTypeOf("function");
  });
});

it("a request for another lane waits until the running lane has no request in flight", async () => {
  await withSettings(Q_R_SETTINGS, async () => {
    const { deps } = makeFakeDeps();
    const m = createEngineManager(deps);
    const rq = await m.acquire("q");
    let gotR = false;
    const pr = m.acquire("r").then((rel) => {
      gotR = true;
      return rel;
    });
    await vi.advanceTimersByTimeAsync(5000);
    expect(gotR).toBe(false);
    expect(deps.killChild).not.toHaveBeenCalled();
    rq();
    await pr;
    expect(m.state()).toMatchObject({ lane: "r", status: "busy" });
    expect(deps.killChild).toHaveBeenCalledTimes(1);
  });
});

it("waitHealthy failure throws start_failed and kills the child", async () => {
  await withSettings(Q_SETTINGS, async () => {
    const { deps } = makeFakeDeps();
    const m = createEngineManager(deps);
    vi.mocked(deps.waitHealthy).mockRejectedValueOnce(new Error("timed out after 300000 ms"));
    await expect(m.acquire("q")).rejects.toMatchObject({ code: "start_failed" });
    expect(deps.killChild).toHaveBeenCalled();
    expect(m.state().status).toBe("off");
  });
});

import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createEngineManager, type EngineChild, type EngineDeps } from "../src/local-llm/engine.js";
import { withSetting, withSettings } from "./helpers/settings.js";

function makeFakeDeps() {
  const child: EngineChild & EventEmitter = Object.assign(new EventEmitter(), { pid: 4242 });
  const child2: EngineChild & EventEmitter = Object.assign(new EventEmitter(), { pid: 4243 });
  let spawnCount = 0;
  const deps: EngineDeps = {
    runGate: vi.fn().mockResolvedValue({ ok: true, args: [], env: {}, message: "ok" }),
    clearStale: vi.fn(async () => {}),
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

it("a lane with its own program starts that program and skips the check of the built-in engine", async () => {
  const program = join(tmpdir(), "own", "llama-server.exe");
  await withSettings({ ...Q_SETTINGS, "local-engine.own": JSON.stringify({ modelPath: "F:/d.gguf", program, args: ["-c", "8192"] }) }, async () => {
    const { deps } = makeFakeDeps();
    const m = createEngineManager(deps);
    (await m.acquire("own"))();
    expect(deps.clearStale).toHaveBeenCalledTimes(1);
    expect(deps.runGate).not.toHaveBeenCalled();
    const [args, , , exe] = vi.mocked(deps.spawnServer).mock.calls[0];
    expect(exe).toBe(program);
    expect(args.slice(0, 4)).toEqual(["-c", "8192", "-m", "F:/d.gguf"]);
  });
});

it("a lane without a program calls clearStale once before runGate", async () => {
  await withSettings(Q_SETTINGS, async () => {
    const { deps } = makeFakeDeps();
    const m = createEngineManager(deps);
    (await m.acquire("q"))();
    expect(deps.clearStale).toHaveBeenCalledTimes(1);
    expect(deps.runGate).toHaveBeenCalledTimes(1);
    const clearOrder = vi.mocked(deps.clearStale).mock.invocationCallOrder[0];
    const gateOrder = vi.mocked(deps.runGate).mock.invocationCallOrder[0];
    expect(clearOrder).toBeLessThan(gateOrder);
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

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

it("a user stop while the gate runs cancels the start and keeps the stop reason", async () => {
  await withSettings(Q_SETTINGS, async () => {
    const { deps } = makeFakeDeps();
    const gate = deferred<{ ok: true; args: string[]; env: Record<string, string>; message: string }>();
    vi.mocked(deps.runGate).mockReturnValueOnce(gate.promise);
    const m = createEngineManager(deps);
    const p = m.acquire("q");
    const settled = p.catch((e) => e);
    await vi.waitFor(() => expect(deps.runGate).toHaveBeenCalled());
    await m.stop("q", "stopped by the user", { byUser: true });
    gate.resolve({ ok: true, args: [], env: {}, message: "ok" });
    expect(await settled).toMatchObject({ code: "stopped_by_user" });
    expect(deps.spawnServer).not.toHaveBeenCalled();
    expect(m.state()).toMatchObject({ status: "off", reason: "stopped by the user", blocked: "q" });
  });
});

it("a user stop while waiting for health kills the child and does not end Ready", async () => {
  await withSettings(Q_SETTINGS, async () => {
    const { deps } = makeFakeDeps();
    const health = deferred<void>();
    vi.mocked(deps.waitHealthy).mockReturnValueOnce(health.promise);
    const m = createEngineManager(deps);
    const settled = m.acquire("q").catch((e) => e);
    await vi.waitFor(() => expect(deps.spawnServer).toHaveBeenCalled());
    await m.stop("q", "stopped by the user", { byUser: true });
    health.resolve();
    expect(await settled).toMatchObject({ code: "stopped_by_user" });
    expect(deps.killChild).toHaveBeenCalledTimes(1);
    expect(m.state()).toMatchObject({ status: "off", reason: "stopped by the user" });
  });
});

it("a health failure after a user stop keeps the stop reason", async () => {
  await withSettings(Q_SETTINGS, async () => {
    const { deps } = makeFakeDeps();
    const health = deferred<void>();
    vi.mocked(deps.waitHealthy).mockReturnValueOnce(health.promise);
    const m = createEngineManager(deps);
    const settled = m.acquire("q").catch((e) => e);
    await vi.waitFor(() => expect(deps.spawnServer).toHaveBeenCalled());
    await m.stop("q", "stopped by the user", { byUser: true });
    health.reject(new Error("server exited with code null"));
    expect(await settled).toMatchObject({ code: "stopped_by_user" });
    expect(m.state()).toMatchObject({ status: "off", reason: "stopped by the user" });
  });
});

it("a request arriving while stop awaits the kill starts a fresh engine", async () => {
  await withSettings(Q_SETTINGS, async () => {
    const { deps } = makeFakeDeps();
    const m = createEngineManager(deps);
    (await m.acquire("q"))();
    const kill = deferred<void>();
    vi.mocked(deps.killChild).mockImplementationOnce(async (c) => {
      await kill.promise;
      (c as EventEmitter).emit("exit", null);
    });
    const stopping = m.stop("q", "idle");
    const next = m.acquire("q");
    await vi.advanceTimersByTimeAsync(10);
    expect(deps.spawnServer).toHaveBeenCalledTimes(1);
    kill.resolve();
    await stopping;
    const release = await next;
    expect(deps.spawnServer).toHaveBeenCalledTimes(2);
    release();
    expect(m.state()).toMatchObject({ lane: "q", status: "ready", pid: 4243 });
  });
});

it("stopping a lane that is not running does not kill the running lane", async () => {
  await withSettings(Q_R_SETTINGS, async () => {
    const { deps } = makeFakeDeps();
    const m = createEngineManager(deps);
    (await m.acquire("q"))();
    await m.stop("r", "stopped by the user", { byUser: true });
    expect(deps.killChild).not.toHaveBeenCalled();
    expect(m.state()).toMatchObject({ lane: "q", status: "ready", blocked: "r" });
    await expect(m.acquire("r")).rejects.toMatchObject({ code: "stopped_by_user" });
  });
});

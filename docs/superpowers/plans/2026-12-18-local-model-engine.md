# Local Model Engine (VibeOps side) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** VibeOps starts a bundled llama-server for an engine-managed local lane when work needs it, unloads it when idle, and shows and controls it on the lane card.

**Architecture:** One engine manager module (`src/local-llm/engine.ts`) owns a single child llama-server process and its state machine. The `/local-llm/:agent/v1/messages` proxy acquires the engine before the upstream fetch and releases it when the response ends. Model-specific serve flags come from the engine's own gate (`gate.mjs --auto --json`, built in the titan-moe plan), so VibeOps holds no model knowledge. New routes plus an `engine.changed` SSE event drive the lane card.

**Tech Stack:** TypeScript, Node child_process, Hono, vitest, React + react-query (app/).

**Spec:** `docs/superpowers/specs/2026-12-15-local-model-engine-design.md` (approved by the owner 2026-12-18).

**Scope:** This is plan 1 of 3. Plan 2 (titan-moe repo) builds the general gate and its `--auto --json` contract. Plan 3 bundles the engine into the desktop installer and adds the Windows job object. Unit and route tests here use a fake gate and a fake llama-server, so plan 1 can land first; the real-machine task (Task 8) needs plan 2 Task 1.

## Global Constraints

- Settings key per lane: `local-engine.<name>` = JSON `{ "modelPath": string, "idleMinutes": number, "args"?: string[] }`. A lane is engine-managed when this setting exists.
- Engine port setting `local-engine-port`, default `8090`. Stale PID setting `local-engine-pid`. (Hyphenated so they cannot collide with a lane named `port` or `pid`.)
- Engine directory: `process.env.VIBEOPS_ENGINE_DIR`, else `<dir of server.mjs>/../engine/win-x64`. Layout: `<engineDir>/gate.mjs`, `<engineDir>/bin/llama-server.exe`, `<engineDir>/bin/test-backend-ops.exe` (the titan-moe `standalone` layout, so a source checkout uses `VIBEOPS_ENGINE_DIR=F:\ai-models\titan-moe\standalone`).
- Gate contract (provided by plan 2): `node <engineDir>/gate.mjs --auto --json -m <modelPath>` with env `TITAN_TBO=<engineDir>/bin/test-backend-ops.exe`. The last stdout line is JSON: `{"ok":true,"args":[...],"env":{...},"message":"..."}` (exit 0) or `{"ok":false,"message":"..."}` (exit 1).
- Server command: `<engineDir>/bin/llama-server.exe -m <modelPath> --alias <name> --host 127.0.0.1 --port <port> --parallel 1 --jinja` followed by `lane.args ?? gate.args`; child env = `process.env` plus `gate.env`.
- Health: GET `http://127.0.0.1:<port>/health` every 1000 ms until HTTP 200; start timeout 5 min (300000 ms); fail early if the child exits.
- Idle default 15 min. Crash policy: after a crash, the next request restarts once; a second crash within 10 min (600000 ms) of the first blocks the lane until the user presses Start.
- Unavailable-engine responses use HTTP 400 `invalid_request_error` (Claude Code retries 408/409/429/5xx, and the spec requires fail fast), message `local model <name> unavailable: <reason>`.
- Run cause for user stop: `local_model_stopped`.
- Engine log: `~/.vibeops/logs/engine-<name>.log` (`VIBEOPS_HOME` overrides `~/.vibeops`), truncated per start; crash reason carries its last 5 lines.
- No new dependencies. No emojis. ASCII only. UI work follows `docs/UI_GUIDELINES.md`.

## Review Focus

1. Streaming response ends, or the client aborts mid-stream: the engine must leave Busy and the idle timer must start (release exactly once). Test in Task 5.
2. Two requests arrive while the engine is Off: one gate run and one spawn, both requests wait for the same start. Test in Task 2.
3. A request for lane B while lane A has a request in flight: A is not killed mid-stream; B waits until A's in-flight count is 0. Test in Task 3.
4. VibeOps restarts while a llama-server from the previous process still holds the port: the stale PID is killed only if that PID is still a llama-server process. Test in Task 4.
5. Removing an engine-managed lane while its engine runs: the engine stops and the setting is deleted. Test in Task 6.

---

### Task 1: Engine config, gate runner, serve args

**Files:**
- Create: `src/local-llm/engine-config.ts`
- Test: `tests/local-engine-config.test.ts`

**Interfaces:**
- Produces:
  - `type EngineLane = { modelPath: string; idleMinutes: number; args?: string[] }`
  - `type GateResult = { ok: true; args: string[]; env: Record<string, string>; message: string } | { ok: false; message: string }`
  - `readEngineLane(name: string): Promise<EngineLane | null>` (null when the setting is missing or not valid JSON with a string modelPath)
  - `enginePort(): Promise<number>` (setting `local-engine-port`, default 8090)
  - `engineDir(): string`
  - `runGate(dir: string, modelPath: string): Promise<GateResult>` (spawns `process.execPath` with the gate; non-JSON or missing output gives `{ ok: false, message: "gate produced no result: <last stderr line>" }`)
  - `buildServeArgs(name: string, lane: EngineLane, gate: { args: string[] }, port: number): string[]`
  - `engineLogPath(name: string): string`

- [ ] **Step 1: Write the failing tests**

```ts
it("readEngineLane parses the setting and defaults idleMinutes to 15", async () => {
  await withSetting("local-engine.q", JSON.stringify({ modelPath: "F:/m.gguf" }), async () => {
    expect(await readEngineLane("q")).toEqual({ modelPath: "F:/m.gguf", idleMinutes: 15 });
  });
});
it("readEngineLane returns null for a missing or broken setting", async () => {
  expect(await readEngineLane("none")).toBeNull();
  await withSetting("local-engine.bad", "{not json", async () => expect(await readEngineLane("bad")).toBeNull());
});
it("enginePort defaults to 8090", async () => expect(await enginePort()).toBe(8090));
it("runGate returns the last JSON line of a passing gate", async () => {
  // fake gate: writes to a temp dir a gate.mjs that prints "noise" then the JSON line, exit 0
  expect(await runGate(dir, "F:/m.gguf")).toEqual({ ok: true, args: ["-c", "65536"], env: { LLAMA_MTP_DRAFT_VOCAB: "131072" }, message: "ok" });
});
it("runGate reports a refusing gate", async () => {
  // fake gate prints {"ok":false,"message":"too little VRAM"} and exits 1
  expect(await runGate(dir, "F:/m.gguf")).toEqual({ ok: false, message: "too little VRAM" });
});
it("runGate reports a gate that prints no JSON", async () => {
  // fake gate writes "boom" to stderr and exits 2
  expect(await runGate(dir, "F:/m.gguf")).toEqual({ ok: false, message: "gate produced no result: boom" });
});
it("buildServeArgs puts fixed args first and lane args override gate args", () => {
  const base = ["-m", "F:/m.gguf", "--alias", "q", "--host", "127.0.0.1", "--port", "8090", "--parallel", "1", "--jinja"];
  expect(buildServeArgs("q", { modelPath: "F:/m.gguf", idleMinutes: 15 }, { args: ["-c", "65536"] }, 8090)).toEqual([...base, "-c", "65536"]);
  expect(buildServeArgs("q", { modelPath: "F:/m.gguf", idleMinutes: 15, args: ["-c", "8192"] }, { args: ["-c", "65536"] }, 8090)).toEqual([...base, "-c", "8192"]);
});
```

- [ ] **Step 2: Run to verify failure:** `npx vitest run tests/local-engine-config.test.ts`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement `src/local-llm/engine-config.ts`** with the signatures above. Use `getSetting` from `src/services/settings.ts`. `engineDir()` resolves the bundled path from `fileURLToPath(import.meta.url)`. The gate gets `TITAN_TBO` in its env.
- [ ] **Step 4: Run to verify pass:** the same command. Expected: PASS.
- [ ] **Step 5: Commit:** `git add src/local-llm/engine-config.ts tests/local-engine-config.test.ts && git commit -m "local-llm: engine settings, gate runner and serve args"`

### Task 2: Engine manager core (start, acquire, idle, stop)

**Files:**
- Create: `src/local-llm/engine.ts`
- Test: `tests/local-engine.test.ts`

**Interfaces:**
- Consumes: Task 1 (`readEngineLane`, `enginePort`, `engineDir`, `buildServeArgs`, `GateResult`).
- Produces:
  - `type EngineStatus = "off" | "loading" | "ready" | "busy"`
  - `type EngineState = { lane: string | null; status: EngineStatus; since: number; reason: string | null; pid: number | null; inFlight: number; blocked: string | null }` (`blocked` is the lane blocked by user stop or repeated crash, null otherwise)
  - `class EngineUnavailable extends Error { code: "stopped_by_user" | "gate_failed" | "crashed_twice" | "start_failed" }`
  - `type EngineChild = { pid?: number; on(event: "exit", cb: (code: number | null) => void): unknown }`
  - `type EngineDeps = { runGate(modelPath: string): Promise<GateResult>; spawnServer(args: string[], env: Record<string, string>, logPath: string): EngineChild; waitHealthy(port: number, child: EngineChild, timeoutMs: number): Promise<void>; killChild(child: EngineChild): Promise<void>; logTail(logPath: string): string; onChange(state: EngineState): void }`
  - `createEngineManager(deps: EngineDeps): { acquire(name: string): Promise<() => void>; stop(name: string, reason: string, opts?: { byUser?: boolean }): Promise<void>; start(name: string): Promise<void>; state(): EngineState }`
  - Semantics: `acquire` throws `EngineUnavailable` or resolves to a `release` function. While inFlight > 0 the status is busy; at 0 it is ready and the idle timer (`idleMinutes * 60000`) starts; any acquire clears the timer. Concurrent acquires share one start promise. `start(name)` clears `blocked` for that lane and starts the engine without a request. `stop(..., { byUser: true })` sets `blocked = name` with reason "stopped by the user". Every state change calls `deps.onChange`.

- [ ] **Step 1: Write the failing tests** (fake deps: `runGate` resolves `{ ok: true, args: [], env: {}, message: "ok" }`; `spawnServer` returns an EventEmitter with pid 4242; `waitHealthy` resolves; `killChild` emits exit; use `vi.useFakeTimers()`; set `local-engine.q` with idleMinutes 15 via `withSetting`)

```ts
it("two concurrent acquires run the gate and spawn once", async () => {
  const [r1, r2] = await Promise.all([m.acquire("q"), m.acquire("q")]);
  expect(deps.runGate).toHaveBeenCalledTimes(1);
  expect(deps.spawnServer).toHaveBeenCalledTimes(1);
  expect(m.state()).toMatchObject({ lane: "q", status: "busy", inFlight: 2 });
  r1(); r2();
  expect(m.state()).toMatchObject({ status: "ready", inFlight: 0 });
});
it("release is idempotent", async () => {
  const r = await m.acquire("q"); r(); r();
  expect(m.state().inFlight).toBe(0);
});
it("unloads after idleMinutes without requests", async () => {
  (await m.acquire("q"))();
  await vi.advanceTimersByTimeAsync(15 * 60000);
  expect(m.state()).toMatchObject({ status: "off", reason: "idle" });
  expect(deps.killChild).toHaveBeenCalledTimes(1);
});
it("a request before the idle deadline resets the timer", async () => {
  (await m.acquire("q"))();
  await vi.advanceTimersByTimeAsync(14 * 60000);
  (await m.acquire("q"))();
  await vi.advanceTimersByTimeAsync(14 * 60000);
  expect(m.state().status).toBe("ready");
});
it("gate refusal throws gate_failed and leaves the engine off with the gate message", async () => {
  deps.runGate.mockResolvedValueOnce({ ok: false, message: "too little VRAM" });
  await expect(m.acquire("q")).rejects.toMatchObject({ code: "gate_failed", message: "too little VRAM" });
  expect(m.state()).toMatchObject({ status: "off", reason: "too little VRAM" });
});
it("user stop blocks acquire until start", async () => {
  await m.acquire("q");
  await m.stop("q", "stopped by the user", { byUser: true });
  await expect(m.acquire("q")).rejects.toMatchObject({ code: "stopped_by_user" });
  await m.start("q");
  expect(m.state()).toMatchObject({ status: "ready", blocked: null });
});
it("a lane without engine settings throws start_failed", async () => {
  await expect(m.acquire("nolane")).rejects.toMatchObject({ code: "start_failed" });
});
it("onChange sees loading then ready", async () => {
  (await m.acquire("q"))();
  expect(deps.onChange.mock.calls.map((c) => c[0].status)).toEqual(expect.arrayContaining(["loading", "busy", "ready"]));
});
```

- [ ] **Step 2: Run to verify failure:** `npx vitest run tests/local-engine.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement `createEngineManager` in `src/local-llm/engine.ts`.** One module-level state object per manager; a pending start promise shared by concurrent callers; a `stopping` flag so an exit during `stop` is not treated as a crash. Mark the single-engine choice: `// ponytail: one engine at a time, no pool; add a pool only if several local models must stay loaded`.
- [ ] **Step 4: Run to verify pass.** Expected: PASS.
- [ ] **Step 5: Commit:** `git commit -m "local-llm: engine manager start, acquire, idle unload, stop"`

### Task 3: Engine manager crash policy and lane swap

**Files:**
- Modify: `src/local-llm/engine.ts`
- Test: `tests/local-engine.test.ts` (same fakes as Task 2)

**Interfaces:**
- Consumes/produces: the Task 2 interface, unchanged.

- [ ] **Step 1: Write the failing tests**

```ts
it("an unexpected exit sets off with reason crashed and the log tail", async () => {
  deps.logTail.mockReturnValue("CUDA error: out of memory");
  await m.acquire("q");
  child.emit("exit", 1);
  expect(m.state()).toMatchObject({ status: "off", reason: "crashed: CUDA error: out of memory", inFlight: 0 });
});
it("the next request after one crash restarts the engine", async () => {
  await m.acquire("q"); child.emit("exit", 1);
  await m.acquire("q");
  expect(deps.spawnServer).toHaveBeenCalledTimes(2);
});
it("a second crash within 10 minutes blocks the lane with crashed_twice", async () => {
  await m.acquire("q"); child.emit("exit", 1);
  await m.acquire("q"); await vi.advanceTimersByTimeAsync(5 * 60000); child2.emit("exit", 1);
  await expect(m.acquire("q")).rejects.toMatchObject({ code: "crashed_twice" });
  await m.start("q");
  expect(m.state().status).toBe("ready");
});
it("a second crash after 10 minutes restarts again", async () => {
  await m.acquire("q"); child.emit("exit", 1);
  await m.acquire("q"); await vi.advanceTimersByTimeAsync(11 * 60000); child2.emit("exit", 1);
  await expect(m.acquire("q")).resolves.toBeTypeOf("function");
});
it("a request for another lane waits until the running lane has no request in flight", async () => {
  // settings for lanes q and r
  const rq = await m.acquire("q");
  let gotR = false;
  const pr = m.acquire("r").then((rel) => { gotR = true; return rel; });
  await vi.advanceTimersByTimeAsync(5000);
  expect(gotR).toBe(false);
  expect(deps.killChild).not.toHaveBeenCalled();
  rq();
  await pr;
  expect(m.state()).toMatchObject({ lane: "r", status: "busy" });
  expect(deps.killChild).toHaveBeenCalledTimes(1);
});
it("waitHealthy failure throws start_failed and kills the child", async () => {
  deps.waitHealthy.mockRejectedValueOnce(new Error("timed out after 300000 ms"));
  await expect(m.acquire("q")).rejects.toMatchObject({ code: "start_failed" });
  expect(deps.killChild).toHaveBeenCalled();
  expect(m.state().status).toBe("off");
});
```

- [ ] **Step 2: Run to verify failure.** Expected: the new tests FAIL.
- [ ] **Step 3: Implement.** Record `lastCrashAt`; a crash within 600000 ms of the previous one sets `blocked`. The swap waits for `inFlight === 0` on the running lane by polling every 250 ms. Requests for the running lane keep entering while the swap waits; that is the spec's "current lane keeps priority" rule.
- [ ] **Step 4: Run to verify pass:** `npx vitest run tests/local-engine.test.ts`. Expected: all PASS.
- [ ] **Step 5: Commit:** `git commit -m "local-llm: engine crash policy and lane swap at a quiet point"`

### Task 4: Real deps, singleton, stale PID, shutdown hook

**Files:**
- Create: `src/local-llm/engine-process.ts`
- Modify: `src/local-llm/engine.ts` (export the singleton), `src/api/server.ts` (`beforeClose` around line 134)
- Test: `tests/local-engine-process.test.ts`

**Interfaces:**
- Consumes: `killTree`, `killPidTree` from `src/relay/invoke.ts`; `emitEvent` from `src/api/events.ts` (type added in Task 6, so emit through `onChange` here and wire the event in Task 6); Task 1 and Task 2.
- Produces:
  - `spawnServer(args, env, logPath): ChildProcess` (`windowsHide: true`, stdout and stderr to the log file opened with flag `"w"`; creates the log dir)
  - `waitHealthy(port: number, child: EngineChild, timeoutMs: number): Promise<void>`
  - `logTail(logPath: string, lines = 5): string`
  - `killStaleEngine(): Promise<boolean>` (reads `local-engine-pid`; kills only when `tasklist /FI "PID eq <pid>" /NH` output contains `llama-server.exe`; deletes the setting either way)
  - `export const engine = createEngineManager(realDeps)` in engine.ts; `spawnServer` writes `local-engine-pid` after spawn.
  - `stopEngine(): Promise<void>` (stops whatever runs, reason "server shutdown")

- [ ] **Step 1: Write the failing tests**

```ts
it("waitHealthy resolves once /health answers 200", async () => {
  // stub http server: /health returns 503 twice, then 200
  await expect(waitHealthy(port, fakeChild, 10000)).resolves.toBeUndefined();
});
it("waitHealthy rejects when the child exits first", async () => {
  const p = waitHealthy(closedPort, fakeChild, 10000);
  fakeChild.emit("exit", 1);
  await expect(p).rejects.toThrow(/exited/);
});
it("waitHealthy rejects after the timeout", async () => {
  await expect(waitHealthy(closedPort, fakeChild, 1500)).rejects.toThrow(/timed out/);
});
it("spawnServer starts a fake llama-server whose output lands in the log", async () => {
  // fake server script: node -e that prints "listening" then serves /health 200 on the given port
  const child = spawnServer([...], {}, logPath);
  await waitHealthy(port, child, 10000);
  expect(readFileSync(logPath, "utf8")).toContain("listening");
  await killTree(child);
});
it("killStaleEngine leaves a live PID alone when it is not llama-server", async () => {
  await withSetting("local-engine-pid", String(process.pid), async () => {
    expect(await killStaleEngine()).toBe(false);
  });
});
it("logTail returns the last 5 lines", () => {
  // file with lines 1..8
  expect(logTail(path)).toBe("4\n5\n6\n7\n8");
});
```

- [ ] **Step 2: Run to verify failure:** `npx vitest run tests/local-engine-process.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `engine-process.ts`, the singleton in `engine.ts` (it calls `killStaleEngine()` before the first spawn), and `await stopEngine()` first in `beforeClose` in `src/api/server.ts`. `spawnServer` takes the executable from `join(engineDir(), "bin", "llama-server.exe")`; allow `VIBEOPS_ENGINE_EXE` to override it so the test can run a node script (`ponytail: test seam, remove if plan 3 adds a fake engine dir`).
- [ ] **Step 4: Run to verify pass.** Also run `npx vitest run tests/shutdown.test.ts tests/system-shutdown.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit:** `git commit -m "local-llm: engine process spawn, health wait, stale pid cleanup, stop on shutdown"`

### Task 5: Proxy hook in the messages route

**Files:**
- Modify: `src/local-llm/adapter.ts` (the `app.post("/local-llm/:agent/v1/messages", ...)` handler, around line 170)
- Test: `tests/local-llm-adapter.test.ts` (add a `describe("engine-managed lane")`)

**Interfaces:**
- Consumes: `engine` singleton and `EngineUnavailable` (Tasks 2-4), `readEngineLane` (Task 1), `anthropicError` in adapter.ts.
- Produces: no new exports.

- [ ] **Step 1: Write the failing tests** (`vi.mock("../src/local-llm/engine.js")` with a fake `engine.acquire` that returns a spy release; stub upstream as in the existing adapter tests; `withSetting("local-engine.<lane>", ...)`)

```ts
it("acquires the engine before the upstream call and releases after a non-streaming reply", async () => {
  const res = await post(lane, { stream: false, ... });
  expect(res.status).toBe(200);
  expect(acquire).toHaveBeenCalledWith(lane);
  expect(release).toHaveBeenCalledTimes(1);
});
it("releases once after a streamed reply finishes", async () => {
  const res = await post(lane, { stream: true, ... });
  await res.text();
  expect(release).toHaveBeenCalledTimes(1);
});
it("releases once when the client aborts mid-stream", async () => {
  // AbortController aborted after the first chunk
  await vi.waitFor(() => expect(release).toHaveBeenCalledTimes(1));
});
it("answers 400 with the reason when the engine is unavailable", async () => {
  acquire.mockRejectedValueOnce(new EngineUnavailable("stopped_by_user", "stopped by the user; press Start on the lane card"));
  const res = await post(lane, {...});
  expect(res.status).toBe(400);
  expect(await res.json()).toEqual({ type: "error", error: { type: "invalid_request_error", message: `local model ${lane} unavailable: stopped by the user; press Start on the lane card` } });
});
it("does not touch the engine for a lane without engine settings", async () => {
  await post(plainLane, {...});
  expect(acquire).not.toHaveBeenCalled();
});
```

- [ ] **Step 2: Run to verify failure:** `npx vitest run tests/local-llm-adapter.test.ts`. Expected: new tests FAIL.
- [ ] **Step 3: Implement.** After `laneKeyGuard` and before the upstream fetch: if `await readEngineLane(name)` is non-null, `release = await engine.acquire(name)`, mapping `EngineUnavailable` to the 400 above. Call `release` exactly once from every exit path: non-streaming return, stream end, stream error, client abort.
- [ ] **Step 4: Run to verify pass:** the full `npx vitest run tests/local-llm-adapter.test.ts tests/local-llm-guardrails.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit:** `git commit -m "local-llm: proxy starts the engine on demand and releases it per request"`

### Task 6: Engine routes, lane registration, event, user stop of runs

**Files:**
- Create: `src/api/engine-routes.ts` (registered in `src/api/app.ts` next to `registerLocalLlmRoutes`)
- Modify: `src/api/events.ts` (`EventType` gets `"engine.changed"`), `src/local-llm/engine.ts` (`onChange` emits it), `src/forge/runs.ts` (`stopRun(id: string, cause?: string)`), `src/forge/run-state.ts` (`Run.stopCause?: string`), `src/forge/run-pipeline.ts` (lines 304 and 317 and any other `setCause(run, "stopped")`: use `run.stopCause ?? "stopped"`), `src/api/forge-routes.ts` (DELETE `/relay/agents/local/:name` around line 953; the POST `/relay/agents/local` body around line 893 moves into an exported function)
- Modify: `src/relay/local-lane.ts` (new `addLocalLane`)
- Test: `tests/local-engine-routes.test.ts`

**Interfaces:**
- Consumes: Tasks 1-5, `runs` from `src/forge/run-state.ts`, `requireAdmin`.
- Produces:
  - `addLocalLane(body: unknown): Promise<{ status: number; body: Record<string, unknown> }>` in `src/relay/local-lane.ts`; the existing POST route becomes a call to it (behaviour unchanged).
  - `GET /local-engine` -> `{ lane, status, since, reason, inFlight, blocked, gpuMiB: number | null }` (`gpuMiB` from `nvidia-smi --query-gpu=memory.used --format=csv,noheader,nounits` only when status is ready or busy; null on any error)
  - `POST /local-engine/lanes` (admin) body `{ path: string, name: string, idleMinutes?: number }`: 400 unless `path` ends in `.gguf` (case-insensitive) and exists as a file; 400 unless `idleMinutes` is an integer 1..1440; calls `addLocalLane({ name, baseUrl: "http://127.0.0.1:<port>/v1", model: name, contextTokens: 65536 })`, then writes `local-engine.<name>`; returns 201 `{ name }`.
  - `POST /local-engine/:name/start` (admin) -> 202 `{ resumeTickets: string[] }` (the ticket ids of runs this server stopped with cause `local_model_stopped`; the list is cleared after it is returned). It calls `engine.start(name)` without awaiting it.
  - `POST /local-engine/:name/stop` (admin) body `{ force?: boolean }`: running runs whose `agents.plan|work|review` equals `name` -> without force 409 `{ activeRuns: string[] }`; with force each gets `stopRun(id, "local_model_stopped")` and its ticket id is remembered. Then `engine.stop(name, "stopped by the user", { byUser: true })`. Returns 200 `{ stoppedRuns: string[] }`.
  - DELETE `/relay/agents/local/:name` also runs `engine.stop(name, "lane removed")` when that lane is running and deletes `local-engine.<name>`.
  - SSE event `engine.changed` with the engine state as payload.

- [ ] **Step 1: Write the failing tests**

```ts
it("POST /local-engine/lanes registers a lane and its engine setting", async () => {
  const res = await admin.post("/local-engine/lanes", { path: ggufFile, name: "q4", idleMinutes: 20 });
  expect(res.status).toBe(201);
  expect(relayConfig().agents.q4.baseUrl).toBe("http://127.0.0.1:8090/v1");
  expect(JSON.parse(await getSetting("local-engine.q4"))).toEqual({ modelPath: ggufFile, idleMinutes: 20 });
});
it("rejects a path that is not an existing .gguf file", async () => {
  expect((await admin.post("/local-engine/lanes", { path: "C:/nope.gguf", name: "x" })).status).toBe(400);
  expect((await admin.post("/local-engine/lanes", { path: txtFile, name: "x" })).status).toBe(400);
});
it("rejects idleMinutes outside 1..1440", async () => {
  expect((await admin.post("/local-engine/lanes", { path: ggufFile, name: "x", idleMinutes: 0 })).status).toBe(400);
});
it("stop without force lists active runs using the lane", async () => {
  // insert a fake running Run into runs with agents.work = "q4"
  const res = await admin.post("/local-engine/q4/stop", {});
  expect(res.status).toBe(409);
  expect(await res.json()).toEqual({ activeRuns: [runId] });
});
it("stop with force stops those runs with cause local_model_stopped and start returns their tickets", async () => {
  await admin.post("/local-engine/q4/stop", { force: true });
  expect(stopRunSpy).toHaveBeenCalledWith(runId, "local_model_stopped");
  const res = await admin.post("/local-engine/q4/start", {});
  expect(res.status).toBe(202);
  expect(await res.json()).toEqual({ resumeTickets: [ticketId] });
});
it("a stopped run settles with the stop cause it was given", async () => {
  // unit-level: run.stopCause = "local_model_stopped"; run.stopped = true; the pipeline check path settles it
  expect(run.cause).toBe("local_model_stopped");
});
it("removing an engine-managed lane stops its engine and deletes the setting", async () => {
  await admin.del("/relay/agents/local/q4");
  expect(engineStop).toHaveBeenCalledWith("q4", "lane removed");
  expect(await getSetting("local-engine.q4")).toBeNull();
});
it("engine state changes go out as engine.changed", async () => {
  // listen on events; trigger the manager onChange
  expect(received).toContainEqual({ type: "engine.changed", payload: expect.objectContaining({ status: "loading" }) });
});
```

- [ ] **Step 2: Run to verify failure:** `npx vitest run tests/local-engine-routes.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** per the Interfaces block. Mock `engine` in the route tests; nothing spawns.
- [ ] **Step 4: Run to verify pass:** `npx vitest run tests/local-engine-routes.test.ts tests/relay-local-lane.test.ts tests/events-sse.test.ts`. Expected: PASS. Then run the full `npm test`. Expected: no new failures.
- [ ] **Step 5: Commit:** `git commit -m "local-engine: routes, lane registration, engine.changed event, stop runs on user stop"`

### Task 7: Lane card UI

**Files:**
- Modify: `app/src/components/settings/LocalModelsCard.tsx`, `app/src/lib/events.ts` (`EventType` and `INVALIDATIONS`: `"engine.changed": [["local-engine"]]`)
- Test: `app/src/components/settings/LocalModelsCard.test.tsx`
- Read first: `docs/UI_GUIDELINES.md`

**Interfaces:**
- Consumes: the Task 6 routes; `api` from `app/src/lib/api.ts`; react-query key `["local-engine"]` for `GET /local-engine`; `GET /settings/local-engine.<name>` to know a lane is engine-managed.
- Produces: UI only.

Copy and behaviour (exact strings):
- Form button "Add model file"; fields "Model file (.gguf path)", "Lane name" (prefilled from the file name: base name without extension, lowercased, characters outside `[a-z0-9_-]` replaced by `-`, cut to 32), "Unload after idle (minutes)" default 15. Server errors show inline under the form.
- Engine-managed lane card: buttons Start, Stop, Check again, Remove (aria-labels "Start <name>", "Stop <name>").
- Status line: "Off", "Off: <reason>", "Loading 0:42" (m:ss from `since`, ticking once per second only while loading), "Ready (GPU 11.9 GB)", "Busy (GPU 11.9 GB)", and after it "unloads after <n> min idle". A lane that is not the engine's current lane shows "Off".
- Stop: on 409, show inline confirm "<n> runs use this model. Stop them?" with "Stop runs and model" and "Cancel"; confirm posts `{ force: true }`.
- After Start, when `resumeTickets` is not empty, show "Resume <n> runs that stopped with the model"; clicking posts `/forge/tickets/<id>/resume` for each and then hides the button.

- [ ] **Step 1: Write the failing tests** (mock `api` as the existing test does)

```tsx
it("prefills the lane name from the model file name", async () => {
  await user.type(screen.getByLabelText("Model file (.gguf path)"), "F:\\m\\Qwen4-35B-A3B.Q3_K.gguf");
  expect(screen.getByLabelText("Lane name")).toHaveValue("qwen4-35b-a3b-q3_k");
});
it("shows Loading with elapsed time while loading", async () => {
  // GET /local-engine -> { lane: "q4", status: "loading", since: now - 42000 }
  expect(await screen.findByText("Loading 0:42")).toBeInTheDocument();
});
it("shows the crash reason when off", async () => {
  // { lane: "q4", status: "off", reason: "crashed: CUDA error" }
  expect(await screen.findByText("Off: crashed: CUDA error")).toBeInTheDocument();
});
it("asks before stopping a model that runs are using", async () => {
  // POST stop -> 409 { activeRuns: ["a", "b"] }
  await user.click(screen.getByRole("button", { name: "Stop q4" }));
  expect(await screen.findByText("2 runs use this model. Stop them?")).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Stop runs and model" }));
  expect(api.post).toHaveBeenLastCalledWith("/local-engine/q4/stop", { force: true });
});
it("offers to resume runs after Start", async () => {
  // POST start -> { resumeTickets: ["t1", "t2"] }
  await user.click(screen.getByRole("button", { name: "Start q4" }));
  await user.click(await screen.findByRole("button", { name: "Resume 2 runs that stopped with the model" }));
  expect(api.post).toHaveBeenCalledWith("/forge/tickets/t1/resume");
  expect(api.post).toHaveBeenCalledWith("/forge/tickets/t2/resume");
});
```

- [ ] **Step 2: Run to verify failure:** `cd app && npx vitest run src/components/settings/LocalModelsCard.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement** per the copy above, following `docs/UI_GUIDELINES.md` and the existing card's patterns.
- [ ] **Step 4: Run to verify pass:** the same command, then `cd app && npx vitest run` and `npx tsc --noEmit`. Expected: PASS, no type errors.
- [ ] **Step 5: Commit:** `git commit -m "app: engine-managed local model lanes on the local models card"`

### Task 8: Real-machine verification (controller, after plan 2 Task 1)

Not a code task. The controller runs these on this PC with `VIBEOPS_ENGINE_DIR=F:\ai-models\titan-moe\standalone`, on a scratch VibeOps server (clear `DATABASE_URL`, `PORT`, `VIBEOPS_HOME` first), and records results with numbers in `docs/phase3-notes.md` of titan-moe:

- [ ] Register `F:\ai-models\qwen4-35b-a3b\Qwen4-35B-A3B-UD-Q3_K_XL-00001-of-00002.gguf`; send a Forge run to the cold lane; record the first-step wait.
- [ ] Idle unload: `nvidia-smi --query-gpu=memory.used` before start, while ready, and after unload (idleMinutes 1 for the test).
- [ ] Stop during a run, then Start and resume: the run settles with cause `local_model_stopped`; the resume button resumes it.
- [ ] Kill llama-server mid-run: card shows "Off: crashed: ..."; the next request restarts once; a second kill within 10 min blocks with the reason.
- [ ] Quit the scratch server while the engine runs: no llama-server process remains (source-checkout path; the desktop path is plan 3).
- [ ] Gate refusal: hold VRAM with a second process (for example a plain llama-server on another port with a 9B model) so the gate refuses; the card and the proxy show the gate message.
- [ ] Port taken: start something on 8090 first; the start fails with "start_failed" and a clear reason, not a hang.
- [ ] 15-ticket replay through the engine-managed lane; compare with titan-qwen4-speed-15 (7/15, 135.4 min).
- [ ] 8-hour soak with requests every 20 minutes (forces unload and reload cycles): no leaked process, no growing memory in the VibeOps server.

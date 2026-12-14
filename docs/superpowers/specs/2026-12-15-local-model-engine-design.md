# Built-in local model engine: design

Status: draft for owner approval, 2026-12-15.

## Intent

Today a VibeOps user who wants a local model as a Forge worker has to build or download llama.cpp, write a serve command, start the server themselves, keep it running, and register a lane that points at it. The owner wants VibeOps to run the model itself: the user brings a GGUF file from wherever they like, registers it once, and VibeOps loads it when work needs it and frees the GPU when it does not.

The first users are the owner and people with old NVIDIA cards (Maxwell / Pascal era, 12 GB class). The engine is the titan-moe build (F:\ai-models\titan-moe): stock llama.cpp pinned at 88405c1af plus seven patches that make Qwen4-35B-A3B usable on a GTX TITAN X (Phase 1/2 reports: docs/G1-report.md and docs/phase2-notes.md in that repo; worst model time 0.0641 / 0.0949 s per token, generation 29-34 tok/s, 15-ticket quality gate passed).

## Goals

- Register a local model by picking a GGUF file; no serve command, no manual server.
- Load on demand: the first Forge step that needs the lane starts the engine and waits for it.
- Unload when idle: after N minutes without requests (default 15, per lane), the engine stops and the GPU and pinned RAM are freed.
- Manual control on the lane card: Start (warm up now), Stop (free the GPU now), and a status line: Off, Loading (with elapsed time), Ready, Busy.
- One local engine at a time. Starting another engine lane stops the running one first.
- A crash of the engine never takes VibeOps down; the next request starts it again.

## Non-goals (for now)

- GPUs other than NVIDIA compute capability 5.x / 6.x; macOS and Linux. Future item.
- Downloading models. The user gets the GGUF themselves.
- Several local models loaded at once.
- Lanes that point at a server the user runs themselves keep working exactly as today; this design only adds engine-managed lanes next to them.

## Anti-goals (a failure even if it technically works)

- VibeOps holding the GPU or 20 GB of memory while the PC is idle.
- A slow model that is silently slow because Windows paged VRAM (the cache-size trap found in Phase 2e).
- An engine crash or hang that leaves a Forge run stuck for the full 30-minute stall window without saying why.

## Approaches considered

- **A. Manual Start/Stop only.** Simple, but work sent to a stopped lane fails and the user must remember to start it.
- **B. Start on demand, unload when idle, plus manual Start/Stop.** Chosen by the owner (2026-12-15). Costs about one minute on the first step after an idle spell.
- **C. Always on while VibeOps runs.** No wait, but holds the GPU and memory all day. Rejected.

How the engine runs (planner's call): a child process of the VibeOps server, not llama.cpp loaded into the Node process. A crash stays contained, stopping it frees all GPU memory, and it matches how the desktop app already runs the server itself.

## Design

### Pieces

1. **Bundled engine.** The desktop installer ships `resources/engine/win-x64/`: llama-server.exe and its DLLs built for CUDA architectures 50;52;60;61, the CUDA runtime DLLs (cudart64_12, cublas64_12, cublasLt64_12), test-backend-ops.exe, and gate.mjs. This is the titan-moe `standalone\bin` output produced by `standalone\dist.cmd`. The tauri bundle config gets one more resource glob. A source checkout finds the engine through `VIBEOPS_ENGINE_DIR` instead.

2. **Engine settings per lane** (DB settings, not relay.json, because relay.json is write-locked while a Forge run is active):
   `local-engine.<name>` = `{ modelPath, idleMinutes, args? }`. A lane is engine-managed when this setting exists. Its relay.json entry is an ordinary local lane whose baseUrl is the engine port.

3. **Engine manager** (new file `src/local-llm/engine.ts`, one module-level state, ponytail: single engine, no pool):
   - `ensureRunning(name)`: if another lane's engine runs, stop it; if this one is Off, run the gate, spawn llama-server on `127.0.0.1:<enginePort>` with the serve arguments (below), poll `/health` until ready (timeout 5 min), set Ready. Concurrent callers await the same start.
   - `stop(name, reason)`: kill the process tree (existing `killTree`), set Off, clear the idle timer.
   - `touch(name)`: called on every proxied request; resets the idle timer; Busy while a request is in flight, Ready otherwise.
   - Child exit while not stopping: set Off with reason "crashed" and the last lines of its log; nothing restarts it until the next request or Start.
   - Shutdown hook in `src/api/shutdown.ts`: stop the engine when the server shuts down.
   - Engine port: a fixed default (8090) stored in settings, so it never collides with a user's own server on 8080.

4. **Proxy hook.** In the `/local-llm/<name>` route (src/local-llm/adapter.ts), before the upstream fetch: if the lane is engine-managed, `await ensureRunning(name)` and `touch(name)`. The first request after idle therefore waits about a minute; Claude Code's own request timeout (10 min) covers that. If the lane was stopped by the user (see Stop), answer 503 with "local model stopped by the user; press Start on the lane card" instead of starting it.

5. **Serve arguments.** Taken from titan-moe `planner/serve-qwen4-35b.cmd` with the model path from settings: `-m <modelPath> --jinja -c 65536 -fa on --parallel 1 -ot "\.ffn_(up|down|gate|gate_up)_(ch|)exps=CUDA_Host" --moe-cache-mib <auto> --moe-cache-cpu-share 0 --cache-ram 2048 -ub 2048 --spec-type draft-mtp --spec-draft-n-max 2 --spec-draft-n-ubatch 512`. The MoE-specific flags apply only when the GGUF is a MoE model (read from the GGUF header by the gate); `--spec-type draft-mtp` only when the model has an MTP head. `args` in settings overrides for other models.

6. **Gate and cache size.** gate.mjs gets an `--auto` mode that prints the largest `--moe-cache-mib` that fits free VRAM with its margin (it already computes this number for its refusal message). A gate failure (wrong card, too little VRAM, kernel self-test failed) sets the lane Off with the gate's message shown on the card, and the proxy returns 503 with the same message.

7. **Stop while a run is active.** The Stop button asks for confirmation when a run is using the lane. Stopping sets a "stopped by user" flag; the proxy then returns 503 instead of auto-starting, the worker fails its step, and the run settles failed with a new cause `local_model_stopped`. Pressing Start clears the flag and offers "Resume N runs that stopped with the model", which calls the existing resume route (resume is manual today; this keeps it manual, one click).

8. **Registration.** The local-models card gets "Add model file": file path, lane name (prefilled from the file name), idle minutes. It creates the lane through the existing `POST /relay/agents/local` with baseUrl `http://127.0.0.1:<enginePort>/v1`, then writes `local-engine.<name>`. Remove also deletes the setting and stops the engine if it runs. The two Claude Code env settings from commit bf06ea1 (stable prompt prefix) come with every new lane already.

9. **Status in the UI.** New routes: `GET /local-engine` (state of the one engine: lane, status, since, GPU MiB, reason), `POST /local-engine/:name/start`, `POST /local-engine/:name/stop`. Status changes go out on the existing `/events` SSE stream as a new `engine.changed` event, so the card updates without polling. While Loading the card shows elapsed seconds from `since`, computed locally once per second only while Loading.

### Sketch of the lane card

```
local-qwen4-35b-a3b   F:\ai-models\qwen4-35b-a3b\...gguf     [Start] [Stop] [Check again] [Remove]
Status: Ready (GPU 11.9 GB)   unloads after 15 min idle
        Off | Loading 0:42 | Ready | Busy | Off: crashed (last log line) | Off: stopped by you
```

### Calls made after the builder check (planner's calls, owner may override)

- **Two engine lanes competing.** Forge can run several runs at once, and plan, work and review can use different lanes. A request for a second engine lane never kills the running engine mid-stream: it waits until the current engine has no request in flight, then the manager swaps models (about a minute). Requests for the current lane keep priority while any are queued, so a swap happens only at a quiet point. No change to Forge scheduling in v1.
- **Stop and repeated crashes fail fast.** Claude Code retries 5xx responses, so the proxy answers a stopped or failed engine with a status it does not retry (a 4xx error with the reason). Stop also stops the Forge runs whose worker uses that lane, through the existing run stop, and sets cause `local_model_stopped`. After a crash the engine restarts at most once per 10 minutes; a second crash in that window returns the non-retryable error with the last log lines until the user presses Start.
- **No leftover llama-server.** The desktop app puts the Node server in a Windows job object with kill-on-close, so llama-server (a child of Node) dies with it even when the app hard-kills the server after 5 s. The engine manager also records the engine PID and kills a stale one on start, for source checkouts that run without the desktop app.

## Testing (owner's standing rules apply)

- Unit: engine manager state machine with a fake child process (start, concurrent ensureRunning, idle unload, crash, stop during request, switch lanes); proxy returns 503 when stopped by user; settings round trip.
- Real: register the Qwen4 GGUF, send a Forge run to a cold lane (measures first-step wait), idle unload frees VRAM (nvidia-smi before/after), Stop during a run then Start and resume, kill llama-server mid-run (crash path), quit VibeOps while the engine runs (no orphan llama-server), a 15-ticket replay through the engine-managed lane.
- Single-user local feature: worst-case per-machine load and an 8-hour soak instead of multi-user load tests.

## Left to the builder

- Exact file split inside `src/local-llm/` and the UI component structure, following existing patterns.
- How the gate reads "is MoE / has MTP" from the GGUF header (llama.cpp's gguf tools or a small reader).
- Log file location for the engine (suggested: `~/.vibeops/logs/engine-<name>.log`, truncated per start).

## Scope decision (owner, 2026-12-15)

v1 supports any GGUF with the safety checks generalised (option 2 of three offered: Qwen4-only, any GGUF with checks, any GGUF without checks). The general gate is built from measurements of the GGUF models already on the owner's PC (dense 1.7B to 12B models of several quant types, plus the Qwen4-35B MoE): a VRAM footprint formula per model (weights, KV cache per context, compute buffer per ubatch, MTP draft context) checked against measured peaks, kernel self-test cases for every quant type and head size those models use, and a token-match check against stock llama.cpp at the same pin so the patches never change another model's output beyond near-ties. Pascal (cc 6.x) stays refused with a clear message until someone runs the self-test on a Pascal card, since none is available here.

## Open points for the owner

- None blocking. Noted: shipping the engine in the installer adds roughly a few hundred MB for every user, including those without an old NVIDIA card (planner's call; the alternative is a separate download on first use, which needs somewhere to host it).

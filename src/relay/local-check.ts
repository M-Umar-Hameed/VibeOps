import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { readEngineLane } from "../local-llm/engine-config.js";
import { engine } from "../local-llm/engine.js";
import { probeContext } from "../local-llm/found.js";
import { resolveCmd, type RelayAgent } from "./config.js";
import { runAgent } from "./dispatch.js";

const execFileAsync = promisify(execFile);

export const MIN_TOK_PER_S = 10;
export const MIN_CONTEXT_TOKENS = 16_384;
export const SERVER_TIMEOUT_MS = 10_000;
export const SPEED_MAX_TOKENS = 300;
export const SPEED_TIMEOUT_MS = 300_000;
export const SPEED_BUSY_FACTOR = 3;
export const SPEED_BUSY_SLACK_S = 30;
export const TOOLS_TIMEOUT_MS = 300_000;
export const TASK_TIMEOUT_MS = 600_000;
export const SPEED_PROMPT =
  "Write a TypeScript function to parse a CSV string into an array of objects, handling quoted fields and escaped quotes. Keep it concise.";
export const TASK_PROMPT = "Fix the type error in src/add.ts without changing the function signature.";

export type CheckStep = {
  name: "server" | "speed" | "context" | "tools" | "task";
  ok: boolean;
  detail: string;
  ms: number;
};

export type LocalCheckResult = {
  ok: boolean;
  steps: CheckStep[];
};

export type CallAdapter = (path: string, init: RequestInit) => Response | Promise<Response>;

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function runServerStep(
  baseUrl: string,
  model: string,
  timeoutMs: number,
  upstreamKey?: string,
): Promise<{ ok: boolean; detail: string }> {
  const res = await fetch(`${baseUrl}/models`, {
    headers: upstreamKey ? { Authorization: `Bearer ${upstreamKey}` } : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    return { ok: false, detail: `HTTP ${res.status}` };
  }

  let json: { data?: Array<{ id?: unknown }>; models?: Array<{ name?: unknown }> };
  try {
    json = (await res.json()) as { data?: Array<{ id?: unknown }>; models?: Array<{ name?: unknown }> };
  } catch (err) {
    return { ok: false, detail: `invalid JSON: ${errMessage(err)}` };
  }

  const found = new Set<string>();
  if (Array.isArray(json?.data)) {
    for (const item of json.data) {
      if (typeof item?.id === "string" && item.id) found.add(item.id);
    }
  }
  if (Array.isArray(json?.models)) {
    for (const item of json.models) {
      if (typeof item?.name === "string" && item.name) found.add(item.name);
    }
  }

  if (found.has(model)) {
    return { ok: true, detail: `model "${model}" listed (${found.size} models)` };
  }
  const listed = found.size > 0 ? [...found].join(", ") : "none";
  return { ok: false, detail: `model "${model}" not listed; found: ${listed}` };
}

async function runSpeedStep(
  baseUrl: string,
  model: string,
  timeoutMs: number,
  busySlackMs: number,
  upstreamKey?: string,
): Promise<{ ok: boolean; detail: string }> {
  const t0 = Date.now();
  let res: Response;
  try {
    res = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(upstreamKey ? { Authorization: `Bearer ${upstreamKey}` } : {}),
      },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: SPEED_PROMPT }],
        max_tokens: SPEED_MAX_TOKENS,
        stream: false,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
      return {
        ok: false,
        detail: `model server busy or too slow: no reply within ${Math.round(timeoutMs / 1000)}s; another request may be queued, retry when the server is idle`,
      };
    }
    throw err;
  }
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    return { ok: false, detail: `HTTP ${res.status}${text ? `: ${text}` : ""}` };
  }

  const json = (await res.json()) as {
    timings?: { predicted_per_second?: unknown };
    usage?: { completion_tokens?: unknown };
  };
  const elapsedSeconds = Math.max((Date.now() - t0) / 1000, 0.001);

  const predicted = json?.timings?.predicted_per_second;
  const completionTokens = json?.usage?.completion_tokens;

  let tokPerSec: number | null = null;
  let queued = false;
  if (typeof predicted === "number" && Number.isFinite(predicted) && predicted > 0) {
    tokPerSec = predicted;
    if (
      typeof completionTokens === "number" &&
      Number.isFinite(completionTokens) &&
      completionTokens > 0 &&
      elapsedSeconds > (completionTokens / predicted) * SPEED_BUSY_FACTOR + busySlackMs / 1000
    ) {
      queued = true;
    }
  } else if (typeof completionTokens === "number" && Number.isFinite(completionTokens) && completionTokens > 0) {
    // ponytail: the fallback path (no timings, for example Ollama) cannot tell queue time from slowness.
    // Ceiling: it may report a false "too slow". Upgrade path: retry once or probe /slots.
    tokPerSec = completionTokens / elapsedSeconds;
  }

  if (tokPerSec === null) {
    return { ok: false, detail: "no token count in reply" };
  }
  if (tokPerSec < MIN_TOK_PER_S) {
    return {
      ok: false,
      detail: `too slow to finish a ticket: ${tokPerSec.toFixed(1)} tok/s (minimum ${MIN_TOK_PER_S})`,
    };
  }
  const detail = queued
    ? `${tokPerSec.toFixed(1)} tok/s (waited ${Math.round(elapsedSeconds)}s, queued behind another request)`
    : `${tokPerSec.toFixed(1)} tok/s`;
  return { ok: true, detail };
}

async function runContextStep(
  baseUrl: string,
  model: string,
  upstreamKey?: string,
): Promise<{ ok: boolean; detail: string }> {
  const { program, context } = await probeContext(baseUrl, model, upstreamKey);
  if (context === undefined) return { ok: true, detail: "the server does not tell its context size" };
  const tokens = context.toLocaleString("en-US");
  if (context >= MIN_CONTEXT_TOKENS) return { ok: true, detail: `${tokens} tokens` };
  if (program === "Ollama") {
    return {
      ok: false,
      detail: `Ollama gives this model ${tokens} tokens, an agent needs 16,384 at least, better 65,536. Set OLLAMA_CONTEXT_LENGTH=65536, or the slider in the settings of the Ollama app, and start Ollama again.`,
    };
  }
  if (program === "LM Studio") {
    return { ok: false, detail: `LM Studio gives this model ${tokens} tokens. Load the model with a larger context length in LM Studio.` };
  }
  return { ok: false, detail: `The server gives this model ${tokens} tokens. Start the server with a larger context.` };
}

async function runToolsStep(
  name: string,
  agent: RelayAgent,
  model: string,
  callAdapter: CallAdapter,
): Promise<{ ok: boolean; detail: string }> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  const apiKey = agent.env?.ANTHROPIC_API_KEY;
  if (apiKey) {
    headers["x-api-key"] = apiKey;
  }

  const res = await callAdapter(`/local-llm/${name}/v1/messages`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model,
      max_tokens: 512,
      messages: [{ role: "user", content: "Read package.json" }],
      tools: [
        {
          name: "Read",
          description: "Read a file",
          input_schema: {
            type: "object",
            properties: { file_path: { type: "string" } },
            required: ["file_path"],
          },
        },
      ],
    }),
    signal: AbortSignal.timeout(TOOLS_TIMEOUT_MS),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    let message = text;
    try {
      const parsed = JSON.parse(text) as { error?: { message?: unknown } };
      if (typeof parsed?.error?.message === "string" && parsed.error.message) {
        message = parsed.error.message;
      }
    } catch {}
    return { ok: false, detail: `HTTP ${res.status}${message ? `: ${message}` : ""}` };
  }

  const json = (await res.json()) as {
    content?: Array<{ type?: unknown; name?: unknown; input?: { file_path?: unknown } }>;
  };
  const blocks = Array.isArray(json?.content) ? json.content : [];
  const toolUse = blocks.find((b) => b?.type === "tool_use" && b?.name === "Read");
  if (!toolUse) {
    return { ok: false, detail: "no tool_use block" };
  }
  if (typeof toolUse.input?.file_path !== "string") {
    return { ok: false, detail: "tool_use missing file_path string" };
  }
  return { ok: true, detail: `Read("${toolUse.input.file_path}")` };
}

async function execStep(
  stepName: CheckStep["name"],
  fn: () => Promise<{ ok: boolean; detail: string }>,
): Promise<CheckStep> {
  const start = Date.now();
  try {
    const res = await fn();
    return { name: stepName, ok: res.ok, detail: res.detail, ms: Date.now() - start };
  } catch (err) {
    return { name: stepName, ok: false, detail: errMessage(err), ms: Date.now() - start };
  }
}

function parseTurns(output: string): number | null {
  const lines = output.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line.startsWith("{") || !line.endsWith("}")) continue;
    try {
      const parsed = JSON.parse(line) as { num_turns?: unknown };
      if (typeof parsed.num_turns === "number" && Number.isFinite(parsed.num_turns)) {
        return parsed.num_turns;
      }
    } catch {}
  }
  return null;
}

// The packaged server ships typescript in its own node_modules (scripts/build-server.mjs); also look in the forge project folder.
export function findTsc(projectDir?: string, serverUrl: string = import.meta.url): string | null {
  const bases = [serverUrl, ...(projectDir ? [pathToFileURL(join(projectDir, "package.json")).href] : [])];
  for (const base of bases) {
    try { return createRequire(base).resolve("typescript/bin/tsc"); } catch { /* next */ }
  }
  return null;
}

async function runTaskStep(
  agent: RelayAgent,
  timeoutMs: number,
  projectDir?: string,
): Promise<{ ok: boolean; detail: string }> {
  const tscPath = findTsc(projectDir);
  if (!tscPath) {
    return { ok: false, detail: "typescript not found: install it in the forge project folder (npm i -D typescript) to run this step" };
  }

  const dir = await mkdtemp(join(tmpdir(), "vibeops-local-check-task-"));
  const t0 = Date.now();
  try {
    await writeFile(
      join(dir, "package.json"),
      JSON.stringify({ name: "local-check-task", private: true, type: "module" }),
      "utf-8",
    );
    await writeFile(
      join(dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          strict: true,
          noEmit: true,
          target: "ES2020",
          module: "ES2020",
          moduleResolution: "Bundler",
          types: [],
        },
        include: ["src"],
      }),
      "utf-8",
    );
    await mkdir(join(dir, "src"), { recursive: true });
    const addPath = join(dir, "src", "add.ts");
    await writeFile(
      addPath,
      'export function add(a: number, b: number): number { return a + b + ""; }\n',
      "utf-8",
    );

    // An own-loop lane runs in the loop and never reads cmd; a program lane gets the JSON output its turn count comes from.
    const baseCmd = resolveCmd(agent);
    const workerCmd = agent.loop === "own" || baseCmd.includes("--output-format")
      ? baseCmd
      : [...baseCmd, "--output-format", "json"];
    const workerAgent: RelayAgent = {
      ...agent,
      cmd: workerCmd,
      write: true,
      timeoutMs,
    };

    const res = await runAgent(workerAgent, TASK_PROMPT, dir);
    const turns = parseTurns(res.output);

    if (!res.ok) {
      if (res.output.includes("[forge: agent timed out after")) {
        return {
          ok: false,
          detail: `timed out after ${Math.round(timeoutMs / 1000)}s; turns ${turns ?? "unknown"}`,
        };
      }
      const tail = res.output.trim().slice(-200);
      return { ok: false, detail: `worker failed: ${tail || "unknown error"}` };
    }

    try {
      await execFileAsync(process.execPath, [tscPath, "--noEmit", "-p", dir], { timeout: 60_000, windowsHide: true });
    } catch (err: unknown) {
      const e = err as { stdout?: string; stderr?: string; message?: string };
      const msg = ((e.stdout ?? "") + (e.stderr ?? "") || e.message || "tsc failed")
        .trim()
        .slice(0, 200);
      return { ok: false, detail: `tsc still failing: ${msg}` };
    }

    const src = await readFile(addPath, "utf-8");
    if (!/export\s+function\s+add\s*\(\s*a:\s*number,\s*b:\s*number\s*\)\s*:\s*number/.test(src)) {
      return { ok: false, detail: "signature changed" };
    }

    const secs = Math.round((Date.now() - t0) / 1000);
    return { ok: true, detail: `fixed; turns ${turns ?? "unknown"}; ${secs}s` };
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
  }
}

export async function runLocalCheck(
  name: string,
  agent: RelayAgent,
  callAdapter: CallAdapter,
  opts?: {
    serverTimeoutMs?: number;
    speedTimeoutMs?: number;
    speedBusySlackMs?: number;
    taskTimeoutMs?: number;
    projectDir?: string;
    upstreamKey?: string;
  },
): Promise<LocalCheckResult> {
  const baseUrl = (agent.baseUrl ?? "").replace(/\/+$/, "");
  const model = agent.models?.[0]?.name ?? "";
  const serverTimeoutMs = opts?.serverTimeoutMs ?? SERVER_TIMEOUT_MS;
  const speedTimeoutMs = opts?.speedTimeoutMs ?? SPEED_TIMEOUT_MS;
  const speedBusySlackMs = opts?.speedBusySlackMs ?? SPEED_BUSY_SLACK_S * 1000;
  const taskTimeoutMs = opts?.taskTimeoutMs ?? TASK_TIMEOUT_MS;
  const upstreamKey = opts?.upstreamKey;

  const steps: CheckStep[] = [];

  const serverStep = await execStep("server", async () => {
    if (!baseUrl) return { ok: false, detail: "missing baseUrl" };
    if (!model) return { ok: false, detail: "missing model name" };
    if (await readEngineLane(name)) await engine.start(name);
    return runServerStep(baseUrl, model, serverTimeoutMs, upstreamKey);
  });
  steps.push(serverStep);
  if (!serverStep.ok) return { ok: false, steps };

  const speedStep = await execStep("speed", () =>
    runSpeedStep(baseUrl, model, speedTimeoutMs, speedBusySlackMs, upstreamKey),
  );
  steps.push(speedStep);
  if (!speedStep.ok) return { ok: false, steps };

  const contextStep = await execStep("context", () => runContextStep(baseUrl, model, upstreamKey));
  steps.push(contextStep);
  if (!contextStep.ok) return { ok: false, steps };

  const toolsStep = await execStep("tools", () => runToolsStep(name, agent, model, callAdapter));
  steps.push(toolsStep);
  if (!toolsStep.ok) return { ok: false, steps };

  const taskStep = await execStep("task", () => runTaskStep(agent, taskTimeoutMs, opts?.projectDir));
  steps.push(taskStep);
  if (!taskStep.ok) return { ok: false, steps };

  return { ok: true, steps };
}

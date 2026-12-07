import type { RelayAgent } from "./config.js";

export const MIN_TOK_PER_S = 10;
export const SERVER_TIMEOUT_MS = 10_000;
export const SPEED_MAX_TOKENS = 300;
export const SPEED_TIMEOUT_MS = 300_000;
export const TOOLS_TIMEOUT_MS = 300_000;
export const SPEED_PROMPT =
  "Write a TypeScript function to parse a CSV string into an array of objects, handling quoted fields and escaped quotes. Keep it concise.";

export type CheckStep = {
  name: "server" | "speed" | "tools";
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
): Promise<{ ok: boolean; detail: string }> {
  const res = await fetch(`${baseUrl}/models`, {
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
): Promise<{ ok: boolean; detail: string }> {
  const t0 = Date.now();
  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      messages: [{ role: "user", content: SPEED_PROMPT }],
      max_tokens: SPEED_MAX_TOKENS,
      stream: false,
    }),
    signal: AbortSignal.timeout(SPEED_TIMEOUT_MS),
  });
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
  if (typeof predicted === "number" && Number.isFinite(predicted) && predicted > 0) {
    tokPerSec = predicted;
  } else if (typeof completionTokens === "number" && Number.isFinite(completionTokens) && completionTokens > 0) {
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
  return { ok: true, detail: `${tokPerSec.toFixed(1)} tok/s` };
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

// ponytail: step 4 of the onboarding check (one tiny edit-and-typecheck task end to end) is the next slice; add it as a 4th step here.
export async function runLocalCheck(
  name: string,
  agent: RelayAgent,
  callAdapter: CallAdapter,
  opts?: { serverTimeoutMs?: number },
): Promise<LocalCheckResult> {
  const baseUrl = (agent.baseUrl ?? "").replace(/\/+$/, "");
  const model = agent.models?.[0]?.name ?? "";
  const serverTimeoutMs = opts?.serverTimeoutMs ?? SERVER_TIMEOUT_MS;

  const steps: CheckStep[] = [];

  const serverStep = await execStep("server", () => {
    if (!baseUrl) return Promise.resolve({ ok: false, detail: "missing baseUrl" });
    if (!model) return Promise.resolve({ ok: false, detail: "missing model name" });
    return runServerStep(baseUrl, model, serverTimeoutMs);
  });
  steps.push(serverStep);
  if (!serverStep.ok) return { ok: false, steps };

  const speedStep = await execStep("speed", () => runSpeedStep(baseUrl, model));
  steps.push(speedStep);
  if (!speedStep.ok) return { ok: false, steps };

  const toolsStep = await execStep("tools", () => runToolsStep(name, agent, model, callAdapter));
  steps.push(toolsStep);
  if (!toolsStep.ok) return { ok: false, steps };

  return { ok: true, steps };
}

// Shared OpenAI-compatible HTTP types and helpers used by src/chat/loop.ts.

import { setTimeout as sleep } from "node:timers/promises";
import type { Meta } from "../db/schema.js";
import { redactSecrets } from "../forge/redact.js";

// Provider-neutral tool the loop can call; the caller (turns.ts, via
// openai-tools.ts) adapts the SDK chat tools into this shape.
export type ToolDef = {
  name: string;
  description: string;
  parameters: object;
  parallel?: boolean;
  run: (args: unknown) => Promise<string>;
};

// text is only what the model said; why a turn failed is in error.
export type HttpTurnResult = { ok: boolean; text: string; error?: string; usage?: { tokens: number; cost: number }; use?: Meta["use"] };

// The caller's signal carries the time limit of the whole turn.
export const requestSignal = (p: { signal?: AbortSignal; timeoutMs?: number }) => {
  if (p.signal && !p.timeoutMs) return p.signal;
  const timeout = AbortSignal.timeout(p.timeoutMs ?? 900_000);
  return p.signal ? AbortSignal.any([p.signal, timeout]) : timeout;
};

export const failedRequest = (p: { baseUrl: string }, e: unknown) => {
  const cause = (e as Error & { cause?: Error }).cause?.message;
  return `request to ${p.baseUrl} failed: ${(e as Error).message}${cause ? ` (${cause})` : ""}`;
};

export function formatRefusal(status: number, body: string, headers?: Headers): string {
  let detail = body;
  try {
    const data = JSON.parse(body);
    const err = (Array.isArray(data) ? data[0] : data)?.error;
    detail = err?.message ?? body;
    // A broker (OpenRouter) says "Provider returned error" and keeps the reason of the host in here.
    if (typeof err?.metadata?.raw === "string" && err.metadata.raw.trim()) detail = `${detail} (${err.metadata.raw.trim()})`;
  } catch {}
  // Some providers name the account and the key in it.
  detail = redactSecrets(String(detail)).replace(/\b(?:org|proj|ak)-[A-Za-z0-9]{8,}/g, "[hidden]").slice(0, 400);
  const wait = headers ? toldToWait(headers) : undefined;
  return `provider returned ${status}: ${detail}${wait ? `. It asks to wait ${Math.ceil(wait / 60_000)} min` : ""}`;
}

export const RETRY = { waitMs: [5_000, 20_000, 30_000, 60_000], longestMs: 180_000 };

function toldToWait(headers: Headers): number | undefined {
  const after = headers.get("retry-after");
  if (after === null) return undefined;
  const ms = Number.isFinite(Number(after)) ? Number(after) * 1000 : Date.parse(after) - Date.now();
  return ms > 0 ? ms : undefined;
}

// How long to wait before the same request again: what the provider says, else a little longer each time.
// Undefined: do not ask again (another error, too many tries, or a limit that lasts for hours).
export function retryDelay(status: number, headers: Headers, attempt: number): number | undefined {
  if (![429, 503, 529].includes(status) || attempt >= RETRY.waitMs.length) return undefined;
  const ms = toldToWait(headers) ?? RETRY.waitMs[attempt];
  return ms <= RETRY.longestMs ? ms : undefined;
}

export async function sendPatiently(send: () => Promise<Response>, signal?: AbortSignal): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    const res = await send();
    const ms = retryDelay(res.status, res.headers, attempt);
    if (ms === undefined) return res;
    await res.body?.cancel().catch(() => {});
    await sleep(ms, undefined, { signal });
  }
}

export const providerError = (data: any) => {
  const err = data?.error;
  return `provider returned an error: ${typeof err === "string" ? err : err?.message ?? JSON.stringify(err ?? data)}`;
};

export function addUsage(sum: HttpTurnResult["usage"], u: any): HttpTurnResult["usage"] {
  if (!u) return sum;
  return {
    tokens: (sum?.tokens ?? 0) + (u.total_tokens ?? (u.prompt_tokens ?? 0) + (u.completion_tokens ?? 0)),
    cost: (sum?.cost ?? 0) + Math.round((u.cost ?? 0) * 1e6), // micro-USD, as the SDK lane
  };
}

export function addUse(
  acc: Meta["use"],
  call: { usage?: any; firstAt?: number; genMs?: number; turnStart: number; setContext: boolean },
): Meta["use"] {
  const u = call.usage;
  const hasPrompt = typeof u?.prompt_tokens === "number" && Number.isFinite(u.prompt_tokens);
  const hasComp = typeof u?.completion_tokens === "number" && Number.isFinite(u.completion_tokens);
  const hasTiming = call.firstAt !== undefined || (call.genMs !== undefined && call.genMs > 0);
  if (!hasPrompt && !hasComp && !hasTiming) return acc;

  const next: NonNullable<Meta["use"]> = { ...(acc ?? {}) };
  if (hasPrompt) {
    const rawCached = Number(u.prompt_tokens_details?.cached_tokens);
    const cached = Number.isFinite(rawCached) && rawCached > 0 ? Math.min(rawCached, u.prompt_tokens) : 0;
    const newIn = Math.max(0, u.prompt_tokens - cached);
    next.in = (next.in ?? 0) + newIn;
    if (cached > 0) next.cached = (next.cached ?? 0) + cached;
  }
  if (hasComp) next.out = (next.out ?? 0) + u.completion_tokens;
  if (call.setContext && hasPrompt) {
    next.context = u.prompt_tokens + (hasComp ? u.completion_tokens : 0);
  }
  if (call.firstAt !== undefined && next.firstMs === undefined) {
    next.firstMs = Math.max(0, call.firstAt - call.turnStart);
  }
  if (call.genMs !== undefined && call.genMs > 0) {
    next.genMs = (next.genMs ?? 0) + call.genMs;
  }
  return next;
}

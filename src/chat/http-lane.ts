// Shared OpenAI-compatible HTTP types and helpers used by src/chat/loop.ts.

import type { Meta } from "../db/schema.js";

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

export function formatRefusal(status: number, body: string): string {
  let detail = body;
  try { detail = JSON.parse(body)?.error?.message ?? body; } catch {}
  return `provider returned ${status}: ${detail}`;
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

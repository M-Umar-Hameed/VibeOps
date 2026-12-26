// Shared OpenAI-compatible HTTP types and helpers used by src/chat/loop.ts.

// Provider-neutral tool the loop can call; the caller (turns.ts, via
// openai-tools.ts) adapts the SDK chat tools into this shape.
export type ToolDef = {
  name: string;
  description: string;
  parameters: object;
  run: (args: unknown) => Promise<string>;
};

// text is only what the model said; why a turn failed is in error.
export type HttpTurnResult = { ok: boolean; text: string; error?: string; usage?: { tokens: number; cost: number } };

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

import type { RelayAgent } from "../relay/config.js";

const positiveInt = (v: unknown): number | undefined => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
};

export function contextWindow(
  agent: Pick<RelayAgent, "contextTokens" | "env"> | undefined,
  _model: string,
  reported?: number,
  catalog?: number,
): number | undefined {
  return positiveInt(reported)
    ?? positiveInt(agent?.contextTokens)
    ?? positiveInt(agent?.env?.CLAUDE_CODE_MAX_CONTEXT_TOKENS)
    ?? positiveInt(catalog);
}

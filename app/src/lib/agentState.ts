export type AgentState = "ready" | "signin" | "missing";

export type AgentStatusLike = {
  probe: { ok: boolean };
  auth?: { known: boolean; connected: boolean | null };
  mcp?: { registered: boolean };
};

export function agentState(s: AgentStatusLike): AgentState {
  if (!s.probe.ok || s.mcp?.registered === false) return "missing";
  if (s.auth?.known && s.auth.connected === false) return "signin";
  return "ready";
}

export const AGENT_DOT: Record<AgentState, string> = {
  ready: "bg-green-500",
  signin: "bg-white/20",
  missing: "bg-red-500",
};

export const AGENT_WORDS: Record<AgentState, string> = {
  ready: "Signed in",
  signin: "Not signed in",
  missing: "Not found",
};

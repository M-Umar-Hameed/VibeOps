import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentKind, AgentTokens } from "./agent-tokens.js";

export type AgentInfo = {
  agent: AgentKind;
  connected: boolean; account: string | null; plan?: string | null; authMode: string; note?: string;
  tokens: AgentTokens | null;
  accounts?: { label: string; tokens: AgentTokens }[]; // when more than one was used
};

function decodeJwtEmail(jwt: string): string | null {
  try {
    const payload = JSON.parse(Buffer.from(jwt.split(".")[1], "base64").toString());
    return typeof payload.email === "string" ? payload.email : null;
  } catch { return null; }
}

export function readClaudeAccount(homeDir: string): AgentInfo {
  const base: AgentInfo = { agent: "claude", connected: false, account: null, plan: null, authMode: "oauth", tokens: null };
  try {
    const j = JSON.parse(readFileSync(join(homeDir, ".claude.json"), "utf8"));
    const a = j.oauthAccount;
    if (a?.emailAddress) return { ...base, connected: true, account: a.emailAddress, plan: a.seatTier ?? null };
  } catch { /* not connected */ }
  return base;
}

export function readCodexAccount(homeDir: string): AgentInfo {
  const base: AgentInfo = { agent: "codex", connected: false, account: null, authMode: "unknown", tokens: null };
  try {
    const j = JSON.parse(readFileSync(join(homeDir, ".codex", "auth.json"), "utf8"));
    const email = j.tokens?.id_token ? decodeJwtEmail(j.tokens.id_token) : null;
    return { ...base, connected: !!email || !!j.OPENAI_API_KEY, account: email, authMode: j.auth_mode ?? "unknown" };
  } catch { return base; }
}

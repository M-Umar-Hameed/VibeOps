import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { laneKind } from "../relay/accounts.js";
import { loadRelayConfig } from "../relay/config.js";
import { readClaudeAccount, readCodexAccount, type AgentInfo } from "./agent-login.js";
import { homeTokens, type AgentHome, type AgentTokens } from "./agent-tokens.js";

export { readClaudeAccount, readCodexAccount };

const APP_STATE = ["User", "globalStorage", "state.vscdb"];
// The app keeps its state per system in another place, and has had two names.
const appFolders = (homeDir: string) => [process.env.APPDATA, join(homeDir, "Library", "Application Support"), join(homeDir, ".config")]
  .filter((d): d is string => !!d).flatMap((d) => ["Antigravity", "Antigravity IDE"].map((n) => join(d, n, ...APP_STATE)));

function antigravitySignedIn(homeDir: string): boolean {
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
  return appFolders(homeDir).some((path) => {
    if (!existsSync(path)) return false;
    try {
      const db = new DatabaseSync(path, { readOnly: true });
      try {
        const row = db.prepare("select value from ItemTable where key='antigravityUnifiedStateSync.oauthToken'").get() as { value: string } | undefined;
        return !!row && Buffer.from(String(row.value).replace(/[^A-Za-z0-9+/=]/g, ""), "base64").toString("latin1").includes("signedIn");
      } finally { db.close(); }
    } catch { return false; }
  });
}

const agyDirs = (home: string) => ["antigravity-cli", "antigravity", "antigravity-ide"].map((d) => join(home, ".gemini", d, "brain"));
const OWN = "This computer";

// The user's own home, and the home of every account that VibeOps switches between.
function agentHomes(homeDir: string): AgentHome[] {
  const homes: AgentHome[] = [
    { kind: "claude", label: OWN, dirs: [join(homeDir, ".claude", "projects")] },
    { kind: "codex", label: OWN, dirs: [join(homeDir, ".codex", "sessions")] },
    { kind: "antigravity", label: OWN, dirs: agyDirs(homeDir) },
  ];
  if (homeDir !== homedir()) return homes;
  let agents;
  try { agents = Object.values(loadRelayConfig(process.env.VIBEOPS_RELAY_CONFIG).agents); } catch { return homes; }
  const seen = new Set<string>();
  for (const agent of agents) {
    const lane = laneKind(agent);
    for (const a of agent.accounts ?? []) {
      if (seen.has(a.configDir)) continue;
      seen.add(a.configDir);
      if (lane === "claude" || lane === "claude-sdk") homes.push({ kind: "claude", label: a.label, dirs: [join(a.configDir, "projects")] });
      else if (lane === "codex") homes.push({ kind: "codex", label: a.label, dirs: [join(a.configDir, "sessions")] });
      else if (lane === "agy") homes.push({ kind: "antigravity", label: a.label, dirs: agyDirs(a.configDir) });
    }
  }
  return homes;
}

const sum = (list: AgentTokens[]): AgentTokens => list.reduce((s, t) => ({
  inputTokens: s.inputTokens + t.inputTokens, outputTokens: s.outputTokens + t.outputTokens, totalTokens: s.totalTokens + t.totalTokens, sessions: s.sessions + t.sessions,
  freshTokens: s.freshTokens! + (t.freshTokens ?? 0), cacheReadTokens: s.cacheReadTokens! + (t.cacheReadTokens ?? 0), today: s.today! + (t.today ?? 0),
}), { inputTokens: 0, outputTokens: 0, totalTokens: 0, sessions: 0, freshTokens: 0, cacheReadTokens: 0, today: 0 });

export async function getAgents(sinceDays: number, homeDir = homedir(), waitMs?: number): Promise<{ sinceDays: number; agents: AgentInfo[]; counting: boolean }> {
  const days = Number.isFinite(sinceDays) && sinceDays >= 0 ? sinceDays : 7;
  const { homes, counting } = await homeTokens(agentHomes(homeDir), days, waitMs);
  const infos: AgentInfo[] = [
    readClaudeAccount(homeDir), readCodexAccount(homeDir),
    { agent: "antigravity", connected: antigravitySignedIn(homeDir), account: null, authMode: "oauth", note: "account not exposed locally", tokens: null },
  ];
  const agents = infos.map((info) => {
    const mine = homes.filter((h) => h.kind === info.agent), used = mine.filter((h) => h.tokens.totalTokens > 0);
    if (!mine.length) return info;
    return {
      ...info, tokens: sum(mine.map((h) => h.tokens)), connected: info.connected || (info.agent === "antigravity" && used.length > 0),
      ...(used.length > 1 ? { accounts: used.map(({ label, tokens }) => ({ label, tokens })) } : {}),
    };
  });
  return { sinceDays: days, agents, counting };
}

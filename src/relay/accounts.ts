import { existsSync } from "node:fs";
import { join } from "node:path";
import type { RelayAgent, RelayAccount } from "./config.js";
import { binBasename } from "./doctor.js";
import type { AgentResult } from "./invoke.js";
import { detectLimit } from "./limits.js";
import { readAccountState, markExhausted, markUsed } from "./account-state.js";

// How each subscription CLI is pointed at one logged-in account folder.
// agy: the account folder stands in for the user profile (home + roaming/local app data).
// Its login goes to one keyring entry for the whole computer, so a second sign-in replaces the
// first; the file switch keeps each login in its own folder. An account that never signed in that
// way goes on with the shared entry. `login` is true for sign-in and check. See docs/AGENT_CLIS.md "Accounts".
const AGY_LOGIN_FILE = join(".gemini", "antigravity-cli", "antigravity-oauth-token");
export const ACCOUNT_ENV: Record<string, (dir: string, login?: boolean) => Record<string, string>> = {
  claude: (dir) => ({ CLAUDE_CONFIG_DIR: dir }),
  "claude-sdk": (dir) => ({ CLAUDE_CONFIG_DIR: dir }),
  codex: (dir) => ({ CODEX_HOME: dir }),
  agy: (dir, login) => ({
    USERPROFILE: dir, HOME: dir, APPDATA: join(dir, "AppData", "Roaming"), LOCALAPPDATA: join(dir, "AppData", "Local"),
    ...(login || existsSync(join(dir, AGY_LOGIN_FILE)) ? { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1" } : {}),
  }),
};

// For commands nobody watches (checks, workers and the tests they start): a test that starts a real Claude or Codex finds
// no login there and cannot spend the person's subscription without a sign.
// ponytail: agy keeps its login in the Windows store or in the user profile; hiding that needs a profile of its own.
export function noLogins(home: string, ownKind?: string): Record<string, string> {
  const dir = join(home, "no-login");
  return { ...(ownKind?.startsWith("claude") ? {} : ACCOUNT_ENV.claude(dir)), ...(ownKind === "codex" ? {} : ACCOUNT_ENV.codex(dir)) };
}

export function laneKind(agent: Pick<RelayAgent, "type" | "cmd">): string | undefined {
  if (agent.type === "sdk") return "claude-sdk";
  if (agent.type === "http" || !Array.isArray(agent.cmd) || typeof agent.cmd[0] !== "string") return undefined;
  return binBasename(agent.cmd[0]).toLowerCase();
}

// True when the lane runs on the owner's Claude login, so its output may go to that account.
export function onClaudeLogin(agent: Pick<RelayAgent, "type" | "cmd" | "local" | "env">): boolean {
  const kind = laneKind(agent);
  return (kind === "claude" || kind === "claude-sdk")
    && !agent.local && !agent.env?.ANTHROPIC_BASE_URL && !agent.env?.ANTHROPIC_API_KEY;
}

// Lowest priority number wins; ties keep relay.json order (sort is stable).
// `exhausted` holds configDirs whose usage limit has not reset yet.
export function pickAccount(agent: RelayAgent, exhausted: ReadonlySet<string> = new Set()): RelayAccount | undefined {
  return (agent.accounts ?? []).filter((a) => !a.disabled && !exhausted.has(a.configDir)).sort((a, b) => a.priority - b.priority)[0];
}

export function accountEnv(agent: RelayAgent, exhausted?: ReadonlySet<string>): { account?: string; env: Record<string, string> } {
  const acct = pickAccount(agent, exhausted);
  const toEnv = acct ? ACCOUNT_ENV[laneKind(agent) ?? ""] : undefined;
  return acct && toEnv ? { account: acct.id, env: toEnv(acct.configDir) } : { env: {} };
}

// Read-only: stored limit state of each enabled account. allExhaustedUntil is set
// when every enabled account is still at its limit (the earliest reset).
export async function availableAccount(agent: RelayAgent, now = new Date()): Promise<{ account?: RelayAccount; exhausted: Set<string>; allExhaustedUntil?: Date }> {
  const usable = (agent.accounts ?? []).filter((a) => !a.disabled);
  const exhausted = new Set<string>();
  let earliest: number | undefined;
  for (const a of usable) {
    const until = Date.parse((await readAccountState(a.configDir)).exhaustedUntil ?? "");
    if (until > now.getTime()) { exhausted.add(a.configDir); earliest = Math.min(earliest ?? until, until); }
  }
  const account = pickAccount(agent, exhausted);
  return { account, exhausted, ...(usable.length && !account && earliest !== undefined ? { allExhaustedUntil: new Date(earliest) } : {}) };
}

// Account for one agent run: env to lay over agent.env, or allExhaustedUntil.
export async function chooseAccount(agent: RelayAgent, now = new Date()): Promise<{ account?: string; env: Record<string, string>; allExhaustedUntil?: Date }> {
  const { account, exhausted, allExhaustedUntil } = await availableAccount(agent, now);
  if (allExhaustedUntil) return { env: {}, allExhaustedUntil };
  if (account) await markUsed(account, now);
  return accountEnv(agent, exhausted);
}

export function allExhaustedResult(until: Date, onData?: (chunk: string) => void): AgentResult {
  const output = `\n[forge: usage limit reached on every account of this lane; earliest reset ${until.toISOString()}]\n`;
  onData?.(output);
  return { ok: false, output };
}

// After a run: tag the account; on a usage-limit failure store it as exhausted.
export async function settleAccountResult(agent: RelayAgent, res: AgentResult, account?: string, now = new Date()): Promise<AgentResult> {
  if (!account) return res;
  const acct = agent.accounts?.find((a) => a.id === account);
  const hit = !res.ok && acct ? detectLimit(laneKind(agent), res.output, now) : undefined;
  if (!hit || !acct) return { ...res, account };
  const until = await markExhausted(acct, hit.resetAt, res.output, now);
  return { ...res, account, limit: { until: until.toISOString() } };
}

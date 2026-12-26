import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { RelayAgent } from "./config.js";

// Keys saved in the settings. They never go into process.env: every program the server starts inherits that.
const ENV_NAME: Record<string, string> = {
  "anthropic.api_key": "ANTHROPIC_API_KEY",
  "openai.api_key": "OPENAI_API_KEY",
  "google.api_key": "GEMINI_API_KEY",
  "kimi.api_key": "MOONSHOT_API_KEY",
  "moonshot.api_key": "MOONSHOT_API_KEY",
  "voyage.api_key": "VOYAGE_API_KEY",
  "memory.extractor_api_key": "MEMORY_EXTRACTOR_API_KEY",
};
// The one key that a program may see.
const OF_PROGRAM: Record<string, string> = {
  claude: "ANTHROPIC_API_KEY", "claude-sdk": "ANTHROPIC_API_KEY", codex: "OPENAI_API_KEY",
  agy: "GEMINI_API_KEY", gemini: "GEMINI_API_KEY", kimi: "MOONSHOT_API_KEY",
};
const saved = new Map<string, string>();

export function keepProviderKey(setting: string, value: string | undefined): void {
  const name = ENV_NAME[setting];
  if (!name) return;
  if (value === undefined) saved.delete(name);
  else saved.set(name, value);
}

export function providerKey(name: string): string | undefined {
  return saved.has(name) ? saved.get(name) : process.env[name];
}

// What an agent program inherits: the server's environment without the keys the server uses itself, plus its own provider's key.
export function agentBaseEnv(kind?: string): NodeJS.ProcessEnv {
  const { VOYAGE_API_KEY: _v, MEMORY_EXTRACTOR_API_KEY: _m, EXTRACTOR_API_KEY: _e, ...env } = process.env;
  const name = OF_PROGRAM[kind ?? ""];
  const key = name ? saved.get(name) : undefined;
  return key ? { ...env, [name]: key } : env;
}

// ponytail: env token OR the CLI login file. macOS Keychain-only logins aren't
// file-checkable here and fall through to the SDK auth error at run time.
export function hasCredentials(configDir = join(homedir(), ".claude")): boolean {
  if (process.env.CLAUDE_CODE_OAUTH_TOKEN) return true;
  return existsSync(join(configDir, ".credentials.json"));
}

function claudeSignedIn(configDir?: string): boolean {
  if (hasCredentials(configDir)) return true;
  // macOS keeps the login itself in the Keychain; the account stands in this file everywhere.
  try { return !!JSON.parse(readFileSync(join(configDir ?? homedir(), ".claude.json"), "utf8")).oauthAccount; } catch { return false; }
}

// The key saved in the settings is for a Claude program without a login. With both, the program pays with the key.
export function preferLogin(agent: Pick<RelayAgent, "env">, env: NodeJS.ProcessEnv, account = false): void {
  if (!env.ANTHROPIC_API_KEY || agent.env?.ANTHROPIC_API_KEY || env.ANTHROPIC_BASE_URL) return;
  if (account || claudeSignedIn(env.CLAUDE_CONFIG_DIR)) delete env.ANTHROPIC_API_KEY;
}

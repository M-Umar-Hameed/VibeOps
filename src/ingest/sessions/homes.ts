import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { laneKind } from "../../relay/accounts.js";
import { loadRelayConfig } from "../../relay/config.js";
import { makeClaudeMemSource } from "./claude-mem.js";
import { makeClaudeCodeSource } from "./claude-code.js";
import { makeCodexSource } from "./codex.js";
import { makeAntigravitySource } from "./antigravity.js";
import type { SessionSource } from "./source.js";

function dedupeKey(p: string): string {
  let r: string;
  try {
    r = realpathSync(p);
  } catch {
    r = resolve(p);
  }
  return process.platform === "win32" ? r.toLowerCase() : r;
}

function collectHomes(
  defaultSubdir: string,
  envVar: string,
  kinds: readonly string[],
  configPath?: string,
): string[] {
  const candidates: string[] = [join(homedir(), defaultSubdir)];
  const fromEnv = process.env[envVar]?.trim();
  if (fromEnv) candidates.push(fromEnv);
  try {
    const cfg = loadRelayConfig(configPath);
    for (const agent of Object.values(cfg.agents)) {
      const kind = laneKind(agent);
      if (!kind || !kinds.includes(kind)) continue;
      for (const acc of agent.accounts ?? []) {
        if (acc.configDir?.trim()) candidates.push(acc.configDir.trim());
      }
    }
  } catch {
    // Unreadable relay config falls back to default and env folders.
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const dir of candidates) {
    const k = dedupeKey(dir);
    if (seen.has(k) || !existsSync(dir)) continue;
    seen.add(k);
    out.push(dir);
  }
  return out;
}

export function claudeHomes(configPath?: string): string[] {
  return collectHomes(".claude", "CLAUDE_CONFIG_DIR", ["claude", "claude-sdk"], configPath);
}

export function codexHomes(configPath?: string): string[] {
  return collectHomes(".codex", "CODEX_HOME", ["codex"], configPath);
}

export function sessionSources(configPath?: string): SessionSource[] {
  return [
    makeClaudeMemSource(),
    makeClaudeCodeSource(claudeHomes(configPath).map((h) => join(h, "projects"))),
    makeCodexSource(codexHomes(configPath).map((h) => join(h, "sessions"))),
    makeAntigravitySource(),
  ];
}

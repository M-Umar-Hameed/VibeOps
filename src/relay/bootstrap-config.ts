import { copyFileSync, existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { vibeopsHome } from "../runtime/home.js";
import { join } from "node:path";
import { validateRelayConfig } from "./config.js";
import type { RelayAgent, RelayConfig } from "./config.js";
import { ConflictError } from "../services/errors.js";

// cmd is absent on sdk/http lanes; config.ts validates that per type.
type AgentEntry = Omit<RelayAgent, "cmd"> & { cmd?: string[] };

export function relayConfigPath(): string {
  return process.env.VIBEOPS_RELAY_CONFIG ?? join(vibeopsHome(), ".vibeops", "relay.json");
}

let relayWriteGuard: () => boolean = () => false;

export function setRelayWriteGuard(fn: () => boolean): void {
  relayWriteGuard = fn;
}

// The only sanctioned way to write relay.json. Checks the result against the
// same rules loadRelayConfig applies on read, so a writer can never leave a
// file that no route can load: the caller gets the error instead of the user
// getting a bricked install.
export function writeRelayConfig(cfg: unknown): RelayConfig {
  if (relayWriteGuard()) throw new ConflictError("relay.json is locked while a Forge run is active; retry when no run is active");
  const path = relayConfigPath();
  const valid = validateRelayConfig(cfg, path);
  try {
    if (existsSync(path)) {
      copyFileSync(path, `${path}.bak`);
    }
  } catch {}
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(cfg, null, 2), "utf-8");
    renameSync(tmp, path);
  } catch {
    writeFileSync(path, JSON.stringify(cfg, null, 2), "utf-8");
    try { if (existsSync(tmp)) unlinkSync(tmp); } catch {}
  }
  return valid;
}

function sandboxDir(): string {
  return join(vibeopsHome(), ".vibeops", "sandbox");
}

import { getKnownModelsForAgent } from "./known-models.js";

export function templates(): Record<string, AgentEntry> {
  const modelsFor = (agent: string) =>
    getKnownModelsForAgent(agent).map((k) => ({ name: k.id || k.name, tier: k.tier, quality: k.quality }));
  return {
    claude: { cmd: ["claude", "--model", "{model}", "-p", "{promptFile}"], roles: ["review", "plan", "work"], models: modelsFor("claude") },
    agy: { cmd: ["agy", "--model", "{model}", "--dangerously-skip-permissions", "--print-timeout", "30m"], roles: ["work", "plan"], models: modelsFor("agy") },
    agy_local: { cmd: [join(homedir(), "AppData", "Local", "agy", "bin", "agy.exe"), "--model", "{model}", "--dangerously-skip-permissions", "--print-timeout", "30m"], roles: ["work", "plan"], models: modelsFor("agy") },
    codex: { cmd: ["codex", "exec", "-C", "{workdir}", "--model", "{model}", "{prompt}"], roles: ["work"], models: modelsFor("codex") },
    kimi: { cmd: ["kimi", "--model", "{model}", "-p", "{promptFile}"], roles: ["plan", "review"], models: modelsFor("kimi") },
    gemini: { cmd: ["gemini", "prompt", "--", "{prompt}"], roles: ["plan", "review"], models: modelsFor("gemini") },
  };
}

// Probes every known CLI and keeps the ones that answered, plus the SDK lane
// when a Claude Code login is on the machine. Agents already in the file keep
// their cmd exactly as written; one whose program is missing (spawn ENOENT) is
// removed, so it stops showing up and cannot be routed to. writeRelayConfig
// keeps the previous file as relay.json.bak. ponytail: re-running also re-adds
// an agent the user deliberately deleted; a "dismissed" list in the config is
// the upgrade path if that ever annoys anyone.
export async function bootstrapRelayConfig(): Promise<{ config: RelayConfig; added: string[]; removed: string[] }> {
  const path = relayConfigPath();
  const existed = existsSync(path);
  let current: { workdir?: string; agents?: Record<string, AgentEntry> } = {};
  if (existed) {
    try {
      current = JSON.parse(readFileSync(path, "utf-8"));
    } catch (e) {
      // Never overwrite a file we could not read: the user's hand-edited
      // config is worth more than a clean bootstrap.
      throw new Error(`relay config at ${path} is not valid JSON: ${(e as Error).message}`);
    }
  }

  const known = templates();
  const { runDoctor } = await import("./doctor.js");
  const statuses = await runDoctor(
    { workdir: sandboxDir(), agents: known } as unknown as RelayConfig, { fresh: true },
  );

  const detected: Record<string, AgentEntry> = {};
  for (const s of statuses) {
    if (!s.probe.ok) continue;
    // Both antigravity templates land on one "agy" agent; first one to answer wins.
    const name = s.name === "agy_local" ? "agy" : s.name;
    if (!detected[name]) detected[name] = known[s.name];
  }

  // The SDK lane spawns no binary, so a machine where every CLI probe failed
  // still gets a work lane from the Claude Code login already on it.
  const { hasCredentials } = await import("./invoke-sdk.js");
  if (hasCredentials()) {
    const sdkModels = getKnownModelsForAgent("claude-sdk").map((k) => ({ name: k.id || k.name, tier: k.tier, quality: k.quality }));
    detected["claude-sdk"] = { type: "sdk", roles: ["work"], models: sdkModels };
  }

  let enriched = false;
  const agents = { ...(current.agents ?? {}) };
  const cliAgents = Object.fromEntries(Object.entries(agents).filter(([, a]) => Array.isArray(a.cmd) && a.cmd.length > 0));
  const removed: string[] = [];
  if (Object.keys(cliAgents).length) {
    const own = await runDoctor({ workdir: sandboxDir(), agents: cliAgents } as unknown as RelayConfig, { fresh: true });
    for (const s of own) {
      if (s.name in cliAgents && !s.probe.ok && s.probe.spawnFailed && /ENOENT/.test(s.probe.error ?? "")) {
        delete agents[s.name];
        removed.push(s.name);
      }
    }
  }
  for (const [name, a] of Object.entries(agents)) {
    if (a.type === "sdk" && Array.isArray(a.roles) && a.roles.some((r: string) => r !== "work")) {
      a.roles = ["work"];
      enriched = true;
    }
    // A user's cmd is never rewritten; models are only filled in where the cmd can take one.
    const takesModel = a.type === "sdk" || (Array.isArray(a.cmd) && a.cmd.some((p: string) => p.includes("{model}")));
    if (takesModel && (!a.models || a.models.length === 0)) {
      const fallbackModels = (known[name]?.models && known[name].models!.length > 0)
        ? known[name].models
        : getKnownModelsForAgent(name).map((k) => ({ name: k.id || k.name, tier: k.tier, quality: k.quality }));
      if (fallbackModels && fallbackModels.length > 0) {
        a.models = fallbackModels;
        enriched = true;
      }
    }
    if (Array.isArray(a.models) && a.models.length === 0) {
      delete a.models;
      enriched = true;
    }
  }
  const added: string[] = [];
  for (const [name, agent] of Object.entries(detected)) {
    if (agents[name] || removed.includes(name)) continue;
    agents[name] = agent;
    added.push(name);
  }

  const config = { ...current, workdir: current.workdir ?? sandboxDir(), agents } as unknown as RelayConfig;
  // Nothing new and the file is already there: leave the user's formatting alone.
  if (added.length || removed.length || !existed || enriched) writeRelayConfig(config);
  return { config, added, removed };
}

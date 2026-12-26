import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { loadRelayConfig } from "../relay/config.js";
import { writeRelayConfig } from "../relay/bootstrap-config.js";
import { mcpRegistration, binBasename, PROBE_TIMEOUT_MS } from "../relay/doctor.js";
import { winCommand } from "../relay/win-bin.js";
import { installClientConfig, clientEntryCurrent, clientEntryKey, clientEntryUrl, type InstallableClient } from "./clients.js";
import { createActor, resolveActor } from "../services/actors.js";
import { getSetting, setSetting } from "../services/settings.js";
import { DEFAULT_PORT, OLD_PORT } from "../runtime/port.js";

const execFileAsync = promisify(execFile);

// never let a lane's bearer key (or any bearer-looking token) escape into a
// failure message that gets logged or returned in an API response.
function redact(msg: string, key?: string): string {
  const scrubbed = key ? msg.split(key).join("<key>") : msg;
  return scrubbed.replace(/Bearer\s+\S+/g, "Bearer <key>");
}

// True when the url's server answers /health with any HTTP status.
async function serverIsLive(mcpUrl: string): Promise<string | undefined> {
  try {
    const origin = new URL(mcpUrl).origin;
    await fetch(`${origin}/health`, { signal: AbortSignal.timeout(1500) });
    return origin;
  } catch {
    return undefined;
  }
}

// The address this server had before, with a key of this database: another server can hold that port.
async function isOldOwnEntry(url: string, current: string, key: string | undefined): Promise<boolean> {
  return current === `http://127.0.0.1:${DEFAULT_PORT}/mcp`
    && [`http://127.0.0.1:${OLD_PORT}/mcp`, `http://localhost:${OLD_PORT}/mcp`].includes(url)
    && !!key && resolveActor(key).then(() => true, () => false);
}

// One key per program: a chat knows a program that cannot send the turn's id by its key, so a key that two programs share
// lets the calls of one count as the chat of the other. Claude Code and what a person connects by hand keep the first key.
export async function getLaneKey(client?: string): Promise<string> {
  const own = !!client && client !== "claude";
  const setting = own ? `mcp.${client}.laneKey` : "mcp.laneKey";
  const saved = await getSetting(setting);
  // A revoked key is replaced, else every new connection would get a dead one.
  if (saved && !(await resolveActor(saved).then((a) => a.revoked, () => false))) return saved;
  const { apiKey } = await createActor({ name: own ? `mcp-${client}` : "mcp-lanes", kind: "agent", role: "member" });
  await setSetting(setting, apiKey);
  return apiKey;
}

// Registers the vibeops MCP server into every detected CLI lane's own config,
// so a CLI lane gets browser/knowledge tools without the user running
// anything. Never throws -- one broken CLI (or a missing/unparseable
// relay.json) must not stop the others or block server startup.
//
// ponytail: two known ceilings, both narrowed to kimi only. agy/gemini/claude
// are file-based: their entries are read back and compared (clientEntryCurrent)
// and installed by writing the file directly, never a child process. (1) kimi's
// registration is checked by server NAME only ("vibeops"); kimi's config file
// path isn't known, so a stale or revoked key still reports registered with no
// self-heal. (2) kimi's `mcp add` bearer token appears on the child process's
// command line -- that's the CLI's own surface, not something this code
// controls.
export async function ensureMcpWiring(opts: { homeDir?: string } = {}): Promise<{
  wired: string[];
  failed: { name: string; error: string }[];
}> {
  let config;
  try {
    config = loadRelayConfig(process.env.VIBEOPS_RELAY_CONFIG);
  } catch {
    return { wired: [], failed: [] };
  }

  const url = `http://127.0.0.1:${process.env.PORT ?? DEFAULT_PORT}/mcp`;
  const wired: string[] = [];
  const failed: { name: string; error: string }[] = [];
  const needsFlag = new Set<string>();

  const keys = new Map<string, Promise<string>>();
  const laneKey = (bin: string): Promise<string> => {
    let p = keys.get(bin);
    if (!p) { p = getLaneKey(bin); keys.set(bin, p); }
    return p;
  };

  // The origin of another server that an entry points at and that still answers.
  const foreignServer = async (bin: InstallableClient, homeDir?: string): Promise<string | undefined> => {
    const existing = clientEntryUrl(bin, homeDir);
    const foreign = existing && existing !== url && !(await isOldOwnEntry(existing, url, clientEntryKey(bin, homeDir)));
    return foreign ? serverIsLive(existing) : undefined;
  };

  for (const [name, agent] of Object.entries(config.agents)) {
    if (agent.mcp === false) continue; // explicit opt-out -- never wire, never flag
    if (agent.type === "sdk" || agent.type === "http") continue;
    try {
      const reg = await mcpRegistration(config, name, { homeDir: opts.homeDir, fresh: true });
      if (reg === undefined) continue; // uncheckable CLI basename -- never guess
      const bin = binBasename(agent.cmd[0]);
      let needsInstall = !reg.registered;

      // File-based clients can be read back and compared against the entry we'd
      // write, so the file decides: the name-only "registered" check above misses a
      // drifted url/key, and it reads false when `claude mcp list` times out, which
      // rewrote the user's settings file at every start of a busy computer. No stored
      // key means the lane was hand-registered (by the user or a different install).
      if ((bin === "agy" || bin === "gemini" || bin === "claude") && await getSetting("mcp.laneKey")) {
        needsInstall = !clientEntryCurrent(bin, url, await laneKey(bin), opts.homeDir);
      }

      // The registration check can read false for a live entry (the claude
      // `mcp list` spawn times out, etc.); never overwrite an entry that
      // points at a different server that is still answering.
      if (needsInstall && (bin === "agy" || bin === "gemini" || bin === "claude")) {
        const liveOrigin = await foreignServer(bin, opts.homeDir);
        if (liveOrigin) {
          failed.push({ name, error: `entry points at another running VibeOps server (${liveOrigin}); left unchanged` });
          continue;
        }
      }

      // An account folder is a home of its own to agy.
      if (bin === "agy") {
        for (const { configDir } of agent.accounts ?? []) {
          if (clientEntryCurrent(bin, url, await laneKey(bin), configDir) || await foreignServer(bin, configDir)) continue;
          installClientConfig(bin, url, await laneKey(bin), configDir);
        }
      }

      if (!needsInstall) {
        if (agent.mcp !== true) needsFlag.add(name);
        continue;
      }

      if (bin === "agy" || bin === "gemini" || bin === "claude") {
        installClientConfig(bin, url, await laneKey(bin), opts.homeDir);
      } else if (bin === "kimi") {
        // User-scoped: `kimi mcp add` defaults to a cwd-keyed "local" scope,
        // which `kimi mcp list` from a different cwd then reports missing.
        const args = [
          "mcp", "add", "-s", "user", "--transport", "http", "vibeops", url,
          "--header", `Authorization: Bearer ${await laneKey(bin)}`,
        ];
        const { file, args: winArgs, verbatim } = winCommand(agent.cmd[0], args);
        try {
          await execFileAsync(file, winArgs, { timeout: PROBE_TIMEOUT_MS, windowsHide: true, windowsVerbatimArguments: verbatim });
        } catch {
          // never surface the original message -- it contains the bearer token
          throw new Error(`${bin} mcp add failed`);
        }
      }
      // Re-check with fresh:true: it both overwrites the stale {registered:false}
      // the pre-install check cached and confirms the write actually landed.
      const after = await mcpRegistration(config, name, { homeDir: opts.homeDir, fresh: true });
      if (!after?.registered) {
        failed.push({ name, error: "install reported success but the CLI still shows no vibeops server" });
        continue;
      }
      wired.push(name);
      needsFlag.add(name);
    } catch (e) {
      let msg = redact((e as Error).message);
      for (const p of keys.values()) msg = redact(msg, await p.catch(() => undefined));
      failed.push({ name, error: msg });
    }
  }

  if (needsFlag.size) {
    try {
      const fresh = loadRelayConfig(process.env.VIBEOPS_RELAY_CONFIG);
      for (const name of needsFlag) {
        if (fresh.agents[name]) fresh.agents[name].mcp = true;
      }
      writeRelayConfig(fresh);
    } catch (e) {
      failed.push({ name: "relay.json", error: (e as Error).message });
    }
  }

  return { wired, failed };
}

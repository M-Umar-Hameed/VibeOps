import { rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { clientEntryKey, clientEntryUrl, INSTALLABLE_CLIENTS, type InstallableClient } from "../mcp/clients.js";
import { getLaneKey } from "../mcp/autowire.js";
import { resolveActor } from "../services/actors.js";
import { binBasename } from "../relay/doctor.js";
import { takesEntry } from "./roster.js";
import { DEFAULT_PORT } from "../runtime/port.js";

const serverUrl = () => `http://127.0.0.1:${process.env.PORT ?? DEFAULT_PORT}/mcp`;
const ownKey = (bin: string) => (INSTALLABLE_CLIENTS as string[]).includes(bin) ? clientEntryKey(bin as InstallableClient) : undefined;

// The VibeOps entry a chat turn hands to its program, with the turn's id as a header; undefined for a program that cannot take one.
export async function chatEntry(cmd: string[], turn: string): Promise<{ cmd: string[]; env: Record<string, string>; done: () => Promise<void> } | undefined> {
  if (!takesEntry({ cmd })) return;
  const bin = binBasename(cmd[0]).toLowerCase();
  const url = serverUrl();
  const key = (bin === "claude" && clientEntryUrl("claude") === url ? clientEntryKey("claude") : undefined) ?? await getLaneKey();
  if (bin === "codex") {
    const set = (v: string) => ["-c", `mcp_servers.vibeops.${v}`];
    return {
      cmd: [...cmd, ...set(`url='${url}'`), ...set("bearer_token_env_var='VIBEOPS_CHAT_KEY'"), ...set(`http_headers={'X-VibeOps-Turn'='${turn}'}`)],
      env: { VIBEOPS_CHAT_KEY: key },
      done: async () => {},
    };
  }
  // A file, so the key is not on the command line. --restricted loads no MCP server of the program's own config.
  const file = join(tmpdir(), `vibeops-chat-mcp-${randomUUID()}.json`);
  const entry = { type: "http", url, headers: { Authorization: `Bearer ${key}`, "X-VibeOps-Turn": turn } };
  await writeFile(file, JSON.stringify({ mcpServers: { vibeops: entry } }), { mode: 0o600 });
  return { cmd: [...cmd, "--mcp-config", file, "--strict-mcp-config"], env: {}, done: () => rm(file, { force: true }) };
}

// The actor of the key in the program's own config, else of the key the lanes share.
export async function laneActor(cmd0: string): Promise<string | undefined> {
  const key = ownKey(binBasename(cmd0).toLowerCase()) ?? await getLaneKey();
  return resolveActor(key).then((a) => a.id, () => undefined);
}

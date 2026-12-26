import { clientEntryKey, INSTALLABLE_CLIENTS, type InstallableClient } from "../mcp/clients.js";
import { getLaneKey } from "../mcp/autowire.js";
import { resolveActor } from "../services/actors.js";
import { binBasename } from "../relay/doctor.js";
import { takesEntry } from "./roster.js";
import { DEFAULT_PORT } from "../runtime/port.js";

const serverUrl = () => `http://127.0.0.1:${process.env.PORT ?? DEFAULT_PORT}/mcp`;
const ownKey = (bin: string) => (INSTALLABLE_CLIENTS as string[]).includes(bin) ? clientEntryKey(bin as InstallableClient) : undefined;

const codexSet = (v: string) => ["-c", `mcp_servers.vibeops.${v}`];

// The VibeOps entry a chat turn hands to its program, with the turn's id as a header; undefined for a program that cannot take one.
export async function chatEntry(cmd: string[], turn: string): Promise<{ cmd: string[]; env: Record<string, string>; done: () => Promise<void> } | undefined> {
  if (!takesEntry({ cmd })) return;
  const url = serverUrl();
  const key = await getLaneKey();
  return {
    cmd: [...cmd, ...codexSet(`url='${url}'`), ...codexSet("bearer_token_env_var='VIBEOPS_CHAT_KEY'"), ...codexSet(`http_headers={'X-VibeOps-Turn'='${turn}'}`)],
    env: { VIBEOPS_CHAT_KEY: key },
    done: async () => {},
  };
}

// The VibeOps entry a Forge plan/review stage hands to its program; the token lives only in env so argv and logs never show it.
export function stageEntry(cmd: string[], token: string): { cmd: string[]; env: Record<string, string> } | undefined {
  const url = serverUrl();
  if (takesEntry({ cmd })) {
    return {
      cmd: [...cmd, ...codexSet(`url='${url}'`), ...codexSet("bearer_token_env_var='VIBEOPS_STAGE_KEY'")],
      env: { VIBEOPS_STAGE_KEY: token },
    };
  }
  if (binBasename(cmd[0] ?? "").toLowerCase() === "claude") {
    const config = JSON.stringify({
      mcpServers: {
        vibeops: { type: "http", url, headers: { Authorization: "Bearer ${VIBEOPS_STAGE_KEY}" } },
      },
    });
    return {
      cmd: [...cmd, "--mcp-config", config, "--strict-mcp-config"],
      env: { VIBEOPS_STAGE_KEY: token },
    };
  }
  return undefined;
}

// The actor of the key in the program's own config, else of the program's lane key.
export async function laneActor(cmd0: string): Promise<string | undefined> {
  const bin = binBasename(cmd0).toLowerCase();
  const key = ownKey(bin) ?? await getLaneKey(bin);
  return resolveActor(key).then((a) => a.id, () => undefined);
}

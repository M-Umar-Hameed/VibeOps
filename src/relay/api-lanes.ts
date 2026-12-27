import { existsSync, readFileSync } from "node:fs";
import { getSetting } from "../services/settings.js";
import { relayConfigPath, writeRelayConfig } from "./bootstrap-config.js";

// Providers that the chat and the Forge call themselves with a saved key (OpenAI-compatible addresses). Claude needs none: its program takes the key.
export const API_LANES: Record<string, { baseUrl: string; keySetting: string }> = {
  openrouter: { baseUrl: "https://openrouter.ai/api/v1", keySetting: "openrouterApiKey" },
  "gemini-api": { baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", keySetting: "google.api_key" },
  "kimi-api": { baseUrl: "https://api.moonshot.ai/v1", keySetting: "kimi.api_key" },
  "openai-api": { baseUrl: "https://api.openai.com/v1", keySetting: "openai.api_key" },
};

// A saved key without a lane could not be picked anywhere. No roles: the Forge spends money with such a key only when a person says so.
// Refused while a Forge run holds relay.json; the next start of the server adds the lane then.
export async function ensureApiLanes(): Promise<string[]> {
  const path = relayConfigPath();
  if (!existsSync(path)) return [];
  const config = JSON.parse(readFileSync(path, "utf-8")) as { agents?: Record<string, { keySetting?: string }> };
  const agents = config.agents ?? {};
  const added: string[] = [];
  for (const [name, lane] of Object.entries(API_LANES)) {
    if (agents[name] || Object.values(agents).some((a) => a.keySetting === lane.keySetting)) continue;
    if (!(await getSetting(lane.keySetting))) continue;
    agents[name] = { type: "http", roles: [], ...lane } as (typeof agents)[string];
    added.push(name);
  }
  if (added.length) writeRelayConfig({ ...config, agents });
  return added;
}

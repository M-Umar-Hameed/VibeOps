import { randomBytes } from "node:crypto";
import type { RelayAgent } from "./config.js";
import { isFreeModel } from "../chat/catalog.js";
import { stageEntry } from "../chat/cli-mcp.js";

export type StageScope = { projectId?: string };

export const STAGE_TOOLS = new Set([
  "search_knowledge",
  "read_source",
  "get_ticket",
  "get_ticket_history",
  "search_tickets",
  "list_notes",
  "list_projects",
]);

const stageKeys = new Map<string, StageScope>();

export function mintStageKey(projectId?: string): string {
  const token = randomBytes(32).toString("hex");
  stageKeys.set(token, { projectId });
  return token;
}

export function stageScope(token: string | undefined): StageScope | undefined {
  return token ? stageKeys.get(token) : undefined;
}

export function dropStageKey(token: string): void {
  stageKeys.delete(token);
}

// Gives plan/review CLI lanes a short-lived read-only MCP token for the duration
// of fn; drops it on return, throw, failure, or stop. The own loop speaks no MCP,
// so it gets the same tools in the process, scoped to the project, and no token.
export async function withStageTools<T>(
  agent: RelayAgent,
  projectId: string | undefined,
  fn: (agent: RelayAgent, on: boolean) => Promise<T>,
  model?: string,
): Promise<T> {
  // What these tools find is memory: it stays away from the host of a free model, like the memory in the prompt.
  if (agent.type === "sdk" || agent.write || isFreeModel(model)) {
    return fn(agent, false);
  }
  if (agent.type === "http" || agent.loop === "own") {
    return fn({ ...agent, stageScope: { projectId } }, true);
  }
  const token = mintStageKey(projectId);
  const entry = stageEntry(agent.cmd, token);
  if (!entry) {
    dropStageKey(token);
    return fn(agent, false);
  }
  try {
    return await fn({ ...agent, cmd: entry.cmd, env: { ...agent.env, ...entry.env } }, true);
  } finally {
    dropStageKey(token);
  }
}

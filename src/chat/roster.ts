import type { RelayAgent, RelayConfig } from "../relay/config.js";
import type { ChatFreedom, Meta } from "../db/schema.js";
import { fenceUntrusted } from "../relay/prompts.js";
import { chatCodexCmd, readOnlyCmd } from "../relay/wall.js";
import { needsAgyHook } from "../forge/agy-hook.js";
import { binBasename } from "../relay/doctor.js";
import { effortLevels, type EffortLevel } from "../relay/effort.js";

export type RosterModel = { name: string; toolCapable?: boolean; efforts: EffortLevel[] };
export type RosterEntry = { agent: string; toolCapable: boolean; models: RosterModel[] };

export function isSdkLane(agent: RelayAgent): boolean {
  return agent.type === "sdk" || (
    agent.type !== "http" &&
    !agent.local &&
    !!agent.cmd?.[0] &&
    binBasename(agent.cmd[0]).toLowerCase() === "claude"
  );
}

export const runsOwnLoop = (agent: RelayAgent): boolean =>
  agent.type === "http" || (!!agent.local && !!agent.baseUrl);

// Every relay agent that holds any role, with its models. toolCapable is true for
// the sdk lane (and non-local claude CLI lanes), own-loop lanes (http or local with
// baseUrl), and any CLI lane flagged mcp:true (reaches the shared MCP tools via its
// own MCP client config; see docs/AGENT_CLIS.md).
// A CLI lane without a verified tool mechanism stays false so the picker never over-promises.
export function buildRoster(config: RelayConfig): RosterEntry[] {
  const roster: RosterEntry[] = [];
  for (const [name, agent] of Object.entries(config.agents)) {
    // http lanes are chat-only, so they carry no pipeline roles; roles gate
    // only the process lanes. Their models come from the provider catalog at
    // request time, not relay.json.
    if (agent.type !== "http" && !agent.roles?.length) continue;
    // A command without {model} cannot be told which one: one entry under the agent's own name.
    const fixed = agent.type !== "sdk" && agent.type !== "http" && !agent.cmd.some((p) => p.includes("{model}"));
    roster.push({
      agent: name,
      toolCapable: isSdkLane(agent) || runsOwnLoop(agent) || agent.mcp === true || (agent.mcp !== false && takesEntry(agent)),
      models: fixed
        ? [{ name: "", efforts: effortLevels(agent, undefined, name) }]
        : (agent.models ?? []).map((m) => ({ name: m.name, efforts: effortLevels(agent, m.name, name) })),
    });
  }
  return roster;
}

export const ALL_LEVELS: readonly ChatFreedom[] = ["read", "ask", "edit", "free"];
export const CODEX_NO_ASK_REASON = "Codex cannot ask before each change. It only reads at this level; choose Edit freely to let it work in the chat's copy.";
const READ_ONLY_LANE_REASON = "This agent only reads in chat.";

export const isCodexLane = (agent: Pick<RelayAgent, "cmd">) => binBasename(agent.cmd?.[0] ?? "").toLowerCase() === "codex";
export const isAgyLane = (agent: Pick<RelayAgent, "cmd">) => needsAgyHook(agent.cmd ?? []);

// True for CLI program lanes that can work in a chat's copy (sdk/http are handled separately).
export function laneWorks(agent: RelayAgent): boolean {
  if (agent.type === "http" || isSdkLane(agent)) return false;
  if (isAgyLane(agent)) return true;
  return !!chatCodexCmd(agent.cmd ?? []);
}

export function laneLevels(agent: RelayAgent): ChatFreedom[] {
  if (runsOwnLoop(agent) || isSdkLane(agent) || isAgyLane(agent)) {
    return [...ALL_LEVELS];
  }
  if (isCodexLane(agent) && chatCodexCmd(agent.cmd ?? [])) {
    return ["read", "edit", "free"];
  }
  return ["read"];
}

export function laneLevelReasons(agent: RelayAgent): Partial<Record<ChatFreedom, string>> {
  const allowed = new Set(laneLevels(agent));
  const codexWritable = isCodexLane(agent) && !!chatCodexCmd(agent.cmd ?? []);
  const reasons: Partial<Record<ChatFreedom, string>> = {};
  for (const level of ALL_LEVELS) {
    if (allowed.has(level)) continue;
    reasons[level] = level === "ask" && codexWritable ? CODEX_NO_ASK_REASON : READ_ONLY_LANE_REASON;
  }
  return reasons;
}

// What a chat turn of this lane can do with files (see the CLI lane in turns.ts). "write": it runs in
// the relay work folder, not the project's, and nothing holds it to reading.
export function laneFiles(agent: RelayAgent): "read" | "write" | "none" {
  if (isSdkLane(agent) || runsOwnLoop(agent)) return "read";
  return readOnlyCmd(agent.cmd) || isAgyLane(agent) ? "read" : "write";
}

// codex gets the VibeOps entry from the chat turn itself (cli-mcp.ts), whatever its own config holds.
export const takesEntry = (agent: Pick<RelayAgent, "cmd">) => isCodexLane(agent);

export const laneReadsSecrets = (agent: RelayAgent) => laneFiles(agent) === "read" && !!agent.cmd && isCodexLane(agent);

// A session model is 'agent::model'. Legacy rows ('sonnet'/'opus') have no '::'
// and map to the sdk lane, so agent is null and the bare string is the model.
export function parseModelRef(model: string): { agent: string | null; model: string } {
  const i = model.indexOf("::");
  if (i === -1) return { agent: null, model };
  return { agent: model.slice(0, i), model: model.slice(i + 2) };
}

// Max chars of chat history sent with one turn; no lane but the resumed SDK one keeps it itself.
export const CHAT_HISTORY_CAP = 60_000;
const LONG = 12_000;
const HEAD = 8_000;
const TAIL = 3_500;

export type HistoryMessage = { role: string; body: string };

const shorten = (body: string) => body.length <= LONG ? body
  : `${body.slice(0, HEAD)}\n[... ${body.length - HEAD - TAIL} characters left out ...]\n${body.slice(-TAIL)}`;

// Newest first up to the cap. The newest message is complete and the first user message always stays.
export function history(msgs: HistoryMessage[], cap = CHAT_HISTORY_CAP): { messages: HistoryMessage[]; omitted: number } {
  const all = msgs.filter((m) => m.body);
  const cut = all.map((m, i) => ({ role: m.role, body: i === all.length - 1 ? m.body : shorten(m.body) }));
  const first = cut.findIndex((m) => m.role === "user");
  let size = first >= 0 && first < cut.length - 1 ? cut[first].body.length : 0;
  let from = cut.length;
  while (from > 0) {
    const i = from - 1;
    const add = i === first && i < cut.length - 1 ? 0 : cut[i].body.length;
    if (size + add > cap && from < cut.length) break;
    size += add;
    from = i;
  }
  const messages = cut.slice(from);
  if (first >= 0 && first < from) messages.unshift(cut[first]);
  return { messages, omitted: cut.length - messages.length };
}

// The one-text form, for the lanes that take no message list. The gap comes after the kept first message.
export function historyText(h: { messages: HistoryMessage[]; omitted: number }): string {
  const lines = h.messages.map((m) => `${m.role}: ${m.body}`);
  if (h.omitted) lines.splice(1, 0, `[${h.omitted} older messages left out]`);
  return lines.join("\n\n");
}

export const needsSummary = (usedTokens: number, contextTokens: number): boolean =>
  contextTokens > 0 && usedTokens > 0.8 * contextTokens;

// What a model gets as the conversation: from the newest summary on, a build result fenced as foreign text.
export function chatHistoryMessages(prior: { id?: string; role: string; body: string; meta?: Meta | null }[], userBody: string) {
  const summaryIdx = prior.reduce((found, m, i) => (m.meta?.summary ? i : found), -1);
  const items: { role: string; body: string }[] = [];
  if (summaryIdx >= 0) {
    const summary = prior[summaryIdx];
    const upToIdx = prior.findIndex((m) => m.id === summary.meta!.summary!.upTo);
    const start = upToIdx >= 0 ? upToIdx + 1 : summaryIdx + 1;
    items.push({ role: "user", body: `Summary of the earlier part:\n${summary.body}` });
    for (let i = start; i < prior.length; i++) {
      const m = prior[i];
      if (m.meta?.summary) continue;
      items.push({ role: m.role, body: m.meta?.build ? fenceUntrusted("build", m.body) : m.body });
    }
  } else {
    for (const m of prior) {
      if (m.meta?.summary) continue;
      items.push({ role: m.role, body: m.meta?.build ? fenceUntrusted("build", m.body) : m.body });
    }
  }
  items.push({ role: "user", body: userBody });
  return items;
}

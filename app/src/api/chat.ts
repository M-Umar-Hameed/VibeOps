import { api } from "../lib/api.js";
import { getKnownModelsForAgent } from "../lib/knownModels.js";

export type Step = { id: number; name: string; input: unknown; state: "running" | "ok" | "failed"; summary: string; result?: string; ms?: number; grantOrigin?: string };
export type Proposal = { kind: "rule" | "decision" | "ticket"; text: string; title?: string; rationale?: string; domain?: string; state: "open" | "accepted" | "declined"; ref?: string;
  runId?: string; buildError?: string;
  scope?: "global" | "project" | "ticket"; refId?: string; supersedesId?: string; project?: string };
export type Meta = { status: "ok" | "failed" | "stopped" | "timeout" | "interrupted"; agent?: string; model?: string; ms?: number; tokens?: number; cost?: number;
  error?: string; omitted?: number; memory?: number; steps?: Step[]; proposals?: Proposal[];
  build?: { ticketId: string; runId: string; status: string } };
export type BuildRun = { id: string; status: string; stage: string; startedAt: string; finishedAt?: string };
export const RUN_ACTIVE = (s: string) => s === "running";
export type ChatEvent = { t: "text"; s: string } | { t: "step"; step: Step } | { t: "proposal"; proposal: Proposal };

export type ChatSession = { id: string; title: string; model: string; projectId?: string | null; createdAt: string; updatedAt?: string };
export type ListedSession = ChatSession & { running: boolean; last: "user" | "assistant" | null };
export type ChatMessage = {
  id: string; role: string; body: string; createdAt: string; meta?: Meta | null;
  toolCalls?: { name: string; input: unknown; summary: string; grantOrigin?: string }[];
};
export type SessionList = { sessions: ListedSession[]; more: boolean };
export type SessionDetail = { session: ChatSession; messages: ChatMessage[]; more?: boolean; running?: boolean; turn?: string | null };
export type Output = { turn: string | null; status: "running" | "idle"; next: number; events: ChatEvent[] };
export type Files = "read" | "write" | "none";
export type RosterEntry = { agent: string; files?: Files; secrets?: boolean; toolCapable: boolean; models: { name: string; toolCapable?: boolean }[] };

export type ModelOption = { value: string; label: string; tools: boolean; files?: Files; secrets?: boolean };

export const MESSAGE_MAX = 200_000; // the server's limit per message
export const MODEL_KEY = "vibeops.chat.model";
export const TICKET_DRAFT_KEY = "vibeops.ticketDraft";

export function listSessions(q: string, before?: string, projectId?: string | null) {
  const params = new URLSearchParams();
  if (projectId) params.set("projectId", projectId);
  if (q) params.set("q", q);
  if (before) params.set("before", before);
  const query = params.toString();
  return api.get(`/chat/sessions${query ? `?${query}` : ""}`) as Promise<SessionList>;
}

export function modelOptions(roster: RosterEntry[]): ModelOption[] {
  return roster.flatMap((r) => {
    const models = r.models?.length ? r.models : getKnownModelsForAgent(r.agent).map((k) => ({ name: k.id || k.name, toolCapable: r.toolCapable }));
    return (models.length ? models : [{ name: "", toolCapable: r.toolCapable }]).map((m) => ({
      value: `${r.agent}::${m.name}`,
      label: `${r.agent} / ${m.name || "default"}`,
      tools: m.toolCapable ?? r.toolCapable,
      files: r.files,
      secrets: r.secrets,
    }));
  });
}

// Old sessions store a bare model name ("sonnet"); a model outside the list is never sent.
export function resolveModel(options: ModelOption[], ...wanted: (string | null | undefined)[]): ModelOption | undefined {
  for (const w of wanted) {
    if (!w) continue;
    // "agent::" is an agent that takes no model: a chat stored with one stays with it.
    const hit = options.find((o) => o.value === w) ?? (w.includes("::") ? options.find((o) => o.value === `${w.split("::")[0]}::`) : options.find((o) => o.value.endsWith(`::${w}`)));
    if (hit) return hit;
  }
  return options[0];
}

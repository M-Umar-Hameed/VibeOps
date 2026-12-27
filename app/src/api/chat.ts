import { api } from "../lib/api.js";
import { getKnownModelsForAgent } from "../lib/knownModels.js";

// Mirrors src/relay/effort.ts so app tsc does not pull server modules into its lib target.
export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type EffortLevel = (typeof EFFORTS)[number];
const EFFORT_SET: ReadonlySet<string> = new Set(EFFORTS);

export function splitEffort(model?: string): { model?: string; effort?: EffortLevel } {
  if (model === undefined) return {};
  const i = model.lastIndexOf("#");
  if (i === -1) return { model };
  const tail = model.slice(i + 1);
  if (!EFFORT_SET.has(tail)) return { model };
  return { model: model.slice(0, i), effort: tail as EffortLevel };
}

export const EFFORT_WORDS: Record<EffortLevel, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Maximum",
};

export function withEffort(model: string, level?: string): string {
  const bare = splitEffort(model).model ?? model;
  return level && (EFFORTS as readonly string[]).includes(level) ? `${bare}#${level}` : bare;
}

export function shownModel(text: string): string {
  const { model, effort } = splitEffort(text);
  return effort ? `${model}, ${EFFORT_WORDS[effort].toLowerCase()}` : text;
}

export type Step = { id: number; name: string; input: unknown; state: "running" | "ok" | "failed"; summary: string; result?: string; ms?: number; grantOrigin?: string; parent?: number };
export type Proposal = { kind: "rule" | "decision" | "ticket"; text: string; title?: string; rationale?: string; domain?: string; state: "open" | "accepted" | "declined"; ref?: string;
  runId?: string; buildError?: string;
  scope?: "global" | "project" | "ticket"; refId?: string; supersedesId?: string; project?: string };
export type Meta = { status: "ok" | "failed" | "stopped" | "timeout" | "interrupted"; agent?: string; model?: string; ms?: number; tokens?: number; cost?: number;
  use?: { in?: number; out?: number; cached?: number; firstMs?: number; genMs?: number; waitMs?: number; context?: number; window?: number };
  summary?: { upTo: string; count: number; from?: { title: string; program: string } };
  lane?: "sdk" | "http" | "cli";
  error?: string; omitted?: number; memory?: number; steps?: Step[]; proposals?: Proposal[];
  plan?: boolean;
  changed?: { files: number; additions: number; deletions: number }; checkpoint?: string;
  build?: { ticketId: string; runId: string; status: string } };
export type BuildRun = {
  id: string;
  ticketId?: string;
  status: string;
  stage: string;
  startedAt: string;
  finishedAt?: string;
  stageTimes?: { stage: string; attempt: number; startedAt: string; endedAt?: string }[];
  attempts?: { stage: string; state: string }[];
  promoteOnPass?: boolean;
};
export const RUN_ACTIVE = (s: string) => s === "running";
export type ChatEvent = { t: "text"; s: string } | { t: "step"; step: Step } | { t: "proposal"; proposal: Proposal };

export type Freedom = "read" | "ask" | "edit" | "free";
export const FREEDOM: readonly [Freedom, string, string][] = [
  ["read", "Read only", "The agent only reads. It changes nothing."],
  ["ask", "Ask first", "Every change and command waits for your answer."],
  ["edit", "Edit freely", "File changes go ahead; commands wait for your answer."],
  ["free", "Work freely", "Changes and commands go ahead. Dangerous commands are still refused."],
];
export type QuestionDetail = (
  | { kind: "edit"; path: string; edits: { old: string; new: string }[]; more?: number }
  | { kind: "write"; path: string; exists: boolean; size: number; head: string }
  | { kind: "command"; command: string }
  | { kind: "other"; input: string }
  | { kind: "own-data"; input: string }
  | { kind: "browser"; origin: string; steps: string[] }
) & { always?: string };
export type Question = {
  id: string; sessionId: string; turnId: string; tool: string; summary: string;
  detail?: QuestionDetail | null;
  lastSentence: string | null; origins: string[];
  status: "open" | "once" | "always" | "everywhere" | "no" | "expired" | "stopped";
  answerText: string | null;
};
export type CopyState =
  | { exists: false }
  | {
      exists: true;
      branch: string;
      base: string | null;
      files: { path: string; status: "A" | "M" | "D"; additions: number; deletions: number }[];
      additions: number;
      deletions: number;
      commits: number;
      checkpoints?: string[];
      behind?: boolean;
      conflicts?: string[];
    };

export type PrProposal = {
  title: string;
  body: string;
  base: string;
  branch: string;
  remote: string;
  remoteUrl: string;
  sentence: string;
};

export type PublishInfo =
  | { ok: true; remote: string; remoteUrl: string; squashMessage: string | null; pr: PrProposal | null }
  | { ok: false; reason: string; squashMessage: string | null; pr: null };

export type PrState = {
  number?: number;
  url?: string;
  state: string | null;
  checks: { passed: number; failed: number; total: number };
  openComments?: number;
  newerCommits: boolean;
  remoteUrl: string;
  error?: string;
};

export type FileTree = {
  root: "copy" | "project";
  branch: string | null;
  files: string[];
  more: boolean;
  changed: { path: string; status: "A" | "M" | "D" }[];
};
export type FileContent = {
  path: string;
  size: number;
  text: string;
  truncated: boolean;
  binary: boolean;
  changedLines: [number, number][];
};
export type FileHit = { path: string; line: number; text: string };
export type FileSearch = { hits: FileHit[]; more: boolean };
export type ChatProgram = {
  name: string;
  command: string;
  state: "running" | "exited";
  startedAt: number;
  exitCode?: number | null;
  address?: string;
};

export type ChatSession = {
  id: string; title: string; model: string; projectId?: string | null;
  freedom?: Freedom;
  foreignRead?: { origins: string[]; at: string } | null;
  always?: { edit: boolean; commands: string[]; origins?: string[] };
  createdAt: string; updatedAt?: string;
};
export type ScheduleKind = "once" | "daily" | "weekdays" | "weekly";
export type ScheduleRun = {
  sessionId?: string;
  title?: string;
  at: string;
  status: "running" | "ok" | "failed" | "stopped" | "timeout" | "interrupted" | "needs" | "skipped" | "deleted";
  note?: string;
};
export type ChatSchedule = {
  id: string;
  sessionId: string;
  projectId?: string | null;
  model: string;
  freedom: Freedom;
  plan: boolean;
  body: string;
  kind: ScheduleKind;
  timeOfDay: string;
  weekday: number | null;
  timezone: string;
  nextAt: string | null;
  lastRunAt: string | null;
  enabled: boolean;
  missedNote: string | null;
  runs: ScheduleRun[];
  waitingForTrust: boolean;
  createdAt: string;
  updatedAt: string;
};
export type ListedSession = ChatSession & { running: boolean; last: "user" | "assistant" | null; state?: "works" | "needs" | null };
export type ChatMessage = {
  id: string; role: string; body: string; createdAt: string; meta?: Meta | null;
  toolCalls?: { name: string; input: unknown; summary: string; grantOrigin?: string }[];
};
export type SessionList = { sessions: ListedSession[]; more: boolean };
export type SessionDetail = { session: ChatSession; messages: ChatMessage[]; more?: boolean; running?: boolean; turn?: string | null };
export type Output = { turn: string | null; status: "running" | "idle"; next: number; events: ChatEvent[] };
export type Files = "read" | "write" | "none";
export type RosterEntry = {
  agent: string;
  files?: Files;
  secrets?: boolean;
  levels?: Freedom[];
  levelReasons?: Partial<Record<Freedom, string>>;
  toolCapable: boolean;
  models: { name: string; toolCapable?: boolean; efforts?: string[] }[];
};

export type ModelOption = {
  value: string;
  label: string;
  tools: boolean;
  files?: Files;
  secrets?: boolean;
  levels?: Freedom[];
  levelReasons?: Partial<Record<Freedom, string>>;
  efforts?: string[];
};

export const MESSAGE_MAX = 200_000; // the server's limit per message
export const MODEL_KEY = "vibeops.chat.model";
export const TICKET_DRAFT_KEY = "vibeops.ticketDraft";

export type RecentSession = {
  ref: string;
  program: string;
  title: string;
  folder: string | null;
  projectId: string | null;
  endedAt: string;
  stopped: string | null;
  why: string | null;
};

export function recentSessions(projectId: string) {
  return api.get(`/sessions/recent?projectId=${encodeURIComponent(projectId)}`) as Promise<{ sessions: RecentSession[] }>;
}

export async function handoverText(ref: string): Promise<string> {
  const res = await api.get(`/sessions/handover?ref=${encodeURIComponent(ref)}`) as { text: string };
  return res.text;
}

export function continueChat(ref: string, o: { projectId?: string | null; model?: string } = {}) {
  return api.post("/chat/sessions", {
    continueFrom: ref,
    ...(o.projectId ? { projectId: o.projectId } : {}),
    ...(o.model ? { model: o.model } : {}),
  }) as Promise<ChatSession>;
}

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
    const models = r.models?.length ? r.models : getKnownModelsForAgent(r.agent).map((k) => ({ name: k.id || k.name, toolCapable: r.toolCapable, efforts: [] as string[] }));
    return (models.length ? models : [{ name: "", toolCapable: r.toolCapable, efforts: [] as string[] }]).map((m) => ({
      value: `${r.agent}::${m.name}`,
      label: `${r.agent} / ${m.name || "default"}`,
      tools: m.toolCapable ?? r.toolCapable,
      files: r.files,
      secrets: r.secrets,
      levels: r.levels,
      levelReasons: r.levelReasons,
      efforts: m.efforts ?? [],
    }));
  });
}

// Old sessions store a bare model name ("sonnet"); a model outside the list is never sent.
export function resolveModel(options: ModelOption[], ...wanted: (string | null | undefined)[]): ModelOption | undefined {
  for (const w of wanted) {
    if (!w) continue;
    const { model: bare, effort } = splitEffort(w);
    if (!bare) continue;
    // "agent::" is an agent that takes no model: a chat stored with one stays with it.
    const hit = options.find((o) => o.value === bare) ?? (bare.includes("::") ? options.find((o) => o.value === `${bare.split("::")[0]}::`) : options.find((o) => o.value.endsWith(`::${bare}`)));
    if (hit) {
      return effort && hit.efforts?.includes(effort)
        ? { ...hit, value: withEffort(hit.value, effort) }
        : hit;
    }
  }
  return options[0];
}

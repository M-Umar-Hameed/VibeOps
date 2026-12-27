import { apiFetch } from "./client.js";
import type { Hit } from "./types.js";

export type MapKind = "decision" | "rule" | "note" | "handoff" | "session" | "repo" | "vault" | "ticket" | "chat";
export type MapBrain = { projectId: string | null; name: string; documents: number; kinds: Record<MapKind, number>; newest: string | null; copyOf?: string };
export type MapLink = { a: string; b: string; strength: number; kind: "main" | "similar" | "copy" };
export type KnowledgeMap = { brains: MapBrain[]; links: MapLink[]; empty: number };
export type MapEntry = { kind: MapKind; ref: string; title: string | null; date: string };
export type BrainDetail = { projectId: string | null; kinds: { kind: MapKind; count: number; entries: MapEntry[] }[] };
export type SharedPair = { a: Omit<MapEntry, "date">; b: Omit<MapEntry, "date">; score: number };
export type Points = { total: number; points: [kind: MapKind, ref: string, title: string | null, date: string][] };
export type Near = { kind: MapKind; ref: string; title: string | null; projectId: string | null; project: string; score: number };
export type Entry = {
  kind: MapKind; ref: string; title: string | null; date: string; until: string | null;
  by: string | null; origin: "person" | "agent" | "session" | null; projectId: string | null; project: string;
  about:
    | { text: string; markdown: boolean }
    | { text: string; reason: string | null; domain: string | null; replaced: { date: string; by: string } | null }
    | { program: string; first: string | null; last: string | null }
    | { model: string; messages: number; first: string | null; last: string | null; chatId: string }
    | { status: string; priority: string; text: string; comments: { by: string; date: string; text: string }[]; runs: { status: string; stage: string; date: string }[] };
  holds: { pieces: number; words: number };
  use: { found: number; last: string | null };
  near: Near[];
};
export type Content = { pieces: { index: number; role: string | null; text: string; date: string }[]; next: number | null };

export type BrainHead = { name: string; documents: number; newLast30: number; lastUsed: string | null };
export type DecisionItem = {
  ref: string; kind: "decision" | "rule"; text: string; reason: string | null;
  date: string; by: string; domain: string | null; replaced: { date: string } | null;
};
export type BrainDecisions = { total: number; domains: string[]; items: DecisionItem[] };
export type TopicEntry = { kind: MapKind; ref: string; title: string | null };
export type TopicGroup = { name: string; count: number; typical: TopicEntry[]; members: TopicEntry[] };
export type BrainTopics = { tooLittle: true; count: number } | { tooLittle: false; total: number; groups: TopicGroup[] };
export type UseEntry = { kind: MapKind; ref: string; title: string | null; count: number };
export type NeverEntry = { kind: MapKind; ref: string; title: string | null; date: string };
export type BrainUse = { since: string | null; top: UseEntry[]; neverCount: number; never: NeverEntry[] };
export type GapItem = { text: string; words: string[]; count: number; last: string; callers: string[] };
export type BrainGaps = { logText: true; count: number; items: GapItem[] } | { logText: false; count: number; last: string | null };
export type GrowthWeek = { week: string; count: number };
export type BrainGrowth = { weeks: GrowthWeek[]; busiest: GrowthWeek | null };
export type ConnectionItem = { other: string; name: string; percent: number };
export type BrainConnections = { items: ConnectionItem[] };
export type OriginKind = { kind: MapKind; count: number; newest: string | null };
export type OriginSource = { source: string; count: number; newest: string | null; stale: boolean; since: string | null };
export type BrainOrigin = { kinds: OriginKind[]; sources: OriginSource[] };

const brainUrl = (id: string, section: string) => `/knowledge/brain/${encodeURIComponent(id)}/${section}`;

export const knowledge = {
  search: (q: string, limit?: number, projectId?: string | null) =>
    apiFetch("/knowledge", { query: { q, limit: limit?.toString(), project: projectId ?? undefined } }) as Promise<Hit[] & { wordsOnly?: true }>,
  getSource: (kind: string, ref: string) =>
    apiFetch("/knowledge/source", { query: { kind, ref } }) as Promise<{ text: string }>,
  forgetSession: (ref: string) =>
    apiFetch("/knowledge/sessions", { method: "DELETE", query: { ref } }) as Promise<{ removed: number }>,
  map: () => apiFetch("/knowledge/map") as Promise<KnowledgeMap>,
  brain: (id: string) => apiFetch(`/knowledge/map/${encodeURIComponent(id)}`) as Promise<BrainDetail>,
  shared: (a: string, b: string) => apiFetch("/knowledge/map/shared", { query: { a, b } }) as Promise<SharedPair[]>,
  points: (id: string) => apiFetch(`/knowledge/map/${encodeURIComponent(id)}/points`) as Promise<Points>,
  entry: (kind: MapKind, ref: string) => apiFetch("/knowledge/entry", { query: { kind, ref } }) as Promise<Entry>,
  content: (kind: MapKind, ref: string, from: number) =>
    apiFetch("/knowledge/entry/content", { query: { kind, ref, from: String(from) } }) as Promise<Content>,
  brainPage: {
    head: (id: string) => apiFetch(brainUrl(id, "head")) as Promise<BrainHead>,
    decisions: (id: string, opts?: { domain?: string; offset?: number }) =>
      apiFetch(brainUrl(id, "decisions"), {
        query: {
          ...(opts?.domain ? { domain: opts.domain } : {}),
          ...(opts?.offset ? { offset: String(opts.offset) } : {}),
        },
      }) as Promise<BrainDecisions>,
    topics: (id: string) => apiFetch(brainUrl(id, "topics")) as Promise<BrainTopics>,
    use: (id: string, offset?: number) =>
      apiFetch(brainUrl(id, "use"), offset ? { query: { offset: String(offset) } } : undefined) as Promise<BrainUse>,
    gaps: (id: string) => apiFetch(brainUrl(id, "gaps")) as Promise<BrainGaps>,
    growth: (id: string) => apiFetch(brainUrl(id, "growth")) as Promise<BrainGrowth>,
    connections: (id: string) => apiFetch(brainUrl(id, "connections")) as Promise<BrainConnections>,
    origin: (id: string) => apiFetch(brainUrl(id, "origin")) as Promise<BrainOrigin>,
    setLogText: (on: boolean) =>
      apiFetch("/knowledge/brain/log-query-text", { method: "POST", body: { on } }) as Promise<{ logQueryText: boolean }>,
  },
};

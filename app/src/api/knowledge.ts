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

export const knowledge = {
  search: (q: string, limit?: number, projectId?: string | null) =>
    apiFetch("/knowledge", { query: { q, limit: limit?.toString(), project: projectId ?? undefined } }) as Promise<Hit[] & { wordsOnly?: true }>,
  getSource: (kind: string, ref: string) =>
    apiFetch("/knowledge/source", { query: { kind, ref } }) as Promise<{ text: string }>,
  map: () => apiFetch("/knowledge/map") as Promise<KnowledgeMap>,
  brain: (id: string) => apiFetch(`/knowledge/map/${encodeURIComponent(id)}`) as Promise<BrainDetail>,
  shared: (a: string, b: string) => apiFetch("/knowledge/map/shared", { query: { a, b } }) as Promise<SharedPair[]>,
  points: (id: string) => apiFetch(`/knowledge/map/${encodeURIComponent(id)}/points`) as Promise<Points>,
  entry: (kind: MapKind, ref: string) => apiFetch("/knowledge/entry", { query: { kind, ref } }) as Promise<Entry>,
  content: (kind: MapKind, ref: string, from: number) =>
    apiFetch("/knowledge/entry/content", { query: { kind, ref, from: String(from) } }) as Promise<Content>,
};

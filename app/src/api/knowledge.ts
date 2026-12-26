import { apiFetch } from "./client.js";
import type { Hit } from "./types.js";

export type MapKind = "decision" | "rule" | "note" | "handoff" | "session" | "repo" | "vault" | "ticket" | "chat";
export type MapBrain = { projectId: string | null; name: string; documents: number; kinds: Record<MapKind, number>; newest: string | null; copyOf?: string };
export type MapLink = { a: string; b: string; strength: number; kind: "main" | "similar" | "copy" };
export type KnowledgeMap = { brains: MapBrain[]; links: MapLink[]; empty: number };
export type MapEntry = { kind: MapKind; ref: string; title: string | null; date: string };
export type BrainDetail = { projectId: string | null; kinds: { kind: MapKind; count: number; entries: MapEntry[] }[] };
export type SharedPair = { a: Omit<MapEntry, "date">; b: Omit<MapEntry, "date">; score: number };

export const knowledge = {
  search: (q: string, limit?: number, projectId?: string | null) =>
    apiFetch("/knowledge", { query: { q, limit: limit?.toString(), project: projectId ?? undefined } }) as Promise<Hit[] & { wordsOnly?: true }>,
  getSource: (kind: string, ref: string) =>
    apiFetch("/knowledge/source", { query: { kind, ref } }) as Promise<{ text: string }>,
  map: () => apiFetch("/knowledge/map") as Promise<KnowledgeMap>,
  brain: (id: string) => apiFetch(`/knowledge/map/${encodeURIComponent(id)}`) as Promise<BrainDetail>,
  shared: (a: string, b: string) => apiFetch("/knowledge/map/shared", { query: { a, b } }) as Promise<SharedPair[]>,
};

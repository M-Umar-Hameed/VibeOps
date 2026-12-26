import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { api } from "../../lib/api.js";
import type { QueryClient } from "@tanstack/react-query";
import { MODEL_KEY, type Freedom, type Output, type Proposal, type Step } from "../../api/chat.js";

export type Attached = { id: string; name: string; markdown: string; previewUrl?: string; loading?: boolean };
export type Outgoing = { key: number; body: string; replaceFrom?: string; model?: string };
export type Draft = {
  text: string;
  files: Attached[];
  fileError?: string;
  error?: string;
  stopError?: boolean;
  replaceFrom?: string;
  // What stood in the field when an edit started.
  kept?: { text: string; files: Attached[] };
  model?: string;
  project?: string;
  freedom?: Freedom;
  queue: Outgoing[];
  notSent: (Outgoing & { error: string })[];
  sending?: Outgoing;
  turn?: string;
  stopping?: boolean;
};

const EMPTY: Draft = { text: "", files: [], queue: [], notSent: [] };
const drafts = new Map<string, Draft>();
const listeners = new Set<() => void>();
let lastKey = 0;

// What the owner typed survives a reload.
const STORE = "vibeops.chatDrafts";

function load() {
  try {
    for (const [id, kept] of Object.entries(JSON.parse(sessionStorage.getItem(STORE) ?? "{}") as Record<string, Draft>)) {
      const d = { ...EMPTY, ...kept };
      // A chat that was never created has nowhere to send its queue to.
      if (id === "new") Object.assign(d, { text: [...d.queue.map((q) => q.body), d.text].filter(Boolean).join("\n\n"), queue: [] });
      drafts.set(id, d);
      lastKey = Math.max(lastKey, ...[...d.queue, ...d.notSent].map((o) => o.key));
    }
  } catch { /* unreadable storage: start empty */ }
}
load();

const bare = ({ previewUrl: _, ...f }: Attached) => f;
const stored = (files: Attached[]) => files.filter((f) => !f.loading).map(bare);

function changed() {
  const kept = [...drafts]
    .filter(([, d]) => d.text || d.files.length || d.queue.length || d.notSent.length || d.kept)
    .map(([id, { text, files, queue, notSent, replaceFrom, kept }]) =>
      [id, { text, files: stored(files), queue, notSent, replaceFrom, kept: kept && { text: kept.text, files: stored(kept.files) } }]);
  try { sessionStorage.setItem(STORE, JSON.stringify(Object.fromEntries(kept))); } catch { /* full: memory only */ }
  listeners.forEach((l) => l());
}

export const startEdit = (id: string, replaceFrom: string, text: string, files: Attached[]) =>
  patchDraft(id, (d) => ({ text, files, replaceFrom, kept: d.replaceFrom ? d.kept : { text: d.text, files: d.files } }));
export const endEdit = (id: string) =>
  patchDraft(id, (d) => ({ text: "", files: [], ...d.kept, kept: undefined, replaceFrom: undefined }));
export const nextKey = () => ++lastKey;
export const getDraft = (id: string) => drafts.get(id) ?? EMPTY;
export function patchDraft(id: string, change: Partial<Draft> | ((d: Draft) => Partial<Draft>)) {
  const d = getDraft(id);
  drafts.set(id, { ...d, ...(typeof change === "function" ? change(d) : change) });
  changed();
}
// An upload ends where its entry is now: the draft of a new chat, or set aside for an edit. A removed entry stays removed.
export function settleFile(fileId: string, done?: Attached) {
  const settle = (files: Attached[]) => files.flatMap((f) => (f.id !== fileId ? [f] : done ? [done] : []));
  for (const [id, d] of drafts) drafts.set(id, { ...d, files: settle(d.files), kept: d.kept && { ...d.kept, files: settle(d.kept.files) } });
  changed();
}
export function dropDraft(id: string) {
  drafts.delete(id);
  changed();
}
export const resetChatStore = () => { drafts.clear(); sessionStorage.removeItem(STORE); };
const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };
export const useDraft = (id: string) => useSyncExternalStore(subscribe, () => getDraft(id));

let queuedIds: string[] = [];
export const useQueuedChats = () => useSyncExternalStore(subscribe, () => {
  const ids = [...drafts].filter(([id, d]) => id !== "new" && d.queue.length).map(([id]) => id);
  if (ids.join() !== queuedIds.join()) queuedIds = ids;
  return queuedIds;
});

export async function postMessage(client: QueryClient, id: string, out: Outgoing, chosen: string) {
  if (chosen) localStorage.setItem(MODEL_KEY, chosen);
  patchDraft(id, { sending: out, error: undefined });
  try {
    const res = (await api.post(`/chat/sessions/${id}/messages`, {
      body: out.body,
      ...(chosen ? { model: chosen } : {}),
      ...(out.replaceFrom ? { replaceFrom: out.replaceFrom } : {}),
    })) as { turn?: string; error?: string };
    if (res.error) throw new Error(res.error);
    await client.invalidateQueries({ queryKey: ["chat", "session", id], refetchType: "all" }, { throwOnError: true }).catch(() => {});
    patchDraft(id, { sending: undefined, turn: res.turn });
    void client.invalidateQueries({ queryKey: ["chat", "sessions"] });
  } catch (e: any) {
    patchDraft(id, (d) => ({ sending: undefined, notSent: [...d.notSent, { ...out, error: e.message || "Failed to send message" }] }));
  }
}

export type Live = { turn: string; text: string; steps: Step[]; proposals: Proposal[] };

// Long poll of one running turn. onEnd must throw when the finished turn could not be loaded, so it is tried again.
export function useTurn(sessionId: string | null, turn: string | null, onEnd: (sid: string, turn: string) => Promise<void>) {
  const [live, setLive] = useState<Live | null>(null);
  const [lost, setLost] = useState(false);
  const endRef = useRef(onEnd);
  endRef.current = onEnd;

  useEffect(() => {
    setLost(false);
    if (!sessionId || !turn) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    const sleep = (ms: number) => new Promise<void>((r) => { timer = setTimeout(r, ms); });
    const acc: Live = { turn, text: "", steps: [], proposals: [] };
    let after = 0;
    let failures = 0;
    const abort = new AbortController();
    setLive({ ...acc });
    void (async () => {
      while (alive) {
        try {
          const started = Date.now();
          const res = (await api.get(`/chat/sessions/${sessionId}/output?turn=${turn}&after=${after}&wait=20`, abort.signal)) as Output;
          if (!alive) return;
          failures = 0;
          setLost(false);
          if (getDraft(sessionId).stopError) patchDraft(sessionId, { error: undefined, stopError: false });
          const events = res.turn === turn && res.next > after ? res.events ?? [] : [];
          for (const e of events) {
            if (e.t === "text") acc.text += e.s;
            else if (e.t === "step") {
              const i = acc.steps.findIndex((s) => s.id === e.step.id);
              acc.steps = i < 0 ? [...acc.steps, e.step] : acc.steps.map((s, j) => (j === i ? e.step : s));
            } else acc.proposals = [...acc.proposals, e.proposal];
          }
          after = res.next;
          if (events.length) setLive({ ...acc });
          if (res.status !== "running" || res.turn !== turn) {
            await endRef.current(sessionId, turn);
            return;
          }
          // A server that answers at once must not turn this into a busy loop.
          if (!events.length && Date.now() - started < 500) await sleep(500);
        } catch {
          if (!alive) return;
          setLost(true);
          await sleep(Math.min(1000 * 2 ** failures++, 8000));
        }
      }
    })();
    return () => { alive = false; clearTimeout(timer); abort.abort(); };
  }, [sessionId, turn]);

  return { live: live?.turn === turn ? live : null, lost };
}

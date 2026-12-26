import { useSyncExternalStore } from "react";
import { QueryClient, type QueryKey } from "@tanstack/react-query";
import { queryClient } from "./queryClient.js";
import { getSettings } from "../settings.js";

export type EventType = "run.stage" | "run.settled" | "ticket.changed" | "engine.changed" | "chat.changed" | "chat.question" | "database.cleanup";

// One mapping table: event type -> query keys to invalidate. run.settled also
// refreshes the sandbox verdict (the 1s output poll can miss the terminal
// status) and recovery, so its poller can retire while the stream is connected.
export const INVALIDATIONS: Record<EventType, QueryKey[]> = {
  "run.stage": [["forge", "runs"], ["forge", "tickets"], ["jobs"]],
  "run.settled": [["forge", "runs"], ["forge", "tickets"], ["forge", "sandbox"], ["forge", "recovery"], ["tickets"], ["jobs"]],
  "ticket.changed": [["tickets"], ["ticket"], ["history"], ["comments"], ["forge", "tickets"], ["jobs"]],
  "engine.changed": [["local-engine"]],
  "chat.changed": [["chat", "session"], ["chat", "sessions"], ["chat", "copy"]],
  "chat.question": [["chat", "questions"], ["chat", "sessions"]],
  "database.cleanup": [],
};

export function applyInvalidation(client: QueryClient, type: EventType): void {
  for (const key of INVALIDATIONS[type] ?? []) client.invalidateQueries({ queryKey: key });
}

let connected = false;
let streamDown = false;
const subs = new Set<() => void>();
function setConnected(v: boolean) {
  const down = es !== null && !v;
  if (v === connected && down === streamDown) return;
  connected = v;
  streamDown = down;
  subs.forEach((f) => f());
}
function subscribe(cb: () => void) { subs.add(cb); return () => subs.delete(cb); }

export function useStreamConnected(): boolean {
  return useSyncExternalStore(subscribe, () => connected, () => false);
}

// True only after a started stream has dropped; false before the first open and after stop.
export function useStreamDown(): boolean {
  return useSyncExternalStore(subscribe, () => streamDown, () => false);
}

let cleaning = false;
function setCleaning(v: boolean) {
  if (v === cleaning) return;
  cleaning = v;
  subs.forEach((f) => f());
}
// True while the server tidies its database and answers nothing.
export function useCleaning(): boolean {
  return useSyncExternalStore(subscribe, () => cleaning, () => false);
}

type ESImpl = new (url: string) => EventSource;
let ESImpl: ESImpl | undefined = (globalThis as { EventSource?: ESImpl }).EventSource;
export function setEventSourceImpl(impl: ESImpl) { ESImpl = impl; }

let es: EventSource | null = null;
let starting = false;

// Idempotent; app-lifetime stream (no stop on unmount). StrictMode double-mount
// is a no-op via the es/starting guard. No-op where EventSource is absent (jsdom).
export async function startEventStream(client: QueryClient = queryClient): Promise<void> {
  if (es || starting || !ESImpl) return;
  starting = true;
  try {
    const { baseUrl, apiKey } = await getSettings();
    if (es) return;
    es = new ESImpl(`${baseUrl}/events?access_token=${encodeURIComponent(apiKey)}`);
    // (Re)open: changes made while the stream was down were never pushed.
    es.onopen = () => { setConnected(true); setCleaning(false); applyInvalidation(client, "ticket.changed"); applyInvalidation(client, "engine.changed"); applyInvalidation(client, "chat.changed"); };
    es.onerror = () => setConnected(false); // EventSource auto-reconnects; onopen re-fires
    for (const type of Object.keys(INVALIDATIONS) as EventType[]) {
      if (type !== "database.cleanup") es.addEventListener(type, () => applyInvalidation(client, type));
    }
    es.addEventListener("database.cleanup", (e) => setCleaning(JSON.parse((e as MessageEvent).data).running));
  } finally {
    starting = false;
  }
}

export function stopEventStream(): void {
  es?.close();
  es = null;
  starting = false;
  setConnected(false);
  setCleaning(false);
}

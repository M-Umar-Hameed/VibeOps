// The turns that run now: what the gate and the turn code both need, so that neither has to import the other.
import type { Proposal, Step } from "../db/schema.js";

export type ChatEvent = { t: "text"; s: string } | { t: "step"; step: Step } | { t: "proposal"; proposal: Proposal };

// served: events up to here were handed out and must not change any more.
export type Live = { turn: string; events: ChatEvent[]; status: "running" | "idle"; served: number; chars: number; waiters: Set<() => void> };

export const running = new Set<string>();
export const stops = new Map<string, AbortController>();
export const limitControls = new Map<string, { pause: () => void; resume: () => void; clear: () => void }>();
export const live = new Map<string, Live>();

export function isRunning(sessionId: string) {
  return running.has(sessionId);
}

export function liveTurn(sessionId: string): string | null {
  return running.has(sessionId) ? live.get(sessionId)?.turn ?? null : null;
}

export function getTurnSignal(sessionId: string): AbortSignal | undefined {
  return stops.get(sessionId)?.signal;
}

export function pauseTurnLimit(sessionId: string): void {
  limitControls.get(sessionId)?.pause();
}

export function resumeTurnLimit(sessionId: string): void {
  limitControls.get(sessionId)?.resume();
}

export function lastAgentSentence(sessionId: string): string | null {
  if (!running.has(sessionId)) return null;
  const l = live.get(sessionId);
  if (!l) return null;
  const full = l.events.filter((e): e is { t: "text"; s: string } => e.t === "text").map((e) => e.s).join("").trim();
  if (!full) return null;
  const parts = full.split(/(?<=[.!?])\s+|\r?\n+/).map((p) => p.trim()).filter(Boolean);
  const last = parts.at(-1);
  return last ? last.slice(-500) : null;
}

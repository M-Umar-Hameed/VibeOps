import { useEffect, useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "./api.js";
import { go } from "../components/Markdown.js";
import { listSessions, type ListedSession, type Meta, type Question, type SessionDetail } from "../api/chat.js";
import { hasTauri } from "./tauri.js";

export const NOTIFY_KEY = "vibeops.notify";
const LONG_TURN_MS = 30_000;

export function getNotifyEnabled(): boolean {
  try {
    return localStorage.getItem(NOTIFY_KEY) !== "false";
  } catch {
    return true;
  }
}

export function setNotifyEnabled(on: boolean): void {
  try {
    localStorage.setItem(NOTIFY_KEY, on ? "true" : "false");
  } catch {
    // ignore storage errors
  }
}

export type NotifyDeps = {
  inFront: () => boolean;
  openId: () => string | null;
  enabled: () => boolean;
  show: (title: string, body: string, onClick: () => void) => void;
  detail: (id: string) => Promise<Meta | null | undefined>;
  question: (id: string) => Promise<string | null | undefined>;
  requestPermission?: () => void | Promise<unknown>;
  focus?: () => void;
  now: () => number;
  open: (id: string) => void;
};

type Snap = {
  state: ListedSession["state"];
  running: boolean;
  runStart: number | null;
  stamp: string;
};

const stampOf = (s: ListedSession) => s.updatedAt ?? s.createdAt;
const firstLine = (text?: string) => text?.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? "error";

export function createNotifier(deps: NotifyDeps) {
  const prev = new Map<string, Snap>();
  const sent = new Set<string>();
  let seeded = false;
  let askedPermission = false;

  const canNotify = (id: string) =>
    deps.enabled() && !deps.inFront() && !(deps.inFront() && id === deps.openId());

  const emit = (key: string, id: string, title: string, body: string) => {
    if (sent.has(key) || !canNotify(id)) return;
    sent.add(key);
    deps.show(title, body, () => {
      if (deps.focus) deps.focus();
      else if (typeof window !== "undefined") window.focus();
      deps.open(id);
    });
  };

  const feed = (sessions: ListedSession[]) => {
    const now = deps.now();

    if (!seeded) {
      seeded = true;
      for (const s of sessions) {
        const working = s.running || s.state === "works" || s.state === "needs";
        prev.set(s.id, { state: s.state, running: s.running, runStart: working ? now : null, stamp: stampOf(s), });
      }
      return;
    }

    for (const s of sessions) {
      const stamp = stampOf(s);
      const was = prev.get(s.id);
      const wasWorking = !!was && (was.running || was.state === "works");
      const nowWorking = s.running || s.state === "works";
      const runStart = nowWorking || s.state === "needs" ? (was?.runStart ?? now) : null;

      // (a) A question opened.
      if (s.state === "needs" && was?.state !== "needs") {
        if (deps.enabled() && !askedPermission && deps.requestPermission) {
          askedPermission = true;
          void Promise.resolve(deps.requestPermission()).catch(() => {});
        }
        const key = `${s.id}:question:${stamp}`;
        if (!sent.has(key) && canNotify(s.id)) {
          sent.add(key);
          void deps.question(s.id).then(
            (summary) => {
              const body = summary ? `Needs an answer: ${summary}` : "Needs an answer";
              deps.show(s.title, body, () => {
                if (deps.focus) deps.focus();
                else if (typeof window !== "undefined") window.focus();
                deps.open(s.id);
              });
            },
            () => { sent.delete(key); },
          );
        }
      } else if (wasWorking && !nowWorking && s.state !== "needs") {
        // (b) A running turn ended, or (c) a build started from a chat ended.
        const elapsed = was.runStart !== null ? now - was.runStart : 0;
        const turnKey = `${s.id}:turn:${stamp}`;
        if (canNotify(s.id)) {
          void deps.detail(s.id).then(
            (meta) => {
              const b = meta?.build;
              if (b && (b.status === "passed" || b.status === "failed" || b.status === "rejected")) {
                const buildKey = `${s.id}:build:${b.runId || stamp}:${b.status}`;
                const body = b.status === "passed" ? "Build passed, waits for you" : `Failed: ${firstLine(meta?.error)}`;
                emit(buildKey, s.id, s.title, body);
                return;
              }
              if (elapsed > LONG_TURN_MS) {
                const body = meta && meta.status !== "ok" ? `Failed: ${firstLine(meta.error)}` : "Finished";
                emit(turnKey, s.id, s.title, body);
              }
            },
            () => {},
          );
        }
      } else if (!nowWorking && s.state !== "needs" && s.last === "assistant" && was && stamp !== was.stamp) {
        // (c) Assistant message updated outside a tracked running turn (e.g. build result posted).
        if (canNotify(s.id)) {
          void deps.detail(s.id).then(
            (meta) => {
              const b = meta?.build;
              if (b && (b.status === "passed" || b.status === "failed" || b.status === "rejected")) {
                const buildKey = `${s.id}:build:${b.runId || stamp}:${b.status}`;
                const body = b.status === "passed" ? "Build passed, waits for you" : `Failed: ${firstLine(meta?.error)}`;
                emit(buildKey, s.id, s.title, body);
              }
            },
            () => {},
          );
        }
      }

      prev.set(s.id, { state: s.state, running: s.running, runStart, stamp });
    }
  };

  return { feed };
}

function browserNotification(): typeof Notification | undefined {
  return typeof window !== "undefined" && "Notification" in window ? window.Notification : undefined;
}

function focusWindow() {
  if (typeof window !== "undefined") window.focus();
  if (hasTauri()) {
    void import("@tauri-apps/api/window")
      .then(({ getCurrentWindow }) => getCurrentWindow().setFocus())
      .catch(() => {});
  }
}

export function useNotifier(): void {
  const notifier = useMemo(() => createNotifier({
    inFront: () => document.visibilityState === "visible" && document.hasFocus(),
    openId: () => new URLSearchParams(window.location.search).get("s"),
    enabled: getNotifyEnabled,
    show: (title, body, onClick) => {
      const N = browserNotification();
      if (!N || N.permission !== "granted") return;
      const n = new N(title, { body });
      n.onclick = () => {
        onClick();
        n.close?.();
      };
    },
    requestPermission: () => {
      const N = browserNotification();
      if (!N || N.permission !== "default") return;
      return N.requestPermission();
    },
    detail: async (id) => {
      const res = (await api.get(`/chat/sessions/${id}`)) as SessionDetail;
      return [...(res.messages ?? [])].reverse().find((m) => m.role === "assistant")?.meta ?? null;
    },
    question: async (id) => {
      const res = (await api.get(`/chat/sessions/${id}/questions`)) as { questions?: Question[] };
      return res.questions?.find((q) => q.status === "open")?.summary ?? null;
    },
    focus: focusWindow,
    now: () => Date.now(),
    open: (id) => go(`/chat?s=${encodeURIComponent(id)}`),
  }), []);

  const query = useQuery({
    queryKey: ["chat", "sessions", "watch"],
    queryFn: () => listSessions(""),
    refetchInterval: (q) => (q.state.data?.sessions?.some((s) => s.running) ? 5000 : false),
  });

  useEffect(() => {
    const sessions = query.data?.sessions;
    if (!sessions) return;
    notifier.feed(sessions);
    const needs = sessions.filter((s) => s.state === "needs").length;
    document.title = needs > 0 ? `(${needs}) VibeOps` : "VibeOps";
  }, [query.data, notifier]);
}

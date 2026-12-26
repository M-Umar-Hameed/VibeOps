import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createNotifier, getNotifyEnabled, NOTIFY_KEY, setNotifyEnabled, type NotifyDeps } from "./notify.js";
import type { ListedSession, Meta } from "../api/chat.js";

const session = (over: Partial<ListedSession> = {}): ListedSession => ({
  id: "s1",
  title: "Fix login",
  model: "agent-a::model-a",
  projectId: "p1",
  running: false,
  last: null,
  state: null,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
  ...over,
});

const flush = () => new Promise((r) => setTimeout(r, 0));

function makeNotifier(over: Partial<NotifyDeps> = {}) {
  let time = 1_000_000;
  const show = vi.fn();
  const open = vi.fn();
  const focus = vi.fn();
  const requestPermission = vi.fn();
  const detail = vi.fn(async (_id: string): Promise<Meta | null> => ({ status: "ok" }));
  const question = vi.fn(async (_id: string): Promise<{ id: string; summary: string } | null> => ({ id: "q1", summary: "Allow running tests" }));
  const notifier = createNotifier({
    inFront: () => false,
    enabled: () => true,
    show,
    detail,
    question,
    requestPermission,
    focus,
    now: () => time,
    open,
    ...over,
  });
  return {
    notifier,
    show,
    open,
    focus,
    requestPermission,
    detail,
    question,
    advance: (ms: number) => { time += ms; },
  };
}

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
});

test("a question that opens in the background notifies once with the question summary", async () => {
  const n = makeNotifier();
  n.notifier.feed([session({ state: null })]);
  n.notifier.feed([session({ state: "needs", running: true, updatedAt: "2026-01-01T00:01:00Z" })]);
  await flush();

  expect(n.show).toHaveBeenCalledTimes(1);
  expect(n.show).toHaveBeenCalledWith("Fix login", "Needs an answer: Allow running tests", expect.any(Function));

  n.notifier.feed([session({ state: "needs", running: true, updatedAt: "2026-01-01T00:01:00Z" })]);
  await flush();
  expect(n.show).toHaveBeenCalledTimes(1);

  // Even if state flips back to null and needs again for the same stamp, no duplicate.
  n.notifier.feed([session({ state: null, running: false, updatedAt: "2026-01-01T00:01:00Z" })]);
  n.notifier.feed([session({ state: "needs", running: true, updatedAt: "2026-01-01T00:01:00Z" })]);
  await flush();
  expect(n.show).toHaveBeenCalledTimes(1);

  // The next question of the same turn is a new one.
  n.question.mockResolvedValue({ id: "q2", summary: "npm test" });
  n.notifier.feed([session({ state: "works", running: true, updatedAt: "2026-01-01T00:01:00Z" })]);
  n.notifier.feed([session({ state: "needs", running: true, updatedAt: "2026-01-01T00:01:00Z" })]);
  await flush();
  expect(n.show).toHaveBeenCalledTimes(2);
  expect(n.show).toHaveBeenLastCalledWith("Fix login", "Needs an answer: npm test", expect.any(Function));
});

test("a turn running longer than 30 seconds notifies Finished; 29 seconds notifies nothing", async () => {
  const longRun = makeNotifier();
  longRun.notifier.feed([session({ running: false })]);
  longRun.notifier.feed([session({ running: true, state: "works", updatedAt: "2026-01-01T00:00:10Z" })]);
  longRun.advance(31_000);
  longRun.notifier.feed([session({ running: false, state: null, last: "assistant", updatedAt: "2026-01-01T00:00:41Z" })]);
  await flush();
  expect(longRun.show).toHaveBeenCalledTimes(1);
  expect(longRun.show).toHaveBeenCalledWith("Fix login", "Finished", expect.any(Function));

  const shortRun = makeNotifier();
  shortRun.notifier.feed([session({ running: false })]);
  shortRun.notifier.feed([session({ running: true, state: "works", updatedAt: "2026-01-01T00:00:10Z" })]);
  shortRun.advance(29_000);
  shortRun.notifier.feed([session({ running: false, state: null, last: "assistant", updatedAt: "2026-01-01T00:00:39Z" })]);
  await flush();
  expect(shortRun.show).not.toHaveBeenCalled();
});

test("a failed long turn notifies with only the first line of the error", async () => {
  const n = makeNotifier({
    detail: async () => ({ status: "failed", error: "process exited 1\nsecond line\nstack trace" }),
  });
  n.notifier.feed([session({ running: true, state: "works" })]);
  n.advance(31_000);
  n.notifier.feed([session({ running: false, state: null, last: "assistant", updatedAt: "2026-01-01T00:00:31Z" })]);
  await flush();

  expect(n.show).toHaveBeenCalledTimes(1);
  expect(n.show).toHaveBeenCalledWith("Fix login", "Failed: process exited 1", expect.any(Function));
});

test("a build started from a chat notifies when it passes or fails", async () => {
  const passed = makeNotifier({
    detail: async () => ({ status: "ok", build: { ticketId: "t1", runId: "r1", status: "passed" } }),
  });
  passed.notifier.feed([session({ running: false, last: "assistant", updatedAt: "2026-01-01T00:00:00Z" })]);
  passed.notifier.feed([session({ running: false, last: "assistant", updatedAt: "2026-01-01T00:02:00Z" })]);
  await flush();
  expect(passed.show).toHaveBeenCalledTimes(1);
  expect(passed.show).toHaveBeenCalledWith("Fix login", "Build passed, waits for you", expect.any(Function));

  // Same build runId/status on a later stamp does not notify twice.
  passed.notifier.feed([session({ running: false, last: "assistant", updatedAt: "2026-01-01T00:03:00Z" })]);
  await flush();
  expect(passed.show).toHaveBeenCalledTimes(1);

  const failed = makeNotifier({
    detail: async () => ({ status: "failed", error: "review rejected\ndetails", build: { ticketId: "t1", runId: "r2", status: "rejected" } }),
  });
  failed.notifier.feed([session({ running: true, state: "works" })]);
  failed.advance(5_000);
  failed.notifier.feed([session({ running: false, state: null, last: "assistant", updatedAt: "2026-01-01T00:02:00Z" })]);
  await flush();
  expect(failed.show).toHaveBeenCalledTimes(1);
  expect(failed.show).toHaveBeenCalledWith("Fix login", "Failed: review rejected", expect.any(Function));
});

test("does not notify when the window is in front", async () => {
  const front = makeNotifier({ inFront: () => true });
  front.notifier.feed([session({ state: null })]);
  front.notifier.feed([session({ state: "needs", updatedAt: "2026-01-01T00:01:00Z" })]);
  await flush();
  expect(front.show).not.toHaveBeenCalled();
});

test("does not notify or ask permission when switched off", async () => {
  const n = makeNotifier({ enabled: () => false });
  n.notifier.feed([session({ state: null })]);
  n.notifier.feed([session({ state: "needs", updatedAt: "2026-01-01T00:01:00Z" })]);
  await flush();
  expect(n.show).not.toHaveBeenCalled();
  expect(n.requestPermission).not.toHaveBeenCalled();
});

test("clicking a notification focuses the window and opens the chat", async () => {
  const n = makeNotifier();
  n.notifier.feed([session({ state: null })]);
  n.notifier.feed([session({ id: "s42", title: "Deploy check", state: "needs", updatedAt: "2026-01-01T00:01:00Z" })]);
  await flush();

  const onClick = n.show.mock.calls[0][2] as () => void;
  onClick();
  expect(n.focus).toHaveBeenCalledTimes(1);
  expect(n.open).toHaveBeenCalledWith("s42");
});

test("permission is requested once on the first opening question, not at start or on turn end", async () => {
  const n = makeNotifier();
  n.notifier.feed([session({ running: true, state: "works" })]);
  expect(n.requestPermission).not.toHaveBeenCalled();

  n.advance(31_000);
  n.notifier.feed([session({ running: false, state: null, last: "assistant", updatedAt: "2026-01-01T00:01:00Z" })]);
  await flush();
  expect(n.requestPermission).not.toHaveBeenCalled();

  n.notifier.feed([session({ state: "needs", updatedAt: "2026-01-01T00:02:00Z" })]);
  await flush();
  expect(n.requestPermission).toHaveBeenCalledTimes(1);

  n.notifier.feed([session({ id: "s2", state: "needs", updatedAt: "2026-01-01T00:03:00Z" })]);
  await flush();
  expect(n.requestPermission).toHaveBeenCalledTimes(1);
});

test("notification preference defaults to on and persists changes", () => {
  expect(getNotifyEnabled()).toBe(true);
  setNotifyEnabled(false);
  expect(localStorage.getItem(NOTIFY_KEY)).toBe("false");
  expect(getNotifyEnabled()).toBe(false);
  setNotifyEnabled(true);
  expect(getNotifyEnabled()).toBe(true);
});

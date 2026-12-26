import React from "react";
import { expect, test, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, act } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

let markdownRenders = 0;

vi.mock("../components/Markdown.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../components/Markdown.js")>();
  const Orig = actual.Markdown;
  const CountingMarkdown = function CountingMarkdown(props: React.ComponentProps<typeof Orig>) {
    markdownRenders++;
    return <Orig {...props} />;
  };
  return { ...actual, Markdown: CountingMarkdown };
});

const apiFetch = vi.fn();
vi.mock("../lib/api.js", () => ({
  api: {
    get: (p: string) => apiFetch(p, { method: "GET" }),
    post: (p: string, b?: unknown) => apiFetch(p, { method: "POST", body: b }),
    patch: (p: string, b?: unknown) => apiFetch(p, { method: "PATCH", body: b }),
    del: (p: string, b?: unknown) => apiFetch(p, { method: "DELETE", body: b }),
  },
}));
vi.mock("../context/project.js", () => ({
  useProject: () => ({ activeProjectId: "p1", projects: [{ id: "p1", name: "Shop" }], setActiveProject: () => {}, refreshProjects: async () => {} }),
}));

import { ChatScreen } from "./chat.js";
import { ChatQueue } from "../components/chat/ChatQueue.js";
import { resetChatStore } from "../components/chat/useTurn.js";

const sess = { id: "s1", title: "Long", model: "claude::sonnet", projectId: "p1", createdAt: "2026-01-01T00:00:00Z" };
const at = "2026-01-01T00:00:01Z";
const body2000 = "word ".repeat(400);
const hundredAnswers = Array.from({ length: 100 }, (_, i) => ({
  id: `a${i}`,
  role: "assistant" as const,
  body: body2000,
  createdAt: at,
  meta: { status: "ok" as const },
}));

let detail: any;
let output: (path: string) => Promise<any>;
let post: (body: any) => Promise<any>;

beforeEach(() => {
  resetChatStore();
  localStorage.clear();
  sessionStorage.clear();
  markdownRenders = 0;
  window.history.replaceState({}, "", "/chat?s=s1");
  detail = { session: sess, messages: hundredAnswers, more: false, running: false, turn: null };
  output = async () => ({ turn: null, status: "idle", next: 0, events: [] });
  post = async () => ({ turn: "t2" });
  apiFetch.mockReset();
  apiFetch.mockImplementation(async (path: string, o: any) => {
    if (path.replace("?projectId=p1", "") === "/chat/sessions" && o.method === "GET") return { sessions: [{ ...sess, updatedAt: at, running: detail.running, last: null }], more: false };
    if (path === "/chat/models") return [];
    if (path === "/chat/sessions/s1" && o.method === "GET") return detail;
    if (path.includes("/output")) return output(path);
    if (path.endsWith("/messages") && o.method === "POST") return post(o.body);
    return {};
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const deferred = () => {
  let resolve!: (v: any) => void;
  const promise = new Promise<any>((r) => { resolve = r; });
  return { promise, resolve };
};

const show = () => render(
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <ChatQueue />
    <ChatScreen />
  </QueryClientProvider>,
);

const box = () => screen.getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement;

test("one key renders no Markdown again", async () => {
  show();
  await waitFor(() => expect(markdownRenders).toBe(100));
  const before = markdownRenders;
  fireEvent.change(box(), { target: { value: "h" } });
  expect(markdownRenders).toBe(before);
});

test("a piece of the running answer renders one Markdown", async () => {
  detail = { ...detail, messages: [...hundredAnswers, { id: "u-live", role: "user", body: "go", createdAt: at }], running: true, turn: "t1" };
  const chunk = deferred();
  let calls = 0;
  output = (path) => {
    if (!path.includes("wait=")) return Promise.resolve({ turn: "t1", status: "running", next: 0, events: [] });
    return ++calls === 1 ? chunk.promise : new Promise(() => {});
  };
  show();
  await waitFor(() => expect(markdownRenders).toBe(100));
  const before = markdownRenders;
  await act(async () => {
    chunk.resolve({ turn: "t1", status: "running", next: 1, events: [{ t: "text", s: "streaming piece" }] });
  });
  expect(await screen.findByText("streaming piece")).toBeInTheDocument();
  expect(markdownRenders - before).toBe(1);
});

test("five keys in 100 ms write the storage once", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const spy = vi.spyOn(Storage.prototype, "setItem");
  const draftWrites = () => spy.mock.calls.filter(([k]) => k === "vibeops.chatDrafts");
  show();
  await screen.findByRole("textbox", { name: "Message" });
  spy.mockClear();
  for (let i = 1; i <= 5; i++) {
    fireEvent.change(box(), { target: { value: "a".repeat(i) } });
    await act(async () => { await vi.advanceTimersByTimeAsync(20); });
  }
  expect(draftWrites()).toHaveLength(0);
  await act(async () => { await vi.advanceTimersByTimeAsync(500); });
  expect(draftWrites()).toHaveLength(1);
  expect(JSON.parse(draftWrites()[0][1]).s1.text).toBe("aaaaa");
});

test("leaving or hiding the page writes pending drafts once", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const spy = vi.spyOn(Storage.prototype, "setItem");
  const draftWrites = () => spy.mock.calls.filter(([k]) => k === "vibeops.chatDrafts");
  show();
  await screen.findByRole("textbox", { name: "Message" });
  spy.mockClear();

  fireEvent.change(box(), { target: { value: "unsaved" } });
  expect(draftWrites()).toHaveLength(0);
  window.dispatchEvent(new Event("pagehide"));
  expect(draftWrites()).toHaveLength(1);
  expect(JSON.parse(draftWrites()[0][1]).s1.text).toBe("unsaved");
  await act(async () => { await vi.advanceTimersByTimeAsync(500); });
  expect(draftWrites()).toHaveLength(1);

  fireEvent.change(box(), { target: { value: "hidden" } });
  Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
  document.dispatchEvent(new Event("visibilitychange"));
  expect(draftWrites()).toHaveLength(2);
  expect(JSON.parse(draftWrites()[1][1]).s1.text).toBe("hidden");
  Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
});

test("a waiting message during a turn of ten seconds causes at most two requests", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  detail = { ...detail, running: true, turn: "t1" };
  const end = deferred();
  output = (path) => (path.includes("wait=")
    ? end.promise
    : Promise.resolve({ turn: detail.turn, status: detail.running ? "running" : "idle", next: 0, events: [] }));
  show();
  await screen.findByTestId("chat-pending");

  const queueCalls = () => apiFetch.mock.calls.filter(([p, o]) =>
    o.method === "GET" && (p === "/chat/sessions/s1" || (p.includes("/output") && !p.includes("wait="))),
  );
  apiFetch.mockClear();

  fireEvent.change(box(), { target: { value: "after" } });
  fireEvent.keyDown(box(), { key: "Enter" });
  await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
  expect(queueCalls().length).toBeLessThanOrEqual(2);

  detail = { ...detail, running: false, turn: null };
  await act(async () => { end.resolve({ turn: "t1", status: "idle", next: 0, events: [] }); });
  await waitFor(() => expect(
    apiFetch.mock.calls.some(([p, o]) => p === "/chat/sessions/s1/messages" && o.method === "POST" && o.body?.body === "after"),
  ).toBe(true));
});

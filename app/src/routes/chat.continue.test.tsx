import { expect, test, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";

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
  ProjectProvider: ({ children }: any) => children,
  useProject: () => ({
    activeProjectId: "p1",
    projects: [{ id: "p1", name: "Project One" }],
    setActiveProject: () => {},
    refreshProjects: async () => {},
  }),
}));

import { QueryClientProvider, QueryClient } from "@tanstack/react-query";
import { ChatScreen } from "./chat.js";
import { resetChatStore } from "../components/chat/useTurn.js";

const wrap = (ui: any) => (
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    {ui}
  </QueryClientProvider>
);

const sess = { id: "s1", title: "Long task", model: "sonnet", projectId: "p1", createdAt: "2026-01-01T00:00:00Z" };
const user = { id: "u1", role: "user", body: "do the task", createdAt: "2026-01-01T00:00:01Z" };

function serve(assistant: Record<string, any>) {
  apiFetch.mockImplementation(async (path: string, opts?: any) => {
    if (path.replace("?projectId=p1", "") === "/chat/sessions") return { sessions: [sess], more: false };
    if (path === "/chat/models") return [];
    if (path === "/chat/sessions/s1") return { session: sess, messages: [user, assistant], running: false, turn: null };
    if (path.startsWith("/chat/sessions/s1/output")) return { turn: null, status: "idle", next: 0, events: [] };
    if (path === "/chat/sessions/s1/messages" && opts?.method === "POST") return { turn: "t2" };
    return {};
  });
}

async function openChat() {
  render(wrap(<ChatScreen />));
  await waitFor(() => expect(screen.getByText("Long task", { selector: "nav span" })).toBeInTheDocument());
  fireEvent.click(screen.getByText("Long task", { selector: "nav span" }));
  await screen.findByRole("heading", { name: "Long task" });
}

beforeEach(() => {
  resetChatStore();
  window.history.replaceState({}, "", "/chat");
  apiFetch.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

test("round-limit failure shows Continue beside Try again and posts without replaceFrom", async () => {
  serve({
    id: "a1",
    role: "assistant",
    body: "partial output",
    createdAt: "2026-01-01T00:00:02Z",
    meta: { status: "failed", agent: "sdk", error: "Stopped after 200 rounds" },
  });
  await openChat();

  expect(screen.getAllByText("Stopped after 200 rounds").length).toBeGreaterThan(0);
  expect(screen.queryByText(/stopped with an error/i)).toBeNull();
  expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: "Continue" }));
  await waitFor(() => {
    const call = apiFetch.mock.calls.find(([p, o]) => p === "/chat/sessions/s1/messages" && o?.method === "POST");
    expect(call).toBeTruthy();
    expect(call![1].body.body).toBe("Continue where you stopped.");
    expect(call![1].body.replaceFrom).toBeUndefined();
  });
});

test("stopped answer shows Continue beside Try again", async () => {
  serve({
    id: "a2",
    role: "assistant",
    body: "halfway",
    createdAt: "2026-01-01T00:00:02Z",
    meta: { status: "stopped", agent: "sdk" },
  });
  await openChat();

  expect(screen.getByRole("button", { name: "Continue" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
});

const stoppedRecent = (over: Record<string, unknown> = {}) => ({
  ref: "ext-1",
  program: "Claude Code",
  title: "Fix queue",
  folder: null,
  projectId: "p1",
  endedAt: new Date(Date.now() - 3600_000).toISOString(),
  stopped: "sign-in",
  why: "its sign-in changed",
  ...over,
});

function serveNewChat(recent: Record<string, unknown>[], onPost?: (body: any) => Promise<any>) {
  const continued = { id: "s-cont", title: "Fix queue", model: "lane::m1", projectId: "p1", createdAt: "2026-12-26T00:00:00Z" };
  const summaryMsg = {
    id: "m1",
    role: "assistant",
    body: "Earlier hand-over text",
    createdAt: "2026-12-26T00:00:01Z",
    meta: { status: "ok", summary: { upTo: "", count: 3, from: { title: "Fix queue", program: "Claude Code" } } },
  };
  apiFetch.mockImplementation(async (path: string, opts?: any) => {
    if (path.replace("?projectId=p1", "") === "/chat/sessions" && opts?.method === "GET") return { sessions: [], more: false };
    if (path.replace("?projectId=p1", "") === "/chat/sessions" && opts?.method === "POST") {
      return onPost ? onPost(opts.body) : continued;
    }
    if (path === "/chat/models") return [{ agent: "lane", toolCapable: true, models: [{ name: "m1" }] }];
    if (path === "/sessions/recent?projectId=p1") return { sessions: recent };
    if (path === "/chat/sessions/s-cont") return { session: continued, messages: [summaryMsg], running: false, turn: null };
    if (path.startsWith("/chat/sessions/s-cont/output")) return { turn: null, status: "idle", next: 0, events: [] };
    return {};
  });
}

test("line only with a reason", async () => {
  serveNewChat([stoppedRecent()]);
  const { unmount } = render(wrap(<ChatScreen />));
  expect(await screen.findByRole("button", { name: 'Go on with "Fix queue" (Claude Code, its sign-in changed)' })).toBeInTheDocument();
  unmount();

  serveNewChat([stoppedRecent({ stopped: null, why: null })]);
  const r2 = render(wrap(<ChatScreen />));
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/sessions/recent?projectId=p1", { method: "GET" }));
  expect(screen.queryByRole("button", { name: /Go on with/ })).toBeNull();
  r2.unmount();

  serveNewChat([stoppedRecent({ endedAt: new Date(Date.now() - 4 * 24 * 3600_000).toISOString() })]);
  render(wrap(<ChatScreen />));
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/sessions/recent?projectId=p1", { method: "GET" }));
  expect(screen.queryByRole("button", { name: /Go on with/ })).toBeNull();
});

test("click makes and opens the chat", async () => {
  serveNewChat([stoppedRecent()]);
  render(wrap(<ChatScreen />));
  const btn = await screen.findByRole("button", { name: 'Go on with "Fix queue" (Claude Code, its sign-in changed)' });
  fireEvent.click(btn);
  await waitFor(() => {
    const call = apiFetch.mock.calls.find(([p, o]) => p === "/chat/sessions" && o?.method === "POST");
    expect(call).toBeTruthy();
    expect(call![1].body).toEqual({ continueFrom: "ext-1", projectId: "p1", model: "lane::m1" });
  });
  expect(await screen.findByRole("button", { name: "From an earlier session: Fix queue, Claude Code" })).toBeInTheDocument();
});

test("error of the server stands beside the line", async () => {
  serveNewChat([stoppedRecent()], async () => { throw new Error("Server refused"); });
  render(wrap(<ChatScreen />));
  fireEvent.click(await screen.findByRole("button", { name: 'Go on with "Fix queue" (Claude Code, its sign-in changed)' }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Server refused");
});

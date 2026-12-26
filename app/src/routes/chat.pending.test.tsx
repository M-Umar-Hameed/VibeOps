import { expect, test, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, act } from "@testing-library/react";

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
import { ChatQueue } from "../components/chat/ChatQueue.js";
import { resetChatStore } from "../components/chat/useTurn.js";

const wrap = (ui: any) => (
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    {ui}
  </QueryClientProvider>
);

beforeEach(() => {
  resetChatStore();
  window.history.replaceState({}, "", "/chat");
  apiFetch.mockReset();
  vi.useFakeTimers({ shouldAdvanceTime: true });
});
afterEach(() => { vi.useRealTimers(); });

const running = { running: true, turn: "t1" };
const busy = { turn: "t1", status: "running", next: 0, events: [] };
const idle = { turn: "t1", status: "idle", next: 0, events: [] };
const sess = { id: "s1", title: "Mine", model: "sonnet", projectId: "p1", createdAt: "2026-01-01T00:00:00Z" };

async function openMine() {
  render(wrap(<><ChatQueue /><ChatScreen /></>));
  await waitFor(() => expect(screen.getByText("Mine", { selector: "nav span" })).toBeInTheDocument());
  fireEvent.click(screen.getByText("Mine", { selector: "nav span" }));
  await screen.findByRole("heading", { name: "Mine" });
}

function serve(detail: () => object, output: () => unknown, post?: () => unknown, stop?: () => unknown) {
  apiFetch.mockImplementation(async (path: string, opts?: any) => {
    if (path.replace("?projectId=p1", "") === "/chat/sessions") return { sessions: [sess], more: false };
    if (path === "/chat/models") return [];
    if (path === "/chat/sessions/s1") return { session: sess, messages: [], ...detail() };
    if (path.startsWith("/chat/sessions/s1/output")) return output();
    if (path === "/chat/sessions/s1/messages" && opts?.method === "POST") return post?.();
    if (path === "/chat/sessions/s1/stop") return stop?.();
    return {};
  });
}

const polls = () => apiFetch.mock.calls.filter((c) => String(c[0]).includes("/output")).length;
const type = (value: string) => fireEvent.change(screen.getByPlaceholderText(/Ask, or say what should be done/i), { target: { value } });
const user = { id: "m1", role: "user", body: "retry", createdAt: "2026-01-01T00:00:01Z" };

// The regression this pins: a turn started before a remount (app restart,
// session switch) showed NO indicator because pending state lived only in the
// component. The server's own status must drive the indicator.
test("a turn already running on the server shows the working indicator without any local send", async () => {
  serve(() => ({ messages: [user], ...running }), () => busy);
  await openMine();
  expect(screen.getByTestId("chat-pending")).toBeInTheDocument();
});

test("when the server says idle, no indicator appears and nothing is polled", async () => {
  serve(() => ({ running: false, turn: null }), () => idle);
  await openMine();
  expect(screen.queryByTestId("chat-pending")).toBeNull();
  expect(polls()).toBe(0);
});

test("the stored row of a running turn is not painted next to the live text", async () => {
  const row = { id: "a1", role: "assistant", body: "persisted reply", createdAt: "2026-01-01T00:00:01Z", meta: { status: "interrupted" } };
  serve(() => ({ messages: [user, row], ...running }), () => ({ ...busy, next: 1, events: [{ t: "text", s: "persisted reply" }] }));
  await openMine();
  await waitFor(() => expect(screen.getAllByText("persisted reply")).toHaveLength(1));
  expect(screen.queryByText(/Interrupted/)).toBeNull();
  expect(document.querySelector(".animate-pulse")).toBeNull();
});

test("sending a message renders the user bubble optimistically before the post resolves", async () => {
  let resolvePost!: (val: unknown) => void;
  const posted = new Promise((resolve) => { resolvePost = resolve; });
  serve(() => ({}), () => idle, () => posted);
  await openMine();
  type("Hello optimistic");
  fireEvent.click(screen.getByRole("button", { name: /^send$/i }));
  expect(screen.getByText("Hello optimistic", { selector: "p" })).toBeInTheDocument();
  resolvePost({ turn: "t1" });
});

test("a send the server refuses leaves the message as Not sent", async () => {
  serve(() => ({}), () => idle, () => ({ error: "Network error" }));
  await openMine();
  type("Will fail");
  fireEvent.click(screen.getByRole("button", { name: /^send$/i }));
  await screen.findByText("Not sent: Network error");
  expect(screen.getAllByText("Will fail", { selector: "p" })).toHaveLength(1);
});

test("one long poll at a time", async () => {
  serve(() => running, () => new Promise(() => {}));
  await openMine();
  await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
  expect(polls()).toBe(1);
});

// A running turn must always be stoppable from the UI: the Stop button calls
// the stop route, and the composer goes back once the server reports idle.
test("Stop on a running turn calls the stop route and returns to Send when the server goes idle", async () => {
  let live = true;
  serve(() => (live ? running : {}), () => (live ? busy : idle), undefined, () => { live = false; return { ok: true, stopped: true }; });
  await openMine();
  fireEvent.click(screen.getByRole("button", { name: "Stop" }));
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/chat/sessions/s1/stop", expect.objectContaining({ method: "POST" })));
  await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
  await waitFor(() => expect(screen.queryByRole("button", { name: "Stop" })).toBeNull());
  expect(screen.getByRole("button", { name: "Send" })).toBeInTheDocument();
  expect(screen.queryByTestId("chat-pending")).toBeNull();
});

// A Stop that fails while the server is down must not leave its error behind
// once the server answers again.
test("a failed Stop error clears on the next successful poll", async () => {
  let down = false;
  const fail = () => { throw new Error("cannot reach server: fetch failed"); };
  serve(() => running, () => (down ? fail() : busy), undefined, () => { down = true; return fail(); });
  await openMine();
  fireEvent.click(screen.getByRole("button", { name: "Stop" }));
  await waitFor(() => expect(screen.getByText("cannot reach server: fetch failed")).toBeInTheDocument());
  await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
  expect(screen.getByText("cannot reach server: fetch failed")).toBeInTheDocument();
  down = false;
  await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
  await waitFor(() => expect(screen.queryByText("cannot reach server: fetch failed")).toBeNull());
});

// Double-clicking Send must not stop the reply it just started: the second
// click has to land on the (now disabled) Send button, not on Stop.
test("a double click on Send sends once and never hits Stop", async () => {
  let live = false;
  serve(() => (live ? running : {}), () => busy, () => { live = true; return { turn: "t1" }; }, () => ({ ok: true, stopped: true }));
  await openMine();
  type("twice");
  const send = screen.getByRole("button", { name: "Send" });
  fireEvent.click(send);
  fireEvent.click(send);
  await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
  const posts = apiFetch.mock.calls.filter(([p, o]) => p === "/chat/sessions/s1/messages" && o?.method === "POST");
  expect(posts).toHaveLength(1);
  expect(apiFetch).not.toHaveBeenCalledWith("/chat/sessions/s1/stop", expect.anything());
  expect(screen.getByRole("button", { name: "Stop" })).toBeInTheDocument();
});

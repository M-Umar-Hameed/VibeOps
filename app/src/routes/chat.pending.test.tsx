import { expect, test, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, act } from "@testing-library/react";
import { setHidden } from "../test/visibility.js";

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

const wrap = (ui: any) => (
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    {ui}
  </QueryClientProvider>
);

beforeEach(() => {
  apiFetch.mockReset();
  vi.useFakeTimers({ shouldAdvanceTime: true });
});
afterEach(() => { vi.useRealTimers(); });

const sess = { id: "s1", title: "Mine", model: "sonnet", projectId: "p1", createdAt: "2026-01-01T00:00:00Z" };

// The regression this pins: a turn started before a remount (app restart,
// session switch) showed NO indicator because pending state lived only in the
// component. The server's own status must drive the indicator.
test("a turn already running on the server shows the working indicator without any local send", async () => {
  apiFetch.mockImplementation(async (path: string) => {
    if (path === "/chat/sessions") return [sess];
    if (path === "/chat/models") return [];
    if (path === "/chat/sessions/s1") return { session: sess, messages: [{ id: "m1", role: "user", body: "retry", createdAt: "2026-01-01T00:00:01Z" }] };
    if (path.startsWith("/chat/sessions/s1/output")) return { chunk: "", next: 0, status: "running" };
    return {};
  });

  render(wrap(<ChatScreen />));
  await waitFor(() => expect(screen.getByText("Mine")).toBeInTheDocument());
  fireEvent.click(screen.getByText("Mine"));

  await waitFor(() => expect(screen.getByTestId("chat-pending")).toBeInTheDocument(), { timeout: 6000 });
});

test("when the server says idle, no indicator appears", async () => {
  apiFetch.mockImplementation(async (path: string) => {
    if (path === "/chat/sessions") return [sess];
    if (path === "/chat/models") return [];
    if (path === "/chat/sessions/s1") return { session: sess, messages: [] };
    if (path.startsWith("/chat/sessions/s1/output")) return { chunk: "", next: 0, status: "idle" };
    return {};
  });

  render(wrap(<ChatScreen />));
  await waitFor(() => expect(screen.getByText("Mine")).toBeInTheDocument());
  fireEvent.click(screen.getByText("Mine"));
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith(expect.stringContaining("/output"), expect.anything()));
  expect(screen.queryByTestId("chat-pending")).toBeNull();
});

// An idle session still reports its last reply in the live buffer; it must not
// be painted as a second, pulsing bubble next to the persisted message.
test("an idle session's leftover live buffer is not rendered as a live bubble", async () => {
  apiFetch.mockImplementation(async (path: string) => {
    if (path === "/chat/sessions") return [sess];
    if (path === "/chat/models") return [];
    if (path === "/chat/sessions/s1") return { session: sess, messages: [{ id: "m1", role: "assistant", body: "persisted reply", createdAt: "2026-01-01T00:00:01Z" }] };
    if (path.startsWith("/chat/sessions/s1/output")) return { chunk: "persisted reply", next: 15, status: "idle" };
    return {};
  });

  render(wrap(<ChatScreen />));
  await waitFor(() => expect(screen.getByText("Mine")).toBeInTheDocument());
  fireEvent.click(screen.getByText("Mine"));
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith(expect.stringContaining("/output"), expect.anything()));
  await waitFor(() => expect(screen.getAllByText("persisted reply").length).toBe(1));
  expect(document.querySelector(".animate-pulse")).toBeNull();
});

test("sending a message renders the user bubble optimistically before the post resolves", async () => {
  let resolvePost: (val: any) => void;
  const postPromise = new Promise((resolve) => { resolvePost = resolve; });

  apiFetch.mockImplementation(async (path: string, opts?: any) => {
    if (path === "/chat/sessions") return [sess];
    if (path === "/chat/models") return [];
    if (path === "/chat/sessions/s1") return { session: sess, messages: [] };
    if (path.startsWith("/chat/sessions/s1/output")) return { chunk: "", next: 0, status: "idle" };
    if (path === "/chat/sessions/s1/messages" && opts?.method === "POST") return postPromise;
    return {};
  });

  render(wrap(<ChatScreen />));
  await waitFor(() => expect(screen.getByText("Mine")).toBeInTheDocument());
  fireEvent.click(screen.getByText("Mine"));
  await waitFor(() => expect(screen.getByPlaceholderText(/Type a message/i)).toBeInTheDocument());

  fireEvent.change(screen.getByPlaceholderText(/Type a message/i), { target: { value: "Hello optimistic" } });
  fireEvent.click(screen.getByRole("button", { name: /send/i }));

  expect(screen.getByText("Hello optimistic", { selector: "p" })).toBeInTheDocument();
  resolvePost!({ ok: true });
});

test("failing to send rolls back the optimistic user bubble via refetchDetail", async () => {
  apiFetch.mockImplementation(async (path: string, opts?: any) => {
    if (path === "/chat/sessions") return [sess];
    if (path === "/chat/models") return [];
    if (path === "/chat/sessions/s1") return { session: sess, messages: [] };
    if (path.startsWith("/chat/sessions/s1/output")) return { chunk: "", next: 0, status: "idle" };
    if (path === "/chat/sessions/s1/messages" && opts?.method === "POST") return { error: "Network error" };
    return {};
  });

  render(wrap(<ChatScreen />));
  await waitFor(() => expect(screen.getByText("Mine")).toBeInTheDocument());
  fireEvent.click(screen.getByText("Mine"));
  await waitFor(() => expect(screen.getByPlaceholderText(/Type a message/i)).toBeInTheDocument());

  fireEvent.change(screen.getByPlaceholderText(/Type a message/i), { target: { value: "Will fail" } });
  fireEvent.click(screen.getByRole("button", { name: /send/i }));

  await waitFor(() => expect(screen.queryByText("Will fail", { selector: "p" })).toBeNull());
});

test("the output poller skips ticks while the document is hidden and resumes when visible", async () => {
  apiFetch.mockImplementation(async (path: string) => {
    if (path === "/chat/sessions") return [sess];
    if (path === "/chat/models") return [];
    if (path === "/chat/sessions/s1") return { session: sess, messages: [{ id: "m1", role: "user", body: "retry", createdAt: "2026-01-01T00:00:01Z" }] };
    if (path.startsWith("/chat/sessions/s1/output")) return { chunk: "", next: 0, status: "running" };
    return {};
  });
  const polls = () => apiFetch.mock.calls.filter((c) => String(c[0]).includes("/output")).length;
  try {
    render(wrap(<ChatScreen />));
    await waitFor(() => expect(screen.getByText("Mine")).toBeInTheDocument());
    fireEvent.click(screen.getByText("Mine"));
    await waitFor(() => expect(screen.getByTestId("chat-pending")).toBeInTheDocument(), { timeout: 6000 });
    setHidden(true);
    await act(async () => { vi.advanceTimersByTime(1500); });
    const before = polls();
    await act(async () => { vi.advanceTimersByTime(6000); });
    expect(polls()).toBe(before);
    setHidden(false);
    await act(async () => { vi.advanceTimersByTime(3000); });
    await waitFor(() => expect(polls()).toBeGreaterThan(before));
  } finally {
    setHidden(false);
  }
});

// A running turn must always be stoppable from the UI: the send button turns
// into Stop, which calls the stop route, and the composer comes back once the
// server reports idle.
test("Stop on a running turn calls the stop route and returns to Send when the server goes idle", async () => {
  let status = "running";
  apiFetch.mockImplementation(async (path: string, init: any) => {
    if (path === "/chat/sessions") return [sess];
    if (path === "/chat/models") return [];
    if (path === "/chat/sessions/s1") return { session: sess, messages: [] };
    if (path === "/chat/sessions/s1/stop" && init.method === "POST") { status = "idle"; return { ok: true, stopped: true }; }
    if (path.startsWith("/chat/sessions/s1/output")) return { chunk: "", next: 0, status };
    return {};
  });

  render(wrap(<ChatScreen />));
  await waitFor(() => expect(screen.getByText("Mine")).toBeInTheDocument());
  fireEvent.click(screen.getByText("Mine"));

  const stop = await screen.findByRole("button", { name: /stop/i }, { timeout: 6000 });
  fireEvent.click(stop);
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/chat/sessions/s1/stop", expect.objectContaining({ method: "POST" })));
  await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
  await waitFor(() => expect(screen.getByRole("button", { name: "Send" })).toBeInTheDocument());
  expect(screen.queryByTestId("chat-pending")).toBeNull();
});

// A Stop that fails while the server is down must not leave its error behind
// once the server answers again.
test("a failed Stop error clears on the next successful poll", async () => {
  let down = false;
  apiFetch.mockImplementation(async (path: string, init: any) => {
    if (path === "/chat/sessions") return [sess];
    if (path === "/chat/models") return [];
    if (path === "/chat/sessions/s1") return { session: sess, messages: [] };
    if (path === "/chat/sessions/s1/stop" && init.method === "POST") { down = true; throw new Error("cannot reach server: fetch failed"); }
    if (path.startsWith("/chat/sessions/s1/output")) {
      if (down) throw new Error("cannot reach server: fetch failed");
      return { chunk: "", next: 0, status: "running" };
    }
    return {};
  });

  render(wrap(<ChatScreen />));
  await waitFor(() => expect(screen.getByText("Mine")).toBeInTheDocument());
  fireEvent.click(screen.getByText("Mine"));
  fireEvent.click(await screen.findByRole("button", { name: /stop/i }, { timeout: 6000 }));
  await waitFor(() => expect(screen.getByText("cannot reach server: fetch failed")).toBeInTheDocument());
  await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
  expect(screen.getByText("cannot reach server: fetch failed")).toBeInTheDocument();
  down = false;
  await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
  await waitFor(() => expect(screen.queryByText("cannot reach server: fetch failed")).toBeNull());
});

// Double-clicking Send must not stop the reply it just started: the second
// click has to land on the (now disabled) Send button, not on Stop.
test("a double click on Send sends once and never hits Stop", async () => {
  let status = "idle";
  apiFetch.mockImplementation(async (path: string, opts?: any) => {
    if (path === "/chat/sessions") return [sess];
    if (path === "/chat/models") return [];
    if (path === "/chat/sessions/s1") return { session: sess, messages: [] };
    if (path.startsWith("/chat/sessions/s1/output")) return { chunk: "", next: 0, status };
    if (path === "/chat/sessions/s1/messages" && opts?.method === "POST") { status = "running"; return { ok: true }; }
    if (path === "/chat/sessions/s1/stop") return { ok: true, stopped: true };
    return {};
  });

  render(wrap(<ChatScreen />));
  await waitFor(() => expect(screen.getByText("Mine")).toBeInTheDocument());
  fireEvent.click(screen.getByText("Mine"));
  await waitFor(() => expect(screen.getByPlaceholderText(/Type a message/i)).toBeInTheDocument());
  fireEvent.change(screen.getByPlaceholderText(/Type a message/i), { target: { value: "twice" } });

  const send = screen.getByRole("button", { name: "Send" });
  fireEvent.click(send);
  fireEvent.click(send);
  await act(async () => { await vi.advanceTimersByTimeAsync(1500); });

  const posts = apiFetch.mock.calls.filter(([p, o]) => p === "/chat/sessions/s1/messages" && o?.method === "POST");
  expect(posts).toHaveLength(1);
  expect(apiFetch).not.toHaveBeenCalledWith("/chat/sessions/s1/stop", expect.anything());
  expect(screen.getByRole("button", { name: /stop/i })).toBeInTheDocument();
});

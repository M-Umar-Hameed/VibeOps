import { beforeEach, expect, test, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const apiFetch = vi.fn();
vi.mock("../lib/api.js", () => ({
  api: {
    get: (p: string, signal?: AbortSignal) => apiFetch(p, { method: "GET", ...(signal ? { signal } : {}) }),
    post: (p: string, b?: unknown) => apiFetch(p, { method: "POST", body: b }),
    patch: (p: string, b?: unknown) => apiFetch(p, { method: "PATCH", body: b }),
    del: (p: string, b?: unknown) => apiFetch(p, { method: "DELETE", body: b }),
  },
}));
vi.mock("../context/project.js", () => ({
  useProject: () => ({
    activeProjectId: "p1",
    projects: [{ id: "p1", name: "Shop", repoPath: "/repo/shop" }],
    setActiveProject: () => {},
    refreshProjects: async () => {},
  }),
}));

import { ChatScreen } from "./chat.js";
import { ChatQueue } from "../components/chat/ChatQueue.js";
import { resetChatStore } from "../components/chat/useTurn.js";

const NO_ASK_REASON = "This lane cannot ask before each change.";
const READ_ONLY_REASON = "This lane only reads in chat.";

const roster = [
  {
    agent: "lane-full",
    toolCapable: true,
    levels: ["read", "ask", "edit", "free"],
    models: [{ name: "m1" }],
  },
  {
    agent: "lane-no-ask",
    toolCapable: true,
    levels: ["read", "edit", "free"],
    levelReasons: { ask: NO_ASK_REASON },
    models: [{ name: "m2" }],
  },
  {
    agent: "lane-read-only",
    toolCapable: false,
    levels: ["read"],
    levelReasons: { ask: READ_ONLY_REASON, edit: READ_ONLY_REASON, free: READ_ONLY_REASON },
    models: [{ name: "m3" }],
  },
];

const sess = {
  id: "s1",
  title: "Levels chat",
  model: "lane-no-ask::m2",
  projectId: "p1",
  freedom: "ask",
  createdAt: "2026-01-01T00:00:00Z",
};

beforeEach(() => {
  resetChatStore();
  localStorage.clear();
  sessionStorage.clear();
  window.history.replaceState({}, "", "/chat");
  apiFetch.mockReset();
  apiFetch.mockImplementation(async (path: string, o: any) => {
    if (path.startsWith("/chat/sessions") && !path.includes("/s1") && o.method === "GET") {
      return { sessions: [{ ...sess, updatedAt: sess.createdAt, running: false, last: null }], more: false };
    }
    if (path === "/chat/sessions" && o.method === "POST") return { ...sess, id: "s2" };
    if (path === "/chat/models") return roster;
    if (path === "/chat/sessions/s1") return { session: sess, messages: [], more: false, running: false, turn: null };
    if (path.includes("/output")) return { turn: null, status: "idle", next: 0, events: [] };
    if (path.includes("/messages")) return { turn: "t1" };
    return {};
  });
});

const show = () => render(
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <ChatQueue />
    <ChatScreen />
  </QueryClientProvider>,
);

test("shows only the levels the lane supports with missing reasons in title and falls back to highest allowed", async () => {
  show();
  const agentSelect = await screen.findByLabelText("Agent");
  const select = screen.getByLabelText("Freedom") as HTMLSelectElement;
  expect([...select.options].map((o) => o.value)).toEqual(["read", "ask", "edit", "free"]);

  // Switch to lane without ask: ask is removed, reason is in select title, value falls back to free.
  fireEvent.change(agentSelect, { target: { value: "lane-no-ask::m2" } });
  await waitFor(() => expect([...select.options].map((o) => o.value)).toEqual(["read", "edit", "free"]));
  expect(select.value).toBe("free");
  expect(select.disabled).toBe(false);
  expect(select.title).toContain(NO_ASK_REASON);

  // Switch to read-only lane: only read remains, disabled, reason in title.
  fireEvent.change(screen.getByLabelText("Agent"), { target: { value: "lane-read-only::m3" } });
  await waitFor(() => expect([...select.options].map((o) => o.value)).toEqual(["read"]));
  expect(select.value).toBe("read");
  expect(select.disabled).toBe(true);
  expect(select.title).toContain(READ_ONLY_REASON);
});

test("open chat with unsupported saved level shows highest allowed level and missing reason", async () => {
  window.history.replaceState({}, "", "/chat?s=s1");
  show();
  const select = (await screen.findByLabelText("Freedom")) as HTMLSelectElement;
  await waitFor(() => expect([...select.options].map((o) => o.value)).toEqual(["read", "edit", "free"]));
  expect(select.value).toBe("free");
  expect(select.title).toContain(NO_ASK_REASON);
});

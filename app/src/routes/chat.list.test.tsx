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

let activeProjectId: string | null = "p1";
vi.mock("../context/project.js", () => ({
  ProjectProvider: ({ children }: any) => children,
  useProject: () => ({
    activeProjectId,
    projects: [
      { id: "p1", name: "Project One" },
      { id: "p2", name: "Project Two" },
      { id: "p3", name: "Project Three" },
    ],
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

beforeEach(() => {
  activeProjectId = "p1";
  resetChatStore();
  window.history.replaceState({}, "", "/chat");
  apiFetch.mockReset();
  vi.useFakeTimers({ shouldAdvanceTime: true });
});
afterEach(() => { vi.useRealTimers(); });

const sess = (id: string, title: string, projectId: string | null) =>
  ({ id, title, model: "sonnet", projectId, createdAt: "2026-01-01T00:00:00Z" });

test("session list shows active-project and global sessions, hides other projects", async () => {
  apiFetch.mockImplementation(async (path: string) => {
    if (path.replace("?projectId=p1", "") === "/chat/sessions")
      return { sessions: [sess("s1", "Mine P1", "p1"), sess("s2", "Other P2", "p2"), sess("s3", "Global One", null)], more: false };
    if (path === "/chat/models") return [];
    return {};
  });

  render(wrap(<ChatScreen />));
  await waitFor(() => expect(screen.getByText("Mine P1")).toBeInTheDocument());
  expect(screen.getByText("Global One")).toBeInTheDocument();
  expect(screen.queryByText("Other P2")).not.toBeInTheDocument();
});

test("a title is one line and the whole title is on the button, so rows have one height", async () => {
  const shared = "plan ".repeat(12);
  apiFetch.mockImplementation(async (path: string) => {
    if (path.replace("?projectId=p1", "") === "/chat/sessions")
      return { sessions: [sess("s1", `${shared}alpha`, "p1"), sess("s2", `${shared}beta`, "p1")], more: false };
    if (path === "/chat/models") return [];
    return {};
  });

  render(wrap(<ChatScreen />));
  const alpha = await screen.findByText(`${shared}alpha`);
  expect(alpha.className).toContain("truncate");
  expect(alpha.closest("button")).toHaveAttribute("title", `${shared}alpha`);
  expect(alpha.closest("[class*='h-12']")).not.toBeNull();
});

test("the dot of a new answer is not the amber dot of a chat that needs you", async () => {
  let running = true;
  apiFetch.mockImplementation(async (path: string) => {
    if (path.replace("?projectId=p1", "") === "/chat/sessions")
      return {
        sessions: [
          { ...sess("dot-1", "Answered", "p1"), running, last: "assistant", updatedAt: running ? "2026-01-02T00:00:00Z" : "2026-01-03T00:00:00Z" },
          { ...sess("dot-2", "Waits", "p1"), state: "needs", updatedAt: "2026-01-02T00:00:00Z" },
        ],
        more: false,
      };
    if (path === "/chat/models") return [];
    return {};
  });

  render(wrap(<ChatScreen />));
  const needs = await screen.findByLabelText("Needs you");
  running = false;
  vi.advanceTimersByTime(5000);
  const fresh = await screen.findByLabelText("New answer");
  expect(needs.className).toContain("bg-primary-fixed-dim");
  expect(fresh.className).not.toContain("bg-primary-fixed-dim");
});

test("the effort level of a chat never shows with its hash", async () => {
  apiFetch.mockImplementation(async (path: string) => {
    if (path.replace("?projectId=p1", "") === "/chat/sessions")
      return { sessions: [{ ...sess("s1", "With level", "p1"), model: "agent-a::model-a#high" }, { ...sess("s2", "Old form", "p1"), model: "sonnet#high" }], more: false };
    if (path === "/chat/models") return [];
    return {};
  });

  render(wrap(<ChatScreen />));
  await screen.findByText("Old form");
  expect(document.body.textContent).not.toContain("#high");
});

test("renaming a session issues PATCH with the new title", async () => {
  apiFetch.mockImplementation(async (path: string, opts: any) => {
    if (path.replace("?projectId=p1", "") === "/chat/sessions" && opts.method === "GET") return { sessions: [sess("s1", "Old Name", "p1")], more: false };
    if (path === "/chat/models") return [];
    if (path === "/chat/sessions/s1" && opts.method === "PATCH") return sess("s1", "New Name", "p1");
    return {};
  });

  render(wrap(<ChatScreen />));
  await waitFor(() => expect(screen.getByText("Old Name")).toBeInTheDocument());

  fireEvent.click(screen.getByLabelText("Actions for Old Name"));
  fireEvent.click(screen.getByText("Rename"));

  const input = await screen.findByLabelText("Rename Old Name");
  fireEvent.change(input, { target: { value: "New Name" } });
  fireEvent.keyDown(input, { key: "Enter" });

  await waitFor(() => {
    expect(apiFetch).toHaveBeenCalledWith(
      "/chat/sessions/s1",
      expect.objectContaining({ method: "PATCH", body: { title: "New Name" } })
    );
  });
});

test("a rejected rename shows the server reason and the input caps the title length", async () => {
  apiFetch.mockImplementation(async (path: string, opts: any) => {
    if (path.replace("?projectId=p1", "") === "/chat/sessions" && opts.method === "GET") return { sessions: [sess("s1", "Old Name", "p1")], more: false };
    if (path === "/chat/models") return [];
    if (path === "/chat/sessions/s1" && opts.method === "GET") return { session: sess("s1", "Old Name", "p1"), messages: [] };
    if (path === "/chat/sessions/s1" && opts.method === "PATCH") throw new Error("title must be at most 1000 characters");
    if (path.startsWith("/chat/sessions/s1/output")) return { turn: null, next: 0, events: [], status: "idle" };
    return {};
  });

  render(wrap(<ChatScreen />));
  await waitFor(() => expect(screen.getByText("Old Name")).toBeInTheDocument());
  fireEvent.click(screen.getByText("Old Name"));
  fireEvent.click(screen.getByLabelText("Actions for Old Name"));
  fireEvent.click(screen.getByText("Rename"));
  const input = await screen.findByLabelText("Rename Old Name");
  expect(input.getAttribute("maxLength")).toBe("1000");
  fireEvent.change(input, { target: { value: "New Name" } });
  fireEvent.keyDown(input, { key: "Enter" });
  await waitFor(() => expect(screen.getByText("title must be at most 1000 characters")).toBeInTheDocument());
});

test("pending indicator appears while a turn is in flight and clears on settle", async () => {
  let settle!: (v: unknown) => void;
  const end = new Promise((r) => { settle = r; });
  apiFetch.mockImplementation(async (path: string, opts: any) => {
    if (path.replace("?projectId=p1", "") === "/chat/sessions" && opts.method === "GET") return { sessions: [sess("s1", "Chat", "p1")], more: false };
    if (path === "/chat/models") return [];
    if (path === "/chat/sessions/s1" && opts.method === "GET")
      return { session: sess("s1", "Chat", "p1"), messages: [] };
    if (path === "/chat/sessions/s1/messages" && opts.method === "POST") return { turn: "t1" };
    if (path.startsWith("/chat/sessions/s1/output")) return end;
    return {};
  });

  render(wrap(<ChatScreen />));
  await waitFor(() => expect(screen.getByText("Chat", { selector: "nav span" })).toBeInTheDocument());
  fireEvent.click(screen.getByText("Chat", { selector: "nav span" }));
  await screen.findByRole("heading", { name: "Chat" });

  const box = screen.getByPlaceholderText("Ask, or say what should be done");
  fireEvent.change(box, { target: { value: "hi" } });
  fireEvent.click(screen.getByRole("button", { name: "Send" }));

  // Indicator present the instant the turn is sent, before any chunk arrives.
  await waitFor(() => expect(screen.getByTestId("chat-pending")).toBeInTheDocument());

  // Poll returns status "idle" -> turn settles -> indicator gone.
  settle({ turn: "t1", status: "idle", next: 0, events: [] });
  await waitFor(() => expect(screen.queryByTestId("chat-pending")).not.toBeInTheDocument());
});

test("an http lane marks exactly its model without tools", async () => {
  apiFetch.mockImplementation(async (path: string, opts: any) => {
    if (path.replace("?projectId=p1", "") === "/chat/sessions" && opts.method === "GET") return { sessions: [sess("s1", "Chat", "p1")], more: false };
    if (path === "/chat/models") return [{
      agent: "openrouter", toolCapable: false,
      models: [
        { name: "anthropic/claude-3.5-sonnet", toolCapable: true },
        { name: "meta/llama-3", toolCapable: false },
      ],
    }];
    if (path === "/chat/sessions/s1" && opts.method === "GET")
      return { session: sess("s1", "Chat", "p1"), messages: [] };
    return {};
  });

  render(wrap(<ChatScreen />));
  await waitFor(() => expect(screen.getByText("Chat", { selector: "nav span" })).toBeInTheDocument());
  fireEvent.click(screen.getByText("Chat", { selector: "nav span" }));

  await waitFor(() => expect(screen.getByText("openrouter / anthropic/claude-3.5-sonnet")).toBeInTheDocument());
  expect(screen.getByText("openrouter / meta/llama-3 (no tools)")).toBeInTheDocument();
});

test("groups order the open chat's project first, then newest, with No project last", async () => {
  activeProjectId = null;
  window.history.replaceState({}, "", "/chat?s=s-p1");
  apiFetch.mockImplementation(async (path: string) => {
    if (path === "/chat/sessions") {
      return {
        sessions: [
          { ...sess("s-none", "Global chat", null), updatedAt: "2026-01-10T00:00:00Z" },
          { ...sess("s-p2", "Two newest", "p2"), updatedAt: "2026-01-09T00:00:00Z" },
          { ...sess("s-p3", "Three older", "p3"), updatedAt: "2026-01-05T00:00:00Z" },
          { ...sess("s-p1", "One open", "p1"), updatedAt: "2026-01-02T00:00:00Z" },
        ],
        more: false,
      };
    }
    if (path === "/chat/sessions/s-p1") return { session: sess("s-p1", "One open", "p1"), messages: [] };
    if (path === "/chat/models") return [];
    return {};
  });

  render(wrap(<ChatScreen />));
  const nav = screen.getByRole("navigation", { name: "Chats" });
  await waitFor(() => expect(nav.querySelectorAll("h3")).toHaveLength(4));
  const headings = Array.from(nav.querySelectorAll("h3")).map((h) => h.textContent);
  expect(headings).toEqual(["Project One", "Project Two", "Project Three", "No project"]);
  // Grouped mode omits the project name from row line 2.
  const row = nav.querySelector("[data-row]")!;
  expect(row.textContent).not.toContain("Project One");
});

test("folding a group hides its chats, shows its count, and shows a dot only when one needs an answer", async () => {
  activeProjectId = null;
  apiFetch.mockImplementation(async (path: string) => {
    if (path === "/chat/sessions") {
      return {
        sessions: [
          { ...sess("s1", "Needs answer", "p1"), state: "needs", updatedAt: "2026-01-05T00:00:00Z" },
          { ...sess("s2", "Idle one", "p1"), updatedAt: "2026-01-04T00:00:00Z" },
          { ...sess("s3", "Calm two", "p2"), updatedAt: "2026-01-03T00:00:00Z" },
        ],
        more: false,
      };
    }
    if (path === "/chat/models") return [];
    return {};
  });

  render(wrap(<ChatScreen />));
  const p1Btn = await screen.findByRole("button", { name: "Project One" });
  const p2Btn = screen.getByRole("button", { name: "Project Two" });
  expect(p1Btn).toHaveAttribute("aria-expanded", "true");

  fireEvent.click(p1Btn);
  expect(p1Btn).toHaveAttribute("aria-expanded", "false");
  expect(p1Btn).toHaveTextContent("Project One (2)");
  expect(p1Btn.querySelector('[aria-label="Needs you"]')).not.toBeNull();
  expect(screen.queryByText("Needs answer")).toBeNull();
  expect(screen.queryByText("Idle one")).toBeNull();

  fireEvent.click(p2Btn);
  expect(p2Btn).toHaveAttribute("aria-expanded", "false");
  expect(p2Btn).toHaveTextContent("Project Two (1)");
  expect(p2Btn.querySelector('[aria-label="Needs you"]')).toBeNull();
  expect(screen.queryByText("Calm two")).toBeNull();
});

test("chats inside a group order needs first, then works, then rest by time", async () => {
  activeProjectId = null;
  apiFetch.mockImplementation(async (path: string) => {
    if (path === "/chat/sessions") {
      return {
        sessions: [
          { ...sess("s-old", "Older idle", "p1"), updatedAt: "2026-01-01T00:00:00Z" },
          { ...sess("s-new", "Newest idle", "p1"), updatedAt: "2026-01-10T00:00:00Z" },
          { ...sess("s-work", "Working", "p1"), state: "works", running: true, updatedAt: "2026-01-02T00:00:00Z" },
          { ...sess("s-need", "Waiting", "p1"), state: "needs", running: true, updatedAt: "2026-01-01T00:00:00Z" },
        ],
        more: false,
      };
    }
    if (path === "/chat/models") return [];
    return {};
  });

  render(wrap(<ChatScreen />));
  const nav = screen.getByRole("navigation", { name: "Chats" });
  await waitFor(() => expect(nav.querySelectorAll("[data-row]")).toHaveLength(4));
  const titles = Array.from(nav.querySelectorAll("[data-row]")).map((el) => el.querySelector("span")?.textContent);
  expect(titles).toEqual(["Waiting", "Working", "Newest idle", "Older idle"]);
});

test("searching shows a flat list with the project name in the second line", async () => {
  activeProjectId = null;
  apiFetch.mockImplementation(async (path: string) => {
    if (path === "/chat/sessions?q=fix") {
      return {
        sessions: [
          { ...sess("s1", "Fix A", "p2"), updatedAt: "2026-01-05T00:00:00Z" },
          { ...sess("s2", "Fix B", "p1"), updatedAt: "2026-01-04T00:00:00Z" },
        ],
        more: false,
      };
    }
    if (path === "/chat/sessions") return { sessions: [sess("s0", "Initial", "p1")], more: false };
    if (path === "/chat/models") return [];
    return {};
  });

  render(wrap(<ChatScreen />));
  await screen.findByText("Initial");
  fireEvent.change(screen.getByRole("searchbox", { name: "Search chats" }), { target: { value: "fix" } });

  const nav = screen.getByRole("navigation", { name: "Chats" });
  await waitFor(() => expect(screen.getByText("Fix A")).toBeInTheDocument());
  expect(nav.querySelectorAll("h3")).toHaveLength(0);
  const rows = Array.from(nav.querySelectorAll("[data-row]")).map((el) => el.textContent);
  expect(rows[0]).toContain("Project Two");
  expect(rows[1]).toContain("Project One");
});

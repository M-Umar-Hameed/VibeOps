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

const roster = [
  {
    agent: "lane-full",
    toolCapable: true,
    levels: ["read", "ask", "edit", "free"],
    models: [{ name: "m1" }],
  },
];

const baseSession = {
  id: "s1",
  title: "Plan chat",
  model: "lane-full::m1",
  projectId: "p1",
  freedom: "free",
  createdAt: "2026-01-01T00:00:00Z",
};

let session: Record<string, unknown> = baseSession;
let messages: unknown[] = [];

const postedMessages = () => apiFetch.mock.calls
  .filter(([p, o]) => p === "/chat/sessions/s1/messages" && o.method === "POST")
  .map(([, o]) => o.body as Record<string, unknown>);

beforeEach(() => {
  resetChatStore();
  localStorage.clear();
  sessionStorage.clear();
  window.history.replaceState({}, "", "/chat?s=s1");
  session = baseSession;
  messages = [];
  apiFetch.mockReset();
  apiFetch.mockImplementation(async (path: string, o: any) => {
    if (path.startsWith("/chat/sessions") && !path.includes("/s1") && o.method === "GET") {
      return { sessions: [{ ...session, updatedAt: session.createdAt, running: false, last: null }], more: false };
    }
    if (path === "/chat/models") return roster;
    if (path === "/chat/sessions/s1") return { session, messages, more: false, running: false, turn: null };
    if (path.includes("/output")) return { turn: null, status: "idle", next: 0, events: [] };
    if (path === "/chat/sessions/s1/messages") return { turn: "t1" };
    return {};
  });
});

const show = () => render(
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <ChatQueue />
    <ChatScreen />
  </QueryClientProvider>,
);

const planFirst = () => screen.queryByRole("button", { name: "Plan first" });

test("the switch is there only in a chat with a project whose level is not Read", async () => {
  session = { ...baseSession, freedom: "read" };
  const first = show();
  await screen.findByLabelText("Message");
  expect(planFirst()).toBeNull();
  first.unmount();

  for (const freedom of ["ask", "edit", "free"]) {
    session = { ...baseSession, freedom };
    const view = show();
    expect(await screen.findByRole("button", { name: "Plan first" })).toBeInTheDocument();
    view.unmount();
  }

  session = { ...baseSession, projectId: null, freedom: "read" };
  show();
  await screen.findByLabelText("Message");
  expect(planFirst()).toBeNull();
});

test("the switch sets aria-pressed, the message carries plan, and the switch goes off after sending", async () => {
  show();
  const box = (await screen.findByLabelText("Message")) as HTMLTextAreaElement;
  const toggle = await screen.findByRole("button", { name: "Plan first" });
  expect(toggle).toHaveAttribute("aria-pressed", "false");

  fireEvent.click(toggle);
  expect(screen.getByRole("button", { name: "Plan first" })).toHaveAttribute("aria-pressed", "true");

  fireEvent.change(box, { target: { value: "Clean up the imports" } });
  fireEvent.keyDown(box, { key: "Enter" });

  await waitFor(() => expect(postedMessages()).toHaveLength(1));
  expect(postedMessages()[0]).toMatchObject({ body: "Clean up the imports", plan: true });
  expect(screen.getByRole("button", { name: "Plan first" })).toHaveAttribute("aria-pressed", "false");
});

test("a new chat has the switch too, and its first message carries it", async () => {
  window.history.replaceState({}, "", "/chat");
  const usual = apiFetch.getMockImplementation()!;
  apiFetch.mockImplementation(async (path: string, o: any) => (path === "/chat/sessions" && o.method === "POST" ? session : usual(path, o)));
  show();
  fireEvent.click(await screen.findByRole("button", { name: "Plan first" }));
  const box = screen.getByLabelText("Message");
  fireEvent.change(box, { target: { value: "Add a search field" } });
  fireEvent.keyDown(box, { key: "Enter" });

  await waitFor(() => expect(postedMessages()).toHaveLength(1));
  expect(postedMessages()[0]).toMatchObject({ body: "Add a search field", plan: true });
});

test("Do it shows only under the newest answer with a plan and sends its text once, with no plan", async () => {
  messages = [
    { id: "u1", role: "user", body: "Clean up the imports", createdAt: "2026-01-01T00:00:01Z" },
    { id: "a1", role: "assistant", body: "1. Sort imports in app/src/a.ts", meta: { status: "ok", plan: true } },
  ];
  show();
  const doIt = await screen.findByRole("button", { name: "Do it" });
  expect(screen.getByText("or write what should be different")).toBeInTheDocument();

  fireEvent.click(doIt);
  await waitFor(() => expect(postedMessages()).toHaveLength(1));
  expect(postedMessages()[0].body).toBe("Do it as planned.");
  expect(postedMessages()[0]).not.toHaveProperty("plan");
  await new Promise((r) => setTimeout(r, 50));
  expect(postedMessages()).toHaveLength(1);
});

test("a plan that is asked again or changed stays a plan", async () => {
  messages = [
    { id: "u1", role: "user", body: "Clean up the imports", createdAt: "2026-01-01T00:00:01Z" },
    { id: "a1", role: "assistant", body: "1. Sort imports", meta: { status: "ok", plan: true } },
  ];
  show();
  fireEvent.click(await screen.findByRole("button", { name: /^(Try again|Regenerate|Ask again)/i }));
  await waitFor(() => expect(postedMessages()).toHaveLength(1));
  expect(postedMessages()[0]).toMatchObject({ body: "Clean up the imports", replaceFrom: "u1", plan: true });

  fireEvent.click(screen.getByRole("button", { name: /^Edit/i }));
  expect(screen.getByRole("button", { name: "Plan first" })).toHaveAttribute("aria-pressed", "true");
});

test("Do it is gone once a newer message follows the plan", async () => {
  messages = [
    { id: "u1", role: "user", body: "Clean up the imports", createdAt: "2026-01-01T00:00:01Z" },
    { id: "a1", role: "assistant", body: "1. Sort imports", meta: { status: "ok", plan: true } },
    { id: "u2", role: "user", body: "Not that, only the tests", createdAt: "2026-01-01T00:00:02Z" },
    { id: "a2", role: "assistant", body: "Changed the tests.", meta: { status: "ok" } },
  ];
  show();
  await screen.findByText("Changed the tests.");
  expect(screen.queryByRole("button", { name: "Do it" })).toBeNull();
});

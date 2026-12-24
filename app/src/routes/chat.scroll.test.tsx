import { expect, test, vi, beforeAll, afterAll } from "vitest";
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
  useProject: () => ({ activeProjectId: "p1", projects: [{ id: "p1", name: "Project One" }], setActiveProject: () => {}, refreshProjects: async () => {} }),
}));

import { QueryClientProvider, QueryClient } from "@tanstack/react-query";
import { ChatScreen } from "./chat.js";

// jsdom has no layout: give every element a tall scroll area and a settable scrollTop.
const tops = new WeakMap<Element, number>();
const P = HTMLElement.prototype as any;
beforeAll(() => {
  Object.defineProperty(P, "scrollHeight", { configurable: true, get: () => 1000 });
  Object.defineProperty(P, "clientHeight", { configurable: true, get: () => 200 });
  Object.defineProperty(P, "scrollTop", { configurable: true, get() { return tops.get(this) ?? 0; }, set(v: number) { tops.set(this, v); } });
});
afterAll(() => { delete P.scrollHeight; delete P.clientHeight; delete P.scrollTop; });

const sess = { id: "s1", title: "Mine", model: "sonnet", projectId: "p1", createdAt: "2026-01-01T00:00:00Z" };

test("opening a long chat shows its newest message", async () => {
  const messages = Array.from({ length: 30 }, (_, i) => ({ id: `m${i}`, role: i % 2 ? "assistant" : "user", body: `msg ${i}`, createdAt: "2026-01-01T00:00:01Z" }));
  apiFetch.mockImplementation(async (path: string) => {
    if (path.replace("?projectId=p1", "") === "/chat/sessions") return { sessions: [sess], more: false };
    if (path === "/chat/models") return [];
    if (path === "/chat/sessions/s1") return { session: sess, messages };
    if (path.startsWith("/chat/sessions/s1/output")) return { turn: null, next: 0, events: [], status: "idle" };
    return {};
  });
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><ChatScreen /></QueryClientProvider>);
  await waitFor(() => expect(screen.getByText("Mine")).toBeInTheDocument());
  fireEvent.click(screen.getByText("Mine"));
  const last = await screen.findByText("msg 29");
  const pane = last.closest(".overflow-y-auto")!;
  expect(pane.scrollTop).toBe(1000);
});

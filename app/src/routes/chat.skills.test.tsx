import { expect, test, vi, beforeEach } from "vitest";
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

const sess = { id: "s1", title: "Mine", model: "sonnet", projectId: "p1", createdAt: "2026-01-01T00:00:00Z" };
const skills = [
  { name: "deploy-check", description: "Checks deploy readiness." },
  { name: "review-pr", description: "Reviews a pull request." },
];

beforeEach(() => {
  resetChatStore();
  window.history.replaceState({}, "", "/chat");
  apiFetch.mockReset();
  apiFetch.mockImplementation(async (path: string) => {
    if (path.replace("?projectId=p1", "") === "/chat/sessions") return { sessions: [sess], more: false };
    if (path === "/chat/models") return [];
    if (path === "/chat/skills?session=s1") return skills;
    if (path === "/chat/skills") return skills;
    if (path === "/chat/sessions/s1") return { session: sess, messages: [] };
    if (path.startsWith("/chat/sessions/s1/output")) return { turn: null, next: 0, events: [], status: "idle" };
    return {};
  });
});

async function openChat() {
  render(wrap(<ChatScreen />));
  await waitFor(() => expect(screen.getByText("Mine")).toBeInTheDocument());
  fireEvent.click(screen.getByText("Mine"));
  await screen.findByRole("heading", { name: "Mine" });
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/chat/skills?session=s1", { method: "GET" }));
  return screen.getByLabelText("Message") as HTMLTextAreaElement;
}

test("typing / at the start of a word opens the skill list and ArrowDown + Enter inserts /name ", async () => {
  const textarea = await openChat();
  fireEvent.change(textarea, { target: { value: "/", selectionStart: 1 } });

  const listbox = await screen.findByRole("listbox", { name: "Skills" });
  expect(listbox).toBeInTheDocument();
  expect(screen.getByText("/deploy-check")).toBeInTheDocument();
  expect(screen.getByText("Checks deploy readiness.")).toBeInTheDocument();
  expect(screen.getByText("/review-pr")).toBeInTheDocument();
  expect(screen.getByText("Reviews a pull request.")).toBeInTheDocument();

  fireEvent.keyDown(textarea, { key: "ArrowDown" });
  fireEvent.keyDown(textarea, { key: "Enter" });

  expect(textarea).toHaveValue("/review-pr ");
  expect(screen.queryByRole("listbox", { name: "Skills" })).toBeNull();
});

test("typing / inside a word opens nothing and Escape closes the list", async () => {
  const textarea = await openChat();

  fireEvent.change(textarea, { target: { value: "a/b", selectionStart: 3 } });
  expect(screen.queryByRole("listbox", { name: "Skills" })).toBeNull();

  fireEvent.change(textarea, { target: { value: "run /dep", selectionStart: 8 } });
  expect(await screen.findByRole("listbox", { name: "Skills" })).toBeInTheDocument();
  expect(screen.getByText("/deploy-check")).toBeInTheDocument();
  expect(screen.queryByText("/review-pr")).toBeNull();

  fireEvent.keyDown(textarea, { key: "Escape" });
  expect(screen.queryByRole("listbox", { name: "Skills" })).toBeNull();
});

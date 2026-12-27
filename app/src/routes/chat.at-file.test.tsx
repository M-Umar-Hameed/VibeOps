import { expect, test, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { QueryClientProvider, QueryClient } from "@tanstack/react-query";

const apiFetch = vi.fn();
vi.mock("../lib/api.js", () => ({
  api: {
    get: (p: string) => apiFetch(p, { method: "GET" }),
    post: (p: string, b?: unknown) => apiFetch(p, { method: "POST", body: b }),
    patch: (p: string, b?: unknown) => apiFetch(p, { method: "PATCH", body: b }),
    del: (p: string, b?: unknown) => apiFetch(p, { method: "DELETE", body: b }),
  },
}));

const projectState = {
  activeProjectId: "p1",
  projects: [{ id: "p1", name: "Project One" }],
};
vi.mock("../context/project.js", () => ({
  ProjectProvider: ({ children }: any) => children,
  useProject: () => ({
    ...projectState,
    setActiveProject: () => {},
    refreshProjects: async () => {},
  }),
}));

import { ChatScreen } from "./chat.js";
import { resetChatStore } from "../components/chat/useTurn.js";

const wrap = (ui: any) => (
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    {ui}
  </QueryClientProvider>
);

const sess = { id: "s1", title: "Mine", model: "agent-a", projectId: "p1", createdAt: "2026-01-01T00:00:00Z" };
const skills = [
  { name: "deploy-check", description: "Checks deploy readiness." },
  { name: "review-pr", description: "Reviews a pull request." },
];
const files = [
  "a/very/long/path/alpha-long.ts",
  "alpha.ts",
  "src/longer-beta-alpha.ts",
  "src/beta-alpha.ts",
  "alpha/sub/deep/c3.md",
  "alpha/sub/deep/b2.md",
  "alpha/sub/deep/a1.md",
  "alpha/sub/notes.txt",
  "alpha/readme.md",
  "docs/my notes.md",
  "other.ts",
];

beforeEach(() => {
  resetChatStore();
  projectState.activeProjectId = "p1";
  projectState.projects = [{ id: "p1", name: "Project One" }];
  window.history.replaceState({}, "", "/chat");
  apiFetch.mockReset();
  apiFetch.mockImplementation(async (path: string) => {
    if (path.replace("?projectId=p1", "") === "/chat/sessions") return { sessions: [sess], more: false };
    if (path === "/chat/models") return [];
    if (path === "/chat/skills?session=s1") return skills;
    if (path === "/chat/skills") return skills;
    if (path === "/chat/sessions/s1") return { session: sess, messages: [] };
    if (path === "/chat/sessions/s1/files") return { root: "project", branch: "main", files, more: false, changed: [] };
    if (path === "/projects/p1/files") return { root: "project", branch: "main", files, more: false, changed: [] };
    if (path.startsWith("/chat/sessions/s1/output")) return { turn: null, next: 0, events: [], status: "idle" };
    if (path === "/chat/sessions/s1/questions") return { questions: [] };
    if (path === "/chat/sessions/s1/copy") return { exists: false };
    return {};
  });
});

async function openChat() {
  render(wrap(<ChatScreen />));
  await waitFor(() => expect(screen.getByText("Mine")).toBeInTheDocument());
  fireEvent.click(screen.getByText("Mine"));
  await screen.findByRole("heading", { name: "Mine" });
  return screen.getByLabelText("Message") as HTMLTextAreaElement;
}

const fileCalls = (target: string) =>
  apiFetch.mock.calls.filter(([p, o]) => o?.method === "GET" && p === target);

test("opens the file list and ranks name prefix before name contains before path contains", async () => {
  const textarea = await openChat();
  fireEvent.change(textarea, { target: { value: "@alpha", selectionStart: 6 } });

  const listbox = await screen.findByRole("listbox", { name: "Files" });
  const options = within(listbox).getAllByRole("option");
  expect(options).toHaveLength(8);
  const labels = options.map((el) => el.textContent);
  expect(labels[0]).toContain("alpha.ts");
  expect(labels[1]).toContain("alpha-long.ts");
  expect(labels[2]).toContain("beta-alpha.ts");
  expect(labels[3]).toContain("longer-beta-alpha.ts");
  expect(labels[4]).toContain("readme.md");
  expect(labels[5]).toContain("notes.txt");
  expect(labels[6]).toContain("a1.md");
  expect(labels[7]).toContain("b2.md");
});

test("supports ArrowDown, ArrowUp, Tab, Enter and Escape keys in the file list", async () => {
  const textarea = await openChat();
  fireEvent.change(textarea, { target: { value: "@alpha", selectionStart: 6 } });

  await screen.findByRole("listbox", { name: "Files" });
  fireEvent.keyDown(textarea, { key: "ArrowDown" });
  fireEvent.keyDown(textarea, { key: "ArrowDown" });
  fireEvent.keyDown(textarea, { key: "ArrowUp" });
  fireEvent.keyDown(textarea, { key: "Enter" });
  expect(textarea).toHaveValue("@a/very/long/path/alpha-long.ts ");
  expect(screen.queryByRole("listbox", { name: "Files" })).toBeNull();

  fireEvent.change(textarea, { target: { value: "see @other", selectionStart: 10 } });
  await screen.findByRole("listbox", { name: "Files" });
  fireEvent.keyDown(textarea, { key: "Tab" });
  expect(textarea).toHaveValue("see @other.ts ");

  fireEvent.change(textarea, { target: { value: "see @other", selectionStart: 10 } });
  await screen.findByRole("listbox", { name: "Files" });
  fireEvent.keyDown(textarea, { key: "Escape" });
  expect(screen.queryByRole("listbox", { name: "Files" })).toBeNull();
});

test("picking a path with spaces wraps it in quotes", async () => {
  const textarea = await openChat();
  fireEvent.change(textarea, { target: { value: "@notes", selectionStart: 6 } });

  const listbox = await screen.findByRole("listbox", { name: "Files" });
  const option = within(listbox).getByRole("option", { name: /my notes\.md/ });
  fireEvent.mouseDown(option);

  expect(textarea).toHaveValue('@"docs/my notes.md" ');
  expect(screen.queryByRole("listbox", { name: "Files" })).toBeNull();
});

test("does not open inside an address like a@b.c", async () => {
  const textarea = await openChat();
  const before = fileCalls("/chat/sessions/s1/files").length;
  fireEvent.change(textarea, { target: { value: "mail a@b.c", selectionStart: 10 } });
  expect(screen.queryByRole("listbox", { name: "Files" })).toBeNull();
  expect(fileCalls("/chat/sessions/s1/files")).toHaveLength(before);
});

test("new chat with a project loads /projects/p1/files once for many keys", async () => {
  render(wrap(<ChatScreen />));
  const textarea = await screen.findByLabelText("Message");
  expect(fileCalls("/projects/p1/files")).toHaveLength(0);

  fireEvent.change(textarea, { target: { value: "@", selectionStart: 1 } });
  await screen.findByRole("listbox", { name: "Files" });
  fireEvent.change(textarea, { target: { value: "@a", selectionStart: 2 } });
  fireEvent.change(textarea, { target: { value: "@al", selectionStart: 3 } });
  fireEvent.change(textarea, { target: { value: "@alp", selectionStart: 4 } });
  fireEvent.change(textarea, { target: { value: "@alph", selectionStart: 5 } });

  expect(fileCalls("/projects/p1/files")).toHaveLength(1);
});

test("new chat without a project makes no file list request", async () => {
  projectState.activeProjectId = "";
  projectState.projects = [];
  render(wrap(<ChatScreen />));
  const textarea = await screen.findByLabelText("Message");

  fireEvent.change(textarea, { target: { value: "@alpha", selectionStart: 6 } });
  await new Promise((r) => setTimeout(r, 30));
  expect(screen.queryByRole("listbox", { name: "Files" })).toBeNull();
  expect(apiFetch.mock.calls.filter(([p]) => String(p).endsWith("/files"))).toHaveLength(0);
});

test("skill list still opens and picks on /", async () => {
  const textarea = await openChat();
  fireEvent.change(textarea, { target: { value: "/", selectionStart: 1 } });

  const listbox = await screen.findByRole("listbox", { name: "Skills" });
  expect(within(listbox).getByText("/deploy-check")).toBeInTheDocument();
  fireEvent.keyDown(textarea, { key: "ArrowDown" });
  fireEvent.keyDown(textarea, { key: "Enter" });
  expect(textarea).toHaveValue("/review-pr ");
  expect(screen.queryByRole("listbox", { name: "Skills" })).toBeNull();
});

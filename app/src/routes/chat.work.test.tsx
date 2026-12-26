import { expect, test, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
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
import { Steps } from "../components/chat/Steps.js";
import { resetChatStore } from "../components/chat/useTurn.js";

const roster = [{ agent: "agent-a", toolCapable: true, models: [{ name: "model-a" }] }];
const at = "2026-01-01T00:00:01Z";
const baseSession = {
  id: "s1",
  title: "Work chat",
  model: "agent-a::model-a",
  projectId: "p1",
  freedom: "ask",
  foreignRead: null,
  createdAt: at,
  updatedAt: at,
};

let session: any;
let sessionsList: any[];
let questions: any[];
let copyState: any;
let copyDiff: string;
let takeOverError: string | null;

beforeEach(() => {
  resetChatStore();
  localStorage.clear();
  sessionStorage.clear();
  window.history.replaceState({}, "", "/chat?s=s1");
  session = { ...baseSession };
  sessionsList = [{ ...session, running: false, last: null, state: null }];
  questions = [];
  copyState = { exists: false };
  copyDiff = "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,1 +1,1 @@\n-old\n+new\n";
  takeOverError = null;
  apiFetch.mockReset();
  apiFetch.mockImplementation(async (path: string, opts: any) => {
    if (path === "/chat/models") return roster;
    if (path.replace("?projectId=p1", "") === "/chat/sessions" && opts.method === "GET") {
      return { sessions: sessionsList, more: false };
    }
    if (path === "/chat/sessions/s1" && opts.method === "GET") {
      return { session, messages: [{ id: "u1", role: "user", body: "do it", createdAt: at }], more: false, running: false, turn: null };
    }
    if (path === "/chat/sessions/s1" && opts.method === "PATCH") {
      session = { ...session, ...opts.body };
      return session;
    }
    if (path === "/chat/sessions/s1/questions" && opts.method === "GET") {
      return { questions };
    }
    if (path.startsWith("/chat/questions/") && opts.method === "POST") {
      const id = path.split("/").pop()!;
      const q = questions.find((x) => x.id === id);
      questions = questions.filter((x) => x.id !== id);
      return { ...q, status: opts.body.answer, answerText: opts.body.text ?? null };
    }
    if (path === "/chat/sessions/s1/trust" && opts.method === "POST") {
      session = { ...session, foreignRead: null };
      return session;
    }
    if (path === "/chat/sessions/s1/copy" && opts.method === "GET") return copyState;
    if (path === "/chat/sessions/s1/copy/diff" && opts.method === "GET") return { diff: copyDiff };
    if (path === "/chat/sessions/s1/copy/undo" && opts.method === "POST") {
      copyState = { ...copyState, commits: Math.max(0, (copyState.commits ?? 1) - 1) };
      return copyState;
    }
    if (path === "/chat/sessions/s1/copy/take-over" && opts.method === "POST") {
      if (takeOverError) throw new Error(takeOverError);
      copyState = { exists: false };
      return copyState;
    }
    if (path === "/chat/sessions/s1/copy" && opts.method === "DELETE") {
      copyState = { exists: false };
      return { ok: true };
    }
    return {};
  });
});

const renderChat = (qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })) => ({
  qc,
  ...render(<QueryClientProvider client={qc}><ChatScreen /></QueryClientProvider>),
});

const calls = (path: string, method: string) => apiFetch.mock.calls.filter(([p, o]) => p === path && o.method === method);

test("Freedom select sends the chosen level to the chat", async () => {
  renderChat();
  const select = (await screen.findByLabelText("Freedom")) as HTMLSelectElement;
  await waitFor(() => expect(select).not.toBeDisabled());
  expect(select.value).toBe("ask");
  const options = Array.from(select.options);
  expect(options.map((o) => o.text)).toEqual(["Read only", "Ask first", "Edit freely", "Work freely"]);
  for (const o of options) expect(o.title.length).toBeGreaterThan(0);

  fireEvent.change(select, { target: { value: "edit" } });
  await waitFor(() => expect(calls("/chat/sessions/s1", "PATCH")[0]?.[1].body).toEqual({ freedom: "edit" }));
});

test("Freedom select is disabled with the reason when there is no project", async () => {
  session = { ...baseSession, projectId: null, freedom: "read" };
  renderChat();
  const select = (await screen.findByLabelText("Freedom")) as HTMLSelectElement;
  expect(select).toBeDisabled();
  expect(select.value).toBe("read");
  expect(select.title).toBe("Pick a project to let the agent change files");
});

test("each kind of question card renders and answers with exact bodies", async () => {
  questions = [
    {
      id: "q-edit", sessionId: "s1", turnId: "t1", tool: "edit_file",
      summary: "edit_file src/app.ts", lastSentence: "Updating entry point", origins: [], status: "open", answerText: null,
    },
    {
      id: "q-new", sessionId: "s1", turnId: "t1", tool: "write_file",
      summary: "write_file src/new.ts", lastSentence: "Creating helper file", origins: [], status: "open", answerText: null,
    },
    {
      id: "q-cmd", sessionId: "s1", turnId: "t1", tool: "bash",
      summary: "npm test -- --run", lastSentence: "Running the suite", origins: [], status: "open", answerText: null,
    },
  ];
  renderChat();
  const cards = await screen.findAllByRole("group", { name: "Question from the agent" });
  expect(cards).toHaveLength(3);

  expect(within(cards[0]).getByText("src/app.ts")).toBeInTheDocument();
  expect(within(cards[0]).getByText("Updating entry point")).toBeInTheDocument();
  expect(within(cards[0]).getByRole("button", { name: "Always in this chat" })).toHaveAttribute("title", "all file changes");

  expect(within(cards[1]).getByText("src/new.ts")).toBeInTheDocument();
  expect(within(cards[1]).getByText("Creating helper file")).toBeInTheDocument();

  const cmdEl = within(cards[2]).getByText("npm test -- --run");
  expect(cmdEl.className).toContain("font-mono");
  expect(within(cards[2]).getByText("Running the suite")).toBeInTheDocument();
  expect(within(cards[2]).getByRole("button", { name: "Always in this chat" })).toHaveAttribute("title", "commands that begin with npm test");

  // Allow once
  fireEvent.click(within(cards[0]).getByRole("button", { name: "Allow once" }));
  await waitFor(() => expect(calls("/chat/questions/q-edit", "POST")[0]?.[1].body).toEqual({ answer: "once" }));

  // Answered card is one line and toggles detail on click
  const answeredBtn = await screen.findByRole("button", { name: /Allowed once/ });
  expect(answeredBtn).toHaveAttribute("aria-expanded", "false");
  expect(screen.queryByText("Updating entry point")).toBeNull();
  fireEvent.click(answeredBtn);
  expect(answeredBtn).toHaveAttribute("aria-expanded", "true");
  expect(screen.getByText("Updating entry point")).toBeInTheDocument();
  fireEvent.click(answeredBtn);
  expect(screen.queryByText("Updating entry point")).toBeNull();

  // Always in this chat
  const cmdCard = screen.getAllByRole("group", { name: "Question from the agent" }).find((c) => c.textContent?.includes("npm test -- --run"))!;
  fireEvent.click(within(cmdCard).getByRole("button", { name: "Always in this chat" }));
  await waitFor(() => expect(calls("/chat/questions/q-cmd", "POST")[0]?.[1].body).toEqual({ answer: "always" }));

  // No with reason
  const newCard = screen.getAllByRole("group", { name: "Question from the agent" }).find((c) => c.textContent?.includes("src/new.ts"))!;
  fireEvent.click(within(newCard).getByRole("button", { name: "No" }));
  const why = within(newCard).getByLabelText("Tell it why (optional)");
  fireEvent.change(why, { target: { value: "not needed" } });
  fireEvent.keyDown(why, { key: "Enter" });
  await waitFor(() => expect(calls("/chat/questions/q-new", "POST")[0]?.[1].body).toEqual({ answer: "no", text: "not needed" }));
});

test("No without a reason sends answer no with no text field", async () => {
  questions = [{
    id: "q-no", sessionId: "s1", turnId: "t1", tool: "bash",
    summary: "npm run lint", lastSentence: null, origins: [], status: "open", answerText: null,
  }];
  renderChat();
  const card = await screen.findByRole("group", { name: "Question from the agent" });
  fireEvent.click(within(card).getByRole("button", { name: "No" }));
  fireEvent.click(within(card).getByRole("button", { name: "Send" }));
  await waitFor(() => expect(calls("/chat/questions/q-no", "POST")[0]?.[1].body).toEqual({ answer: "no" }));
});

test("marked chat shows Read from the web, origins, no Always, and lifting trust clears the mark", async () => {
  session = { ...baseSession, foreignRead: { origins: ["https://example.com"], at } };
  questions = [{
    id: "q-web", sessionId: "s1", turnId: "t1", tool: "bash",
    summary: "npm test", lastSentence: "Testing after read", origins: ["https://example.com"], status: "open", answerText: null,
  }];
  renderChat();
  const card = await screen.findByRole("group", { name: "Question from the agent" });
  expect(within(card).getByText(/https:\/\/example\.com/)).toBeInTheDocument();
  expect(within(card).queryByRole("button", { name: "Always in this chat" })).toBeNull();

  const webBtn = screen.getByRole("button", { name: "Read from the web" });
  fireEvent.click(webBtn);
  const dialog = screen.getByRole("dialog", { name: "Read from the web" });
  expect(within(dialog).getByText("https://example.com")).toBeInTheDocument();
  fireEvent.click(within(dialog).getByRole("button", { name: "Trust this chat again" }));
  await waitFor(() => expect(calls("/chat/sessions/s1/trust", "POST")).toHaveLength(1));
  await waitFor(() => expect(screen.queryByRole("button", { name: "Read from the web" })).toBeNull());
});

test("changed files line opens diff, Undo, Take over with refusal, and Throw away confirmation", async () => {
  copyState = {
    exists: true,
    branch: "vibeops/chat-s1",
    base: "main",
    files: [
      { path: "src/a.ts", status: "M", additions: 20, deletions: 5 },
      { path: "src/b.ts", status: "M", additions: 10, deletions: 4 },
      { path: "src/c.ts", status: "A", additions: 10, deletions: 3 },
    ],
    additions: 40,
    deletions: 12,
    commits: 2,
  };
  takeOverError = "the project is on branch other, the copy was cut from main; switch back first";

  renderChat();
  const summaryBtn = await screen.findByRole("button", { name: "3 files changed, +40 -12" });
  fireEvent.click(summaryBtn);
  expect(await screen.findByText("Unified")).toBeInTheDocument();
  expect(calls("/chat/sessions/s1/copy/diff", "GET")).toHaveLength(1);
  expect(screen.queryByRole("button", { name: "Explain" })).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Undo" }));
  await waitFor(() => expect(calls("/chat/sessions/s1/copy/undo", "POST")).toHaveLength(1));

  fireEvent.click(screen.getByRole("button", { name: "Take over" }));
  expect(await screen.findByText(takeOverError)).toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: "Throw away" }));
  const confirmGroup = screen.getByRole("group", { name: "Throw away 3 files?" });
  fireEvent.click(within(confirmGroup).getByRole("button", { name: "Throw away" }));
  await waitFor(() => expect(calls("/chat/sessions/s1/copy", "DELETE")).toHaveLength(1));
});

test("list rows show state for needs and works without extra requests", async () => {
  sessionsList = [
    { ...baseSession, id: "s1", title: "Needs row", running: false, last: null, state: "needs" },
    { ...baseSession, id: "s2", title: "Works row", running: true, last: null, state: "works" },
    { ...baseSession, id: "s3", title: "Idle row", running: false, last: null, state: null },
  ];
  renderChat();
  const nav = screen.getByRole("navigation", { name: "Chats" });
  expect(await within(nav).findByText("Needs row")).toBeInTheDocument();
  expect(within(nav).getByLabelText("Needs you")).toBeInTheDocument();
  expect(within(nav).getByLabelText("Answer running")).toBeInTheDocument();
  expect(calls("/chat/sessions/s2/questions", "GET")).toHaveLength(0);
  expect(calls("/chat/sessions/s3/questions", "GET")).toHaveLength(0);
});

test("a new question arriving does not steal focus from the message box", async () => {
  const { qc } = renderChat();
  const box = await screen.findByRole("textbox", { name: "Message" });
  box.focus();
  expect(document.activeElement).toBe(box);

  questions = [{
    id: "q-focus", sessionId: "s1", turnId: "t1", tool: "bash",
    summary: "npm test", lastSentence: "Ready", origins: [], status: "open", answerText: null,
  }];
  await qc.invalidateQueries({ queryKey: ["chat", "questions", "s1"] });
  expect(await screen.findByRole("group", { name: "Question from the agent" })).toBeInTheDocument();
  expect(document.activeElement).toBe(box);
});

test("live steps show present step and count, open on click, and indent helper steps", () => {
  render(
    <Steps
      live
      steps={[
        { id: 1, name: "Read", input: { file_path: "a.ts" }, state: "ok", summary: "" },
        { id: 2, name: "Grep", input: { pattern: "foo" }, state: "running", summary: "", parent: 1 },
      ]}
    />,
  );
  const toggle = screen.getByRole("button", { name: "Searched files for foo, 2 steps" });
  expect(toggle).toHaveAttribute("aria-expanded", "false");
  expect(screen.queryByText("Read a.ts")).toBeNull();
  fireEvent.click(toggle);
  expect(toggle).toHaveAttribute("aria-expanded", "true");
  expect(screen.getByText("Read a.ts")).toBeInTheDocument();
  const entries = screen.getAllByTestId("tool-trace-entry");
  expect(within(entries[1]).getByRole("button").className).toContain("pl-10");
});

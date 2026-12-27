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
let messages: any[];
let running: boolean;
let turn: string | null;
let sessionsList: any[];
let questions: any[];
let copyState: any;
let copyDiff: string;
let commitDiffs: Record<string, string>;
let takeOverError: string | null;
let updateResponse: any;
let outputResponse: any;

beforeEach(() => {
  resetChatStore();
  localStorage.clear();
  sessionStorage.clear();
  window.history.replaceState({}, "", "/chat?s=s1");
  session = { ...baseSession };
  messages = [{ id: "u1", role: "user", body: "do it", createdAt: at }];
  running = false;
  turn = null;
  sessionsList = [{ ...session, running: false, last: null, state: null }];
  questions = [];
  copyState = { exists: false };
  copyDiff = "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,1 +1,1 @@\n-old\n+new\n";
  commitDiffs = {};
  takeOverError = null;
  updateResponse = null;
  outputResponse = { turn: null, status: "idle", next: 0, events: [] };
  apiFetch.mockReset();
  apiFetch.mockImplementation(async (path: string, opts: any) => {
    if (path === "/chat/models") return roster;
    if (path.replace("?projectId=p1", "") === "/chat/sessions" && opts.method === "GET") {
      return { sessions: sessionsList, more: false };
    }
    if (path === "/chat/sessions" && opts.method === "POST") {
      return { ...baseSession, id: "s2", ...opts.body };
    }
    if (path === "/chat/sessions/s1" && opts.method === "GET") {
      return { session, messages, more: false, running, turn };
    }
    if (path === "/chat/sessions/s2" && opts.method === "GET") {
      return { session: { ...baseSession, id: "s2" }, messages: [], more: false, running: false, turn: null };
    }
    if (path === "/chat/sessions/s1" && opts.method === "PATCH") {
      session = { ...session, ...opts.body };
      return session;
    }
    if (path.endsWith("/messages") && opts.method === "POST") {
      return { turn: "t-new" };
    }
    if (path.includes("/output") && opts.method === "GET") {
      return outputResponse;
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
    if (path.startsWith("/chat/sessions/s1/copy/diff?commit=") && opts.method === "GET") {
      const hash = decodeURIComponent(path.split("?commit=")[1]);
      return { diff: commitDiffs[hash] ?? copyDiff };
    }
    if (path === "/chat/sessions/s1/copy/diff" && opts.method === "GET") return { diff: copyDiff };
    if (path === "/chat/sessions/s1/copy/undo" && opts.method === "POST") {
      const next = (copyState.checkpoints ?? []).slice(1);
      copyState = { ...copyState, commits: next.length, checkpoints: next };
      return copyState;
    }
    if (path === "/chat/sessions/s1/copy/take-over" && opts.method === "POST") {
      if (takeOverError) throw new Error(takeOverError);
      copyState = { exists: false };
      return copyState;
    }
    if (path === "/chat/sessions/s1/copy/update" && opts.method === "POST") {
      copyState = updateResponse ?? { ...copyState, behind: false };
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

test("new chat enables Freedom when a project is chosen, keeps draft value, and sends it with the first message", async () => {
  window.history.replaceState({}, "", "/chat");
  renderChat();
  const select = (await screen.findByLabelText("Freedom")) as HTMLSelectElement;
  expect(select).not.toBeDisabled();
  expect(select.value).toBe("ask");

  fireEvent.change(select, { target: { value: "edit" } });
  expect(select.value).toBe("edit");

  // Switching to No project disables at read, switching back restores the draft value.
  const projSelect = screen.getByLabelText("Project") as HTMLSelectElement;
  fireEvent.change(projSelect, { target: { value: "" } });
  expect(select).toBeDisabled();
  expect(select.value).toBe("read");
  fireEvent.change(projSelect, { target: { value: "p1" } });
  expect(select).not.toBeDisabled();
  expect(select.value).toBe("edit");

  const box = screen.getByRole("textbox", { name: "Message" });
  fireEvent.change(box, { target: { value: "start editing" } });
  fireEvent.keyDown(box, { key: "Enter" });
  await waitFor(() => expect(calls("/chat/sessions", "POST")).toHaveLength(1));
  expect(calls("/chat/sessions", "POST")[0][1].body).toEqual({
    model: "agent-a::model-a",
    projectId: "p1",
    freedom: "edit",
  });
});

test("each kind of question card renders detail and answers with exact bodies", async () => {
  const head25 = Array.from({ length: 25 }, (_, i) => `line ${i + 1}`).join("\n");
  questions = [
    {
      id: "q-edit", sessionId: "s1", turnId: "t1", tool: "edit_file",
      summary: "edit_file src/app.ts",
      detail: {
        kind: "edit",
        path: "src/app.ts",
        edits: [{ old: "const a = 1;", new: "const a = 2;" }],
        more: 2,
        always: "all file changes",
      },
      lastSentence: "Updating entry point", origins: [], status: "open", answerText: null,
    },
    {
      id: "q-new", sessionId: "s1", turnId: "t1", tool: "write_file",
      summary: "write_file src/new.ts",
      detail: {
        kind: "write",
        path: "src/new.ts",
        exists: false,
        size: 120,
        head: head25,
        always: "all file changes",
      },
      lastSentence: "Creating helper file", origins: [], status: "open", answerText: null,
    },
    {
      id: "q-cmd", sessionId: "s1", turnId: "t1", tool: "bash",
      summary: "npm test -- --run",
      detail: {
        kind: "command",
        command: "npm test -- --run",
        always: "commands that begin with npm test",
      },
      lastSentence: "Running the suite", origins: [], status: "open", answerText: null,
    },
    {
      id: "q-chain", sessionId: "s1", turnId: "t1", tool: "bash",
      summary: "npm test && echo done",
      detail: { kind: "command", command: "npm test && echo done" },
      lastSentence: "Chained", origins: [], status: "open", answerText: null,
    },
    {
      id: "q-other", sessionId: "s1", turnId: "t1", tool: "custom",
      summary: "custom {}",
      detail: { kind: "other", input: "{\"target\":\"stage\"}" },
      lastSentence: null, origins: [], status: "open", answerText: null,
    },
    {
      id: "q-legacy", sessionId: "s1", turnId: "t1", tool: "edit_file",
      summary: "edit_file legacy.ts",
      lastSentence: null, origins: [], status: "open", answerText: null,
    },
  ];
  running = true;
  turn = "t1";
  renderChat();
  const cards = await screen.findAllByRole("group", { name: "Question from the agent" });
  expect(cards).toHaveLength(6);

  // Edit card: diff lines + more + always text in button
  expect(within(cards[0]).getByText("src/app.ts")).toBeInTheDocument();
  expect(within(cards[0]).getByText("-const a = 1;")).toBeInTheDocument();
  expect(within(cards[0]).getByText("+const a = 2;")).toBeInTheDocument();
  expect(within(cards[0]).getByText("and 2 more edits")).toBeInTheDocument();
  expect(within(cards[0]).getByText("Updating entry point")).toBeInTheDocument();
  expect(within(cards[0]).getByText("Change this file?")).toBeInTheDocument();
  expect(within(cards[0]).getByRole("button", { name: "Always in this chat: all file changes" })).toBeInTheDocument();

  // Write card: new file, size, capped at 20 lines
  expect(within(cards[1]).getByText("src/new.ts")).toBeInTheDocument();
  expect(within(cards[1]).getByText("new file")).toBeInTheDocument();
  expect(within(cards[1]).getByText("120 B")).toBeInTheDocument();
  expect(within(cards[1]).getByText(/line 20/)).toBeInTheDocument();
  expect(within(cards[1]).queryByText(/line 21/)).toBeNull();

  // Command card: whole command, folder line, always text in button
  const cmdEl = within(cards[2]).getByText("npm test -- --run");
  expect(cmdEl.className).toContain("font-mono");
  expect(within(cards[2]).getByText("in the chat's copy of Shop")).toBeInTheDocument();
  expect(within(cards[2]).getByRole("button", { name: "Always in this chat: commands that begin with npm test" })).toBeInTheDocument();

  // Chained command, other, and legacy card without detail.always have no Always button
  expect(within(cards[3]).queryByRole("button", { name: /^Always in this chat:/ })).toBeNull();
  expect(within(cards[4]).getByText("{\"target\":\"stage\"}")).toBeInTheDocument();
  expect(within(cards[4]).queryByRole("button", { name: /^Always in this chat:/ })).toBeNull();
  expect(within(cards[5]).getByText("edit_file legacy.ts")).toBeInTheDocument();
  expect(within(cards[5]).queryByRole("button", { name: /^Always in this chat:/ })).toBeNull();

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

  // Always
  const cmdCard = screen.getAllByRole("group", { name: "Question from the agent" }).find((c) => c.textContent?.includes("npm test -- --run"))!;
  fireEvent.click(within(cmdCard).getByRole("button", { name: "Always in this chat: commands that begin with npm test" }));
  await waitFor(() => expect(calls("/chat/questions/q-cmd", "POST")[0]?.[1].body).toEqual({ answer: "always" }));

  // No with reason
  const newCard = screen.getAllByRole("group", { name: "Question from the agent" }).find((c) => c.textContent?.includes("src/new.ts"))!;
  fireEvent.click(within(newCard).getByRole("button", { name: "No" }));
  const why = within(newCard).getByLabelText("Tell it why (optional)");
  fireEvent.change(why, { target: { value: "not needed" } });
  fireEvent.keyDown(why, { key: "Enter" });
  await waitFor(() => expect(calls("/chat/questions/q-new", "POST")[0]?.[1].body).toEqual({ answer: "no", text: "not needed" }));
});

test("write card shows replaces the file when exists is true", async () => {
  questions = [{
    id: "q-rep", sessionId: "s1", turnId: "t1", tool: "write_file",
    summary: "write_file src/old.ts",
    detail: { kind: "write", path: "src/old.ts", exists: true, size: 2048, head: "export {};", always: "all file changes" },
    lastSentence: null, origins: [], status: "open", answerText: null,
  }];
  renderChat();
  const card = await screen.findByRole("group", { name: "Question from the agent" });
  expect(within(card).getByText("replaces the file")).toBeInTheDocument();
  expect(within(card).getByText("2.0 KB")).toBeInTheDocument();
  expect(within(card).getByText("Replace this file?")).toBeInTheDocument();
});

test("with an open question the line says it waits for the answer", async () => {
  questions = [{
    id: "q-wait", sessionId: "s1", turnId: "t1", tool: "bash",
    summary: "npm run lint",
    detail: { kind: "command", command: "npm run lint" },
    lastSentence: null, origins: [], status: "open", answerText: null,
  }];
  running = true;
  turn = "t1";
  renderChat();
  await screen.findByRole("group", { name: "Question from the agent" });
  expect(await screen.findByText("Waiting for your answer")).toBeInTheDocument();
  expect(screen.queryByText("Working...")).toBeNull();
});

test("No without a reason sends answer no with no text field", async () => {
  questions = [{
    id: "q-no", sessionId: "s1", turnId: "t1", tool: "bash",
    summary: "npm run lint",
    detail: { kind: "command", command: "npm run lint", always: "commands that begin with npm run" },
    lastSentence: null, origins: [], status: "open", answerText: null,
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
    summary: "npm test",
    detail: { kind: "command", command: "npm test", always: "commands that begin with npm test" },
    lastSentence: "Testing after read", origins: ["https://example.com"], status: "open", answerText: null,
  }];
  renderChat();
  const card = await screen.findByRole("group", { name: "Question from the agent" });
  expect(within(card).getByText(/https:\/\/example\.com/)).toBeInTheDocument();
  expect(within(card).queryByRole("button", { name: /^Always in this chat:/ })).toBeNull();

  const webBtn = screen.getByRole("button", { name: "Read from the web" });
  fireEvent.click(webBtn);
  const dialog = screen.getByRole("dialog", { name: "Read from the web" });
  expect(within(dialog).getByText("https://example.com")).toBeInTheDocument();
  fireEvent.click(within(dialog).getByRole("button", { name: "Trust this chat again" }));
  await waitFor(() => expect(calls("/chat/sessions/s1/trust", "POST")).toHaveLength(1));
  await waitFor(() => expect(screen.queryByRole("button", { name: "Read from the web" })).toBeNull());
});

test("question card stands after running steps and running answer text", async () => {
  running = true;
  turn = "t1";
  outputResponse = {
    turn: "t1",
    status: "running",
    next: 2,
    events: [
      { t: "step", step: { id: 1, name: "Read", input: { file_path: "a.ts" }, state: "ok", summary: "" } },
      { t: "text", s: "Live reply text" },
    ],
  };
  questions = [{
    id: "q-last", sessionId: "s1", turnId: "t1", tool: "bash",
    summary: "npm test",
    detail: { kind: "command", command: "npm test", always: "commands that begin with npm test" },
    lastSentence: "Wait", origins: [], status: "open", answerText: null,
  }];
  renderChat();
  const liveText = await screen.findByText("Live reply text");
  const card = await screen.findByRole("group", { name: "Question from the agent" });
  expect(liveText.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

test("changes attach to each answer, Undo only on newest checkpoint, plain text when absent, total only for multiple answers", async () => {
  const hash1 = "1111111111111111111111111111111111111111";
  const hash2 = "2222222222222222222222222222222222222222";
  const goneHash = "0000000000000000000000000000000000000000";

  messages = [
    { id: "u0", role: "user", body: "old", createdAt: at },
    { id: "a0", role: "assistant", body: "reverted", createdAt: at, meta: { status: "ok", changed: { files: 1, additions: 1, deletions: 0 }, checkpoint: goneHash } },
    { id: "u1", role: "user", body: "first", createdAt: at },
    { id: "a1", role: "assistant", body: "done 1", createdAt: at, meta: { status: "ok", changed: { files: 1, additions: 10, deletions: 2 }, checkpoint: hash1 } },
    { id: "u2", role: "user", body: "second", createdAt: at },
    { id: "a2", role: "assistant", body: "done 2", createdAt: at, meta: { status: "ok", changed: { files: 2, additions: 30, deletions: 10 }, checkpoint: hash2 } },
  ];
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
    checkpoints: [hash2, hash1],
  };
  commitDiffs[hash2] = "diff --git a/src/b.ts b/src/b.ts\n--- a/src/b.ts\n+++ b/src/b.ts\n@@ -1,1 +1,1 @@\n-b1\n+b2\n";
  takeOverError = "the project is on branch other, the copy was cut from main; switch back first";

  renderChat();

  // Gone checkpoint is plain text, no button
  const goneEl = await screen.findByText("1 file changed, +1 -0");
  expect(goneEl.tagName).toBe("P");

  // Only one Undo button exists (on the newest checkpoint, a2)
  const undoButtons = await screen.findAllByRole("button", { name: "Undo" });
  expect(undoButtons).toHaveLength(1);

  // Clicking newest answer line opens commit diff in place
  const newestBtn = screen.getByRole("button", { name: "2 files changed, +30 -10" });
  fireEvent.click(newestBtn);
  expect(await screen.findByText("b2")).toBeInTheDocument();
  expect(screen.queryByText("Unified")).toBeNull();
  expect(calls(`/chat/sessions/s1/copy/diff?commit=${hash2}`, "GET")).toHaveLength(1);

  // Multiple answers changed files -> total line appears above Take over / Throw away
  expect(screen.getByRole("button", { name: "3 files changed, +40 -12" })).toBeInTheDocument();

  // Undo posts /copy/undo
  fireEvent.click(undoButtons[0]);
  await waitFor(() => expect(calls("/chat/sessions/s1/copy/undo", "POST")).toHaveLength(1));

  // Take over refusal shows as its text
  fireEvent.click(screen.getByRole("button", { name: "Take over" }));
  expect(await screen.findByText(takeOverError)).toBeInTheDocument();

  // Throw away confirms naming file count
  fireEvent.click(screen.getByRole("button", { name: "Throw away" }));
  const confirmGroup = screen.getByRole("group", { name: "Throw away 3 files?" });
  fireEvent.click(within(confirmGroup).getByRole("button", { name: "Throw away" }));
  await waitFor(() => expect(calls("/chat/sessions/s1/copy", "DELETE")).toHaveLength(1));
});

test("total line is hidden when only one answer changed files", async () => {
  const hash1 = "1111111111111111111111111111111111111111";
  messages = [
    { id: "u1", role: "user", body: "first", createdAt: at },
    { id: "a1", role: "assistant", body: "done 1", createdAt: at, meta: { status: "ok", changed: { files: 1, additions: 4, deletions: 1 }, checkpoint: hash1 } },
  ];
  copyState = {
    exists: true,
    branch: "vibeops/chat-s1",
    base: "main",
    files: [{ path: "src/a.ts", status: "M", additions: 4, deletions: 1 }],
    additions: 4,
    deletions: 1,
    commits: 1,
    checkpoints: [hash1],
  };
  renderChat();
  const lines = await screen.findAllByRole("button", { name: "1 file changed, +4 -1" });
  expect(lines).toHaveLength(1);
  expect(screen.getByRole("button", { name: "Take over" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Throw away" })).toBeInTheDocument();
});

test("list rows show state for needs and works without extra requests", async () => {
  sessionsList = [
    { ...baseSession, id: "s1", title: "Needs row", running: true, last: null, state: "needs" },
    { ...baseSession, id: "s2", title: "Works row", running: true, last: null, state: "works" },
    { ...baseSession, id: "s3", title: "Idle row", running: false, last: null, state: null },
  ];
  running = true;
  turn = "t1";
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
    summary: "npm test",
    detail: { kind: "command", command: "npm test", always: "commands that begin with npm test" },
    lastSentence: "Ready", origins: [], status: "open", answerText: null,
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
  const toggle = screen.getByRole("button", { name: "Searching files for foo, 2 steps" });
  expect(toggle).toHaveAttribute("aria-expanded", "false");
  expect(screen.queryByText("Read a.ts")).toBeNull();
  fireEvent.click(toggle);
  expect(toggle).toHaveAttribute("aria-expanded", "true");
  expect(screen.getByText("Read a.ts")).toBeInTheDocument();
  const entries = screen.getAllByTestId("tool-trace-entry");
  expect(within(entries[1]).getByRole("button").className).toContain("pl-10");
});

test("answered question lines are gone when no turn is running while Take over stays", async () => {
  running = true;
  turn = "t1";
  copyState = {
    exists: true,
    branch: "vibeops/chat-s1",
    base: "main",
    files: [{ path: "src/a.ts", status: "M", additions: 1, deletions: 0 }],
    additions: 1,
    deletions: 0,
    commits: 1,
    checkpoints: ["1111111111111111111111111111111111111111"],
  };
  questions = [{
    id: "q-done", sessionId: "s1", turnId: "t1", tool: "bash",
    summary: "npm test",
    detail: { kind: "command", command: "npm test" },
    lastSentence: null, origins: [], status: "open", answerText: null,
  }];
  const { qc } = renderChat();
  const card = await screen.findByRole("group", { name: "Question from the agent" });
  fireEvent.click(within(card).getByRole("button", { name: "Allow once" }));
  expect(await screen.findByRole("button", { name: /Allowed once/ })).toBeInTheDocument();

  running = false;
  turn = null;
  await qc.invalidateQueries({ queryKey: ["chat", "session", "s1"] });
  await waitFor(() => expect(screen.queryByRole("button", { name: /Allowed once/ })).toBeNull());
  expect(screen.queryByText("Always allowed in this chat")).toBeNull();
  expect(screen.queryByText("Declined")).toBeNull();
  expect(screen.getByRole("button", { name: "Take over" })).toBeInTheDocument();
});

test("Update the copy button calls /copy/update and fills conflict text in the message box", async () => {
  copyState = {
    exists: true,
    branch: "vibeops/chat-s1",
    base: "main",
    files: [{ path: "a.ts", status: "M", additions: 1, deletions: 1 }],
    additions: 1,
    deletions: 1,
    commits: 1,
    checkpoints: ["1111111111111111111111111111111111111111"],
    behind: true,
  };
  updateResponse = { ...copyState, behind: false, conflicts: ["a.ts", "b.ts"] };
  renderChat();
  const updateBtn = await screen.findByRole("button", { name: "Update the copy" });
  fireEvent.click(updateBtn);
  await waitFor(() => expect(calls("/chat/sessions/s1/copy/update", "POST")).toHaveLength(1));
  const box = screen.getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement;
  await waitFor(() => expect(box.value).toBe("Resolve the merge conflicts in a.ts, b.ts."));
});

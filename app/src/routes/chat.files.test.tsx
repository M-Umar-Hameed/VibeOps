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
import { resetChatStore } from "../components/chat/useTurn.js";
import { resetFilePanelState } from "../components/chat/FilePanel.js";
import { applyInvalidation } from "../lib/events.js";

const roster = [{ agent: "agent-a", toolCapable: true, models: [{ name: "model-a" }] }];
const at = "2026-01-01T00:00:01Z";
const baseSession = {
  id: "s1",
  title: "Files chat",
  model: "agent-a::model-a",
  projectId: "p1",
  freedom: "ask",
  foreignRead: null,
  createdAt: at,
  updatedAt: at,
};

let session: any;
let messages: any[];
let fileTree: any;
let fileContents: Record<string, any>;
let fileSearch: any;
let copyState: any;
let copyDiff: string;

beforeEach(() => {
  resetChatStore();
  resetFilePanelState();
  localStorage.clear();
  sessionStorage.clear();
  window.history.replaceState({}, "", "/chat?s=s1");
  session = { ...baseSession };
  messages = [{ id: "u1", role: "user", body: "check code", createdAt: at }];
  fileTree = {
    root: "copy",
    branch: "vibeops/chat-s1",
    files: ["README.md", "src/a.ts", "src/sub/new.ts"],
    more: false,
    changed: [
      { path: "src/a.ts", status: "M" },
      { path: "src/sub/new.ts", status: "A" },
    ],
  };
  fileContents = {
    "src/a.ts": {
      path: "src/a.ts",
      size: 120,
      text: Array.from({ length: 25 }, (_, i) => `const line${i + 1} = ${i + 1};`).join("\n"),
      truncated: false,
      binary: false,
      changedLines: [[12, 13]],
    },
  };
  fileSearch = {
    hits: [{ path: "src/a.ts", line: 12, text: "const line12 = 12;" }],
    more: false,
  };
  copyState = { exists: false };
  copyDiff = "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,1 +1,1 @@\n-old\n+new\n";
  apiFetch.mockReset();
  apiFetch.mockImplementation(async (path: string, opts: any) => {
    if (path === "/chat/models") return roster;
    if (path.replace("?projectId=p1", "") === "/chat/sessions" && opts.method === "GET") {
      return { sessions: [{ ...session, running: false, last: null, state: null }], more: false };
    }
    if (path === "/chat/sessions/s1" && opts.method === "GET") {
      return { session, messages, more: false, running: false, turn: null };
    }
    if (path === "/chat/sessions/s1/questions" && opts.method === "GET") return { questions: [] };
    if (path === "/chat/sessions/s1/copy" && opts.method === "GET") return copyState;
    if (path === "/chat/sessions/s1/copy/diff" && opts.method === "GET") return { diff: copyDiff };
    if (path === "/chat/sessions/s1/files" && opts.method === "GET") return fileTree;
    if (path.startsWith("/chat/sessions/s1/files/content?path=") && opts.method === "GET") {
      const target = decodeURIComponent(path.split("?path=")[1]);
      const entry = fileContents[target];
      if (entry instanceof Error) throw entry;
      return entry ?? { path: target, size: 0, text: "", truncated: false, binary: false, changedLines: [] };
    }
    if (path.startsWith("/chat/sessions/s1/files/search?q=") && opts.method === "GET") {
      return fileSearch;
    }
    return {};
  });
});

const renderChat = (qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })) => ({
  qc,
  ...render(<QueryClientProvider client={qc}><ChatScreen /></QueryClientProvider>),
});

const calls = (predicate: (path: string, method: string) => boolean) =>
  apiFetch.mock.calls.filter(([p, o]) => predicate(p, o.method));

test("opens and closes the file panel by button and Esc", async () => {
  renderChat();
  const btn = await screen.findByRole("button", { name: "Files" });
  expect(btn).toHaveAttribute("aria-expanded", "false");
  expect(screen.queryByRole("complementary", { name: "File panel" })).toBeNull();

  fireEvent.click(btn);
  const panel = screen.getByRole("complementary", { name: "File panel" });
  // The panel has the same words as tabs and its own close button.
  const header = document.querySelector("header")!;
  expect(within(header).queryByRole("button", { name: "Files" })).toBeNull();

  const input = within(panel).getByLabelText("Find a file or text");
  input.focus();
  fireEvent.keyDown(input, { key: "Escape" });
  expect(screen.queryByRole("complementary", { name: "File panel" })).toBeNull();
  const back = within(header).getByRole("button", { name: "Files" });
  expect(document.activeElement).toBe(back);

  fireEvent.click(back);
  expect(screen.getByRole("complementary", { name: "File panel" })).toBeInTheDocument();
  fireEvent.click(within(screen.getByRole("complementary", { name: "File panel" })).getByRole("button", { name: "Close files" }));
  expect(screen.queryByRole("complementary", { name: "File panel" })).toBeNull();
});

test("tree starts with folders closed, opens on click, and shows M and A marks", async () => {
  renderChat();
  fireEvent.click(await screen.findByRole("button", { name: "Files" }));
  const panel = screen.getByRole("complementary", { name: "File panel" });

  expect(await within(panel).findByRole("button", { name: "README.md" })).toBeInTheDocument();
  const srcFolder = within(panel).getByRole("button", { name: "src" });
  expect(srcFolder).toHaveAttribute("aria-expanded", "false");
  expect(within(panel).queryByText("a.ts")).toBeNull();

  fireEvent.click(srcFolder);
  expect(srcFolder).toHaveAttribute("aria-expanded", "true");
  const aBtn = within(panel).getByRole("button", { name: /a\.ts/ });
  expect(within(aBtn).getByText("M")).toBeInTheDocument();

  const subFolder = within(panel).getByRole("button", { name: "sub" });
  fireEvent.click(subFolder);
  const newBtn = within(panel).getByRole("button", { name: /new\.ts/ });
  expect(within(newBtn).getByText("A")).toBeInTheDocument();
});

test("find by name ranks file-name matches before folder-only matches and caps at 50", async () => {
  const filler = Array.from({ length: 60 }, (_, i) => `items/item-${i}/doc.txt`);
  fileTree = {
    root: "project",
    branch: "main",
    files: ["foo/other.ts", "dir/my-foo.ts", ...filler],
    more: false,
    changed: [],
  };
  renderChat();
  fireEvent.click(await screen.findByRole("button", { name: "Files" }));
  const panel = screen.getByRole("complementary", { name: "File panel" });
  await within(panel).findByRole("button", { name: "foo" });

  const input = within(panel).getByLabelText("Find a file or text");
  fireEvent.change(input, { target: { value: "foo" } });
  const nav = within(panel).getByRole("navigation", { name: "Files list" });
  const rows = within(nav).getAllByRole("button").map((b) => b.textContent);
  expect(rows).toEqual(["dir/my-foo.ts", "foo/other.ts"]);

  fireEvent.change(input, { target: { value: "it" } });
  const cappedRows = within(nav).getAllByRole("button");
  expect(cappedRows).toHaveLength(50);
});

test("find by text sends no request under 3 letters and one request from 3 letters after debounce", async () => {
  renderChat();
  fireEvent.click(await screen.findByRole("button", { name: "Files" }));
  const panel = screen.getByRole("complementary", { name: "File panel" });
  const input = within(panel).getByLabelText("Find a file or text");

  fireEvent.change(input, { target: { value: "li" } });
  await new Promise((r) => setTimeout(r, 380));
  expect(calls((p, m) => m === "GET" && p.startsWith("/chat/sessions/s1/files/search"))).toHaveLength(0);

  fireEvent.change(input, { target: { value: "line12" } });
  await waitFor(() => expect(within(panel).getByText("src/a.ts:12")).toBeInTheDocument(), { timeout: 1500 });
  const searchCalls = calls((p, m) => m === "GET" && p.startsWith("/chat/sessions/s1/files/search"));
  expect(searchCalls).toHaveLength(1);
  expect(searchCalls[0][0]).toBe("/chat/sessions/s1/files/search?q=line12");
});

test("opening a hit fetches content, shows path, Copy path, line numbers, and changed-line mark", async () => {
  renderChat();
  fireEvent.click(await screen.findByRole("button", { name: "Files" }));
  const panel = screen.getByRole("complementary", { name: "File panel" });
  const input = within(panel).getByLabelText("Find a file or text");

  fireEvent.change(input, { target: { value: "line12" } });
  const hit = await within(panel).findByRole("button", { name: /src\/a\.ts:12/ });
  fireEvent.click(hit);

  expect(await within(panel).findByRole("button", { name: "Line 12" })).toBeInTheDocument();
  expect(within(panel).getByText("Copy path")).toBeInTheDocument();
  expect(within(panel).getByText("src/a.ts")).toBeInTheDocument();
  const row12 = within(panel).getByRole("button", { name: "Line 12" }).parentElement!;
  expect(row12).toHaveAttribute("data-changed", "true");
  expect(calls((p, m) => m === "GET" && p === "/chat/sessions/s1/files/content?path=src%2Fa.ts")).toHaveLength(1);
});

test("Ask about these lines quotes selected range into the message box and focuses it", async () => {
  renderChat();
  fireEvent.click(await screen.findByRole("button", { name: "Files" }));
  const panel = screen.getByRole("complementary", { name: "File panel" });
  fireEvent.click(await within(panel).findByRole("button", { name: "src" }));
  fireEvent.click(within(panel).getByRole("button", { name: /a\.ts/ }));

  const line12 = await within(panel).findByRole("button", { name: "Line 12" });
  const line14 = within(panel).getByRole("button", { name: "Line 14" });
  fireEvent.click(line12);
  fireEvent.click(line14, { shiftKey: true });

  fireEvent.click(within(panel).getByRole("button", { name: "Ask about these lines" }));
  const box = screen.getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement;
  expect(box.value).toBe("src/a.ts:12-14\n> const line12 = 12;\n> const line13 = 13;\n> const line14 = 14;");
  expect(document.activeElement).toBe(box);
});

test("path in an answer opens the panel at that line while unknown paths stay text", async () => {
  messages = [
    { id: "u1", role: "user", body: "where", createdAt: at },
    { id: "a1", role: "assistant", body: "Check src/a.ts:12 and nope/x.ts and [link](src/a.ts:14).\n\n```\nsrc/a.ts:15\n```", createdAt: at, meta: { status: "ok" } },
  ];
  renderChat();

  const linkBtn = await screen.findByRole("button", { name: "src/a.ts:12" });
  expect(screen.getByRole("button", { name: "link" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "nope/x.ts" })).toBeNull();
  expect(screen.queryByRole("button", { name: "src/a.ts:15" })).toBeNull();
  expect(screen.getByText(/nope\/x\.ts/)).toBeInTheDocument();
  expect(screen.getByText("src/a.ts:15")).toBeInTheDocument();

  fireEvent.click(linkBtn);
  const panel = await screen.findByRole("complementary", { name: "File panel" });
  expect(await within(panel).findByRole("button", { name: "Line 12" })).toBeInTheDocument();
  expect(within(panel).getByText("Copy path")).toBeInTheDocument();
});

test("a chat without a project has no Files button", async () => {
  session = { ...baseSession, projectId: null, freedom: "read" };
  renderChat();
  await screen.findByRole("heading", { name: "Files chat" });
  expect(screen.queryByRole("button", { name: "Files" })).toBeNull();
});

test("a refused file shows the server text", async () => {
  const refusal = "this file holds secrets; open it in your editor";
  fileTree = { root: "copy", branch: "main", files: [".env"], more: false, changed: [] };
  fileContents[".env"] = new Error(refusal);
  renderChat();
  fireEvent.click(await screen.findByRole("button", { name: "Files" }));
  const panel = screen.getByRole("complementary", { name: "File panel" });
  fireEvent.click(await within(panel).findByRole("button", { name: ".env" }));
  expect(await within(panel).findByText(refusal)).toBeInTheDocument();
});

test("Changes view shows the diff viewer, Take over, and Throw away", async () => {
  copyState = {
    exists: true,
    branch: "vibeops/chat-s1",
    base: "main",
    files: [{ path: "src/a.ts", status: "M", additions: 1, deletions: 1 }],
    additions: 1,
    deletions: 1,
    commits: 1,
  };
  renderChat();
  fireEvent.click(await screen.findByRole("button", { name: "Files" }));
  const panel = screen.getByRole("complementary", { name: "File panel" });
  fireEvent.click(within(panel).getByRole("button", { name: "Changes" }));
  expect(await within(panel).findByText("new")).toBeInTheDocument();
  expect(within(panel).queryByText("Unified")).toBeNull();
  expect(within(panel).getByRole("button", { name: "Take over" })).toBeInTheDocument();
  expect(within(panel).getByRole("button", { name: "Throw away" })).toBeInTheDocument();
});

test("chat.changed invalidation refetches the file tree and the open file", async () => {
  const { qc } = renderChat();
  fireEvent.click(await screen.findByRole("button", { name: "Files" }));
  const panel = screen.getByRole("complementary", { name: "File panel" });
  fireEvent.click(await within(panel).findByRole("button", { name: "src" }));
  fireEvent.click(within(panel).getByRole("button", { name: /a\.ts/ }));
  await within(panel).findByRole("button", { name: "Line 12" });

  const treeBefore = calls((p, m) => m === "GET" && p === "/chat/sessions/s1/files").length;
  const contentBefore = calls((p, m) => m === "GET" && p === "/chat/sessions/s1/files/content?path=src%2Fa.ts").length;

  applyInvalidation(qc, "chat.changed");
  await waitFor(() => {
    expect(calls((p, m) => m === "GET" && p === "/chat/sessions/s1/files").length).toBeGreaterThan(treeBefore);
    expect(calls((p, m) => m === "GET" && p === "/chat/sessions/s1/files/content?path=src%2Fa.ts").length).toBeGreaterThan(contentBefore);
  });
});

test("the graph has its own button, also in a chat without a project", async () => {
  session = { ...baseSession, projectId: null };
  messages = [
    { id: "u1", role: "user", body: "look", createdAt: at },
    { id: "a1", role: "assistant", body: "done", createdAt: at, meta: { status: "ok", steps: [{ id: 1, name: "web_search", input: { query: "x" }, state: "ok", summary: "" }] } },
  ];
  renderChat();
  const button = await screen.findByRole("button", { name: "Graph" });
  expect(screen.queryByRole("button", { name: "Files" })).toBeNull();
  fireEvent.click(button);
  const panel = await screen.findByLabelText("File panel");
  expect(within(panel).getAllByText(/Searched the web for/).length).toBeGreaterThan(0); // the node and its title
  expect(within(panel).queryByRole("button", { name: "Changes" })).toBeNull();
  expect(within(document.querySelector("header")!).queryByRole("button", { name: "Graph" })).toBeNull();
  fireEvent.click(within(panel).getByRole("button", { name: "Close files" }));
  expect(screen.queryByLabelText("File panel")).toBeNull();
});

test("opening another chat whose panel is closed does not move the focus to Files", async () => {
  const usual = apiFetch.getMockImplementation()!;
  const other = { ...baseSession, id: "s2", title: "Other chat" };
  apiFetch.mockImplementation(async (path: string, opts: any) => {
    if (path.replace("?projectId=p1", "") === "/chat/sessions" && opts.method === "GET") {
      return { sessions: [session, other].map((s) => ({ ...s, running: false, last: null, state: null })), more: false };
    }
    if (path === "/chat/sessions/s2" && opts.method === "GET") return { session: other, messages: [], more: false, running: false, turn: null };
    if (path === "/chat/sessions/s2/copy") return { exists: false };
    if (path === "/chat/sessions/s2/questions") return { questions: [] };
    return usual(path, opts);
  });
  renderChat();
  // Both were open once, so the second visit draws the other chat at once.
  fireEvent.click(await screen.findByText("Other chat"));
  await screen.findByRole("heading", { name: "Other chat" });
  fireEvent.click(screen.getByText("Files chat"));
  await screen.findByRole("heading", { name: "Files chat" });
  fireEvent.click(await screen.findByRole("button", { name: "Files" }));
  await screen.findByRole("complementary", { name: "File panel" });
  fireEvent.click(screen.getByText("Other chat"));
  await screen.findByRole("heading", { name: "Other chat" });
  expect(await screen.findByRole("button", { name: "Files" })).not.toHaveFocus();
});

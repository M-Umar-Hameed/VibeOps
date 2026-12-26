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

const roster = [{ agent: "agent-a", toolCapable: true, models: [{ name: "model-a" }] }];
const at = "2026-01-01T00:00:01Z";
const baseSession = {
  id: "s1",
  title: "Publish chat",
  model: "agent-a::model-a",
  projectId: "p1",
  freedom: "ask",
  foreignRead: null,
  createdAt: at,
  updatedAt: at,
};

let copyState: any;
let publishInfo: any;
let prStateData: any;
let commentsResponse: any;

beforeEach(() => {
  resetChatStore();
  localStorage.clear();
  sessionStorage.clear();
  window.history.replaceState({}, "", "/chat?s=s1");
  copyState = {
    exists: true,
    branch: "vibeops/chat-s1",
    base: "main",
    files: [{ path: "src/a.ts", status: "M", additions: 2, deletions: 1 }],
    additions: 2,
    deletions: 1,
    commits: 1,
    checkpoints: ["1111111111111111111111111111111111111111"],
  };
  publishInfo = {
    ok: true,
    remote: "origin",
    remoteUrl: "https://github.com/org/repo.git",
    squashMessage: "Publish chat\n\n- add change\n\nFiles:\n- src/a.ts",
    pr: {
      title: "Publish chat",
      body: "- add change\n\nFiles:\n- src/a.ts",
      base: "main",
      branch: "vibeops/chat-s1",
      remote: "origin",
      remoteUrl: "https://github.com/org/repo.git",
      sentence: "Pushes branch vibeops/chat-s1 to https://github.com/org/repo.git and opens a pull request.",
    },
  };
  prStateData = null;
  commentsResponse = {
    text: '<UNTRUSTED label="pull request https://github.com/org/repo.git">\nOpen review comments:\n- src/a.ts:1\n  rev: fix typo\n</UNTRUSTED>',
    origin: "https://github.com/org/repo.git",
  };
  apiFetch.mockReset();
  apiFetch.mockImplementation(async (path: string, opts: any) => {
    if (path === "/chat/models") return roster;
    if (path.replace("?projectId=p1", "") === "/chat/sessions" && opts.method === "GET") {
      return { sessions: [{ ...baseSession, running: false, last: null, state: null }], more: false };
    }
    if (path === "/chat/sessions/s1" && opts.method === "GET") {
      return { session: baseSession, messages: [{ id: "u1", role: "user", body: "add change", createdAt: at }], more: false, running: false, turn: null };
    }
    if (path === "/chat/sessions/s1/questions" && opts.method === "GET") return { questions: [] };
    if (path === "/chat/sessions/s1/copy" && opts.method === "GET") return copyState;
    if (path === "/chat/sessions/s1/publish" && opts.method === "GET") return publishInfo;
    if (path === "/chat/sessions/s1/pr" && opts.method === "GET") return prStateData;
    if (path === "/chat/sessions/s1/pr" && opts.method === "POST") {
      prStateData = {
        number: 42,
        url: "https://github.com/org/repo/pull/42",
        state: "open",
        checks: { passed: 3, failed: 1, total: 4 },
        openComments: 2,
        newerCommits: false,
        remoteUrl: "https://github.com/org/repo.git",
      };
      return prStateData;
    }
    if (path === "/chat/sessions/s1/pr/push" && opts.method === "POST") {
      prStateData = { ...prStateData, newerCommits: false };
      return prStateData;
    }
    if (path === "/chat/sessions/s1/pr/comments" && opts.method === "POST") return commentsResponse;
    if (path === "/chat/sessions/s1/copy/squash" && opts.method === "POST") return copyState;
    if (path === "/chat/sessions/s1/copy/keep-branch" && opts.method === "POST") return { branch: opts.body.name };
    return {};
  });
});

const renderChat = () =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ChatScreen />
    </QueryClientProvider>,
  );

const calls = (path: string, method: string) => apiFetch.mock.calls.filter(([p, o]) => p === path && o.method === method);

test("More menu shows three items and puts unsupported reason in title", async () => {
  publishInfo = { ok: false, reason: "gh is not signed in", squashMessage: "Publish chat", pr: null };
  renderChat();

  const moreBtn = await screen.findByRole("button", { name: "More" });
  await waitFor(() => expect(moreBtn).toHaveAttribute("title", "gh is not signed in"));

  fireEvent.click(moreBtn);
  const menu = screen.getByRole("menu", { name: "More actions" });
  expect(within(menu).getByRole("menuitem", { name: "Take over as one commit" })).toBeInTheDocument();
  expect(within(menu).getByRole("menuitem", { name: "Keep as a branch" })).toBeInTheDocument();
  const prItem = within(menu).getByRole("menuitem", { name: "Open a pull request" });
  expect(prItem).toBeDisabled();
  expect(prItem).toHaveAttribute("title", "gh is not signed in");
});

test("Open a pull request form shows sentence and only posts on submit", async () => {
  renderChat();

  const moreBtn = await screen.findByRole("button", { name: "More" });
  await waitFor(() => expect(calls("/chat/sessions/s1/publish", "GET")).toHaveLength(1));
  fireEvent.click(moreBtn);
  fireEvent.click(screen.getByRole("menuitem", { name: "Open a pull request" }));

  const form = screen.getByRole("form", { name: "Open a pull request" });
  expect(within(form).getByLabelText("Title")).toHaveValue("Publish chat");
  expect(within(form).getByLabelText("Base branch")).toHaveValue("main");
  expect(
    within(form).getByText("Pushes branch vibeops/chat-s1 to https://github.com/org/repo.git and opens a pull request."),
  ).toBeInTheDocument();
  expect(calls("/chat/sessions/s1/pr", "POST")).toHaveLength(0);

  fireEvent.click(within(form).getByRole("button", { name: "Open pull request" }));
  await waitFor(() =>
    expect(calls("/chat/sessions/s1/pr", "POST")[0]?.[1].body).toEqual({
      title: "Publish chat",
      body: "- add change\n\nFiles:\n- src/a.ts",
      base: "main",
    }),
  );
});

test("PR state line shows link, counts, Push again, and brings comments into the message box", async () => {
  prStateData = {
    number: 42,
    url: "https://github.com/org/repo/pull/42",
    state: "open",
    checks: { passed: 3, failed: 1, total: 4 },
    openComments: 2,
    newerCommits: true,
    remoteUrl: "https://github.com/org/repo.git",
  };
  renderChat();

  const link = await screen.findByRole("link", { name: "#42" });
  expect(link).toHaveAttribute("href", "https://github.com/org/repo/pull/42");
  expect(screen.getByText("open")).toBeInTheDocument();
  expect(screen.getByText("3 of 4 passed, 1 failed")).toBeInTheDocument();
  expect(screen.getByText("2 open review comments")).toBeInTheDocument();

  const pushBtn = screen.getByRole("button", { name: "Push again" });
  fireEvent.click(pushBtn);
  await waitFor(() => expect(calls("/chat/sessions/s1/pr/push", "POST")).toHaveLength(1));

  fireEvent.click(screen.getByRole("button", { name: "Bring the comments into the chat" }));
  await waitFor(() => expect(calls("/chat/sessions/s1/pr/comments", "POST")).toHaveLength(1));
  const box = screen.getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement;
  await waitFor(() => expect(box.value).toContain("fix typo"));
  expect(box.value).toContain('<UNTRUSTED label="pull request https://github.com/org/repo.git">');
});

test("PR state line omits comment count when absent and shows error when state is null", async () => {
  prStateData = {
    number: 42,
    url: "https://github.com/org/repo/pull/42",
    state: "open",
    checks: { passed: 3, failed: 0, total: 3 },
    newerCommits: false,
    remoteUrl: "https://github.com/org/repo.git",
  };
  const { unmount } = renderChat();

  await screen.findByRole("link", { name: "#42" });
  expect(screen.getByText("3 of 3 passed")).toBeInTheDocument();
  expect(screen.queryByText(/open review comment/)).not.toBeInTheDocument();
  unmount();

  prStateData = {
    number: 42,
    url: "https://github.com/org/repo/pull/42",
    state: null,
    checks: { passed: 0, failed: 0, total: 0 },
    newerCommits: false,
    remoteUrl: "https://github.com/org/repo.git",
    error: "gh pr view failed: HTTP 502",
  };
  renderChat();

  await screen.findByRole("link", { name: "#42" });
  expect(screen.getByRole("alert")).toHaveTextContent("gh pr view failed: HTTP 502");
  expect(screen.queryByRole("button", { name: "Bring the comments into the chat" })).not.toBeInTheDocument();
});

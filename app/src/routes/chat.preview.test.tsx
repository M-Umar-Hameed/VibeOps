import { expect, test, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const apiFetch = vi.fn();
const openOutsideMock = vi.fn();
const getSettingsMock = vi.fn();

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
vi.mock("../settings.js", () => ({
  DEFAULT_BASE_URL: "http://localhost:41787",
  getSettings: () => getSettingsMock(),
}));
vi.mock("../components/Markdown.js", async (orig) => {
  const actual = await orig<typeof import("../components/Markdown.js")>();
  return {
    ...actual,
    openOutside: (url: string) => openOutsideMock(url),
  };
});

import { ChatScreen } from "./chat.js";
import { resetChatStore } from "../components/chat/useTurn.js";
import { resetFilePanelState } from "../components/chat/FilePanel.js";
import type { ChatProgram } from "../api/chat.js";

const roster = [{ agent: "agent-a", toolCapable: true, models: [{ name: "model-a" }] }];
const at = "2026-01-01T00:00:01Z";
const baseSession = {
  id: "s1",
  title: "Preview chat",
  model: "agent-a::model-a",
  projectId: "p1",
  freedom: "ask",
  foreignRead: null,
  createdAt: at,
  updatedAt: at,
};

let programs: ChatProgram[];

beforeEach(() => {
  resetChatStore();
  resetFilePanelState();
  localStorage.clear();
  sessionStorage.clear();
  window.history.replaceState({}, "", "/chat?s=s1");
  programs = [];
  openOutsideMock.mockReset();
  getSettingsMock.mockReset();
  getSettingsMock.mockResolvedValue({ baseUrl: "http://localhost:41787", apiKey: ["k", "ey"].join("") });
  apiFetch.mockReset();
  apiFetch.mockImplementation(async (path: string, opts: any) => {
    if (path === "/chat/models") return roster;
    if (path.replace("?projectId=p1", "") === "/chat/sessions" && opts.method === "GET") {
      return { sessions: [{ ...baseSession, running: false, last: null, state: null }], more: false };
    }
    if (path === "/chat/sessions/s1" && opts.method === "GET") {
      return { session: baseSession, messages: [{ id: "u1", role: "user", body: "start app", createdAt: at }], more: false, running: false, turn: null };
    }
    if (path === "/chat/sessions/s1/questions" && opts.method === "GET") return { questions: [] };
    if (path === "/chat/sessions/s1/copy" && opts.method === "GET") return { exists: true, branch: "vibeops/chat-s1", base: "main", files: [], additions: 0, deletions: 0, commits: 0 };
    if (path === "/chat/sessions/s1/files" && opts.method === "GET") return { root: "copy", branch: "vibeops/chat-s1", files: ["README.md"], more: false, changed: [] };
    if (path === "/chat/sessions/s1/programs" && opts.method === "GET") return { programs };
    if (/^\/chat\/sessions\/s1\/programs\/[^/]+\/stop$/.test(path) && opts.method === "POST") return { ok: true };
    return {};
  });
});

const renderChat = (qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })) => ({
  qc,
  ...render(<QueryClientProvider client={qc}><ChatScreen /></QueryClientProvider>),
});

test("no Preview tab without a running program that has an address", async () => {
  programs = [
    { name: "watch", command: "npm run watch", state: "running", startedAt: Date.now() - 1000 },
    { name: "old", command: "npm run dev", state: "exited", startedAt: Date.now() - 5000, exitCode: 0, address: "http://localhost:5173" },
  ];
  renderChat();
  fireEvent.click(await screen.findByRole("button", { name: "Files" }));
  const panel = screen.getByRole("complementary", { name: "File panel" });
  expect(within(panel).queryByRole("button", { name: "Preview" })).toBeNull();
});

test("Open on a running program with a local address shows the Preview view with a sandboxed frame", async () => {
  programs = [
    { name: "dev", command: "npm run dev", state: "running", startedAt: 1000, address: "http://localhost:5173" },
  ];
  renderChat();

  const openBtn = await screen.findByRole("button", { name: "Open" });
  await waitFor(() => expect(getSettingsMock).toHaveBeenCalled());
  fireEvent.click(openBtn);

  const panel = await screen.findByRole("complementary", { name: "File panel" });
  expect(within(panel).getByRole("button", { name: "Preview" })).toHaveAttribute("aria-pressed", "true");
  expect(within(panel).getByText("localhost:5173")).toBeInTheDocument();
  expect(within(panel).getByRole("button", { name: "Reload" })).toBeInTheDocument();

  const frame = within(panel).getByTitle("Preview of localhost:5173") as HTMLIFrameElement;
  expect(frame.getAttribute("src")).toBe("http://localhost:5173");
  expect(frame.getAttribute("referrerpolicy")).toBe("no-referrer");
  expect(frame.getAttribute("sandbox")).toBe("allow-scripts allow-same-origin allow-forms allow-modals allow-popups allow-downloads");
  expect(frame.getAttribute("src")).not.toContain("key");

  fireEvent.click(within(panel).getByRole("button", { name: "Open in browser" }));
  expect(openOutsideMock).toHaveBeenCalledWith("http://localhost:5173");
});

test("foreign address and server's own address open in browser and show no Preview tab", async () => {
  programs = [
    { name: "foreign", command: "open remote", state: "running", startedAt: 1000, address: "https://example.com:8080" },
    { name: "self", command: "own api", state: "running", startedAt: 1000, address: "http://127.0.0.1:41787" },
  ];
  renderChat();

  const openBtns = await screen.findAllByRole("button", { name: "Open" });
  expect(openBtns).toHaveLength(2);
  await waitFor(() => expect(getSettingsMock).toHaveBeenCalled());

  fireEvent.click(openBtns[0]);
  expect(openOutsideMock).toHaveBeenCalledWith("https://example.com:8080");
  fireEvent.click(openBtns[1]);
  expect(openOutsideMock).toHaveBeenCalledWith("http://127.0.0.1:41787");
  expect(screen.queryByRole("complementary", { name: "File panel" })).toBeNull();

  fireEvent.click(await screen.findByRole("button", { name: "Files" }));
  const panel = screen.getByRole("complementary", { name: "File panel" });
  expect(within(panel).queryByRole("button", { name: "Preview" })).toBeNull();
});

test("two local programs show a select that switches the frame src", async () => {
  programs = [
    { name: "web", command: "vite", state: "running", startedAt: 1000, address: "http://localhost:5173" },
    { name: "docs", command: "docs dev", state: "running", startedAt: 1000, address: "http://0.0.0.0:4000" },
  ];
  renderChat();

  const openBtns = await screen.findAllByRole("button", { name: "Open" });
  await waitFor(() => expect(getSettingsMock).toHaveBeenCalled());
  fireEvent.click(openBtns[0]);

  const panel = await screen.findByRole("complementary", { name: "File panel" });
  const select = within(panel).getByRole("combobox", { name: "Program" }) as HTMLSelectElement;
  expect(select.value).toBe("web");
  expect((within(panel).getByTitle("Preview of localhost:5173") as HTMLIFrameElement).getAttribute("src")).toBe("http://localhost:5173");

  fireEvent.change(select, { target: { value: "docs" } });
  const docsFrame = within(panel).getByTitle("Preview of localhost:4000") as HTMLIFrameElement;
  expect(docsFrame.getAttribute("src")).toBe("http://localhost:4000");
});

test("Reload and a changed startedAt remount the frame, and ending shows ended message", async () => {
  programs = [
    { name: "dev", command: "npm run dev", state: "running", startedAt: 1000, address: "http://localhost:5173" },
  ];
  const { qc } = renderChat();

  const openBtn = await screen.findByRole("button", { name: "Open" });
  await waitFor(() => expect(getSettingsMock).toHaveBeenCalled());
  fireEvent.click(openBtn);

  const panel = await screen.findByRole("complementary", { name: "File panel" });
  const firstFrame = within(panel).getByTitle("Preview of localhost:5173");

  fireEvent.click(within(panel).getByRole("button", { name: "Reload" }));
  const reloadedFrame = within(panel).getByTitle("Preview of localhost:5173");
  expect(reloadedFrame).not.toBe(firstFrame);

  programs = [
    { name: "dev", command: "npm run dev", state: "running", startedAt: 2000, address: "http://localhost:5173" },
  ];
  await qc.invalidateQueries({ queryKey: ["chat", "copy", "programs", "s1"] });
  await waitFor(() => {
    expect(within(panel).getByTitle("Preview of localhost:5173")).not.toBe(reloadedFrame);
  });

  programs = [
    { name: "dev", command: "npm run dev", state: "exited", startedAt: 2000, exitCode: 0, address: "http://localhost:5173" },
  ];
  await qc.invalidateQueries({ queryKey: ["chat", "copy", "programs", "s1"] });
  expect(await within(panel).findByText("The program has ended.")).toBeInTheDocument();
  expect(within(panel).queryByTitle("Preview of localhost:5173")).toBeNull();
});

test("panel resize disables pointer events on the frame during drag and Esc closes panel", async () => {
  programs = [
    { name: "dev", command: "npm run dev", state: "running", startedAt: 1000, address: "http://localhost:5173" },
  ];
  renderChat();

  const openBtn = await screen.findByRole("button", { name: "Open" });
  await waitFor(() => expect(getSettingsMock).toHaveBeenCalled());
  fireEvent.click(openBtn);

  const panel = await screen.findByRole("complementary", { name: "File panel" });
  const frame = within(panel).getByTitle("Preview of localhost:5173") as HTMLIFrameElement;
  const handle = within(panel).getByRole("separator", { name: "Resize panel" });

  fireEvent.pointerDown(handle, { clientX: 800, pointerId: 1 });
  expect(frame.style.pointerEvents).toBe("none");

  fireEvent.pointerUp(handle, { clientX: 760, pointerId: 1 });
  expect(frame.style.pointerEvents).toBe("");

  const reload = within(panel).getByRole("button", { name: "Reload" });
  reload.focus();
  fireEvent.keyDown(reload, { key: "Escape" });
  expect(screen.queryByRole("complementary", { name: "File panel" })).toBeNull();
});

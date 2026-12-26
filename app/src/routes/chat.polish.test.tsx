import { expect, test, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, within, act, cleanup } from "@testing-library/react";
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

let activeProjectId: string | null = "p1";
vi.mock("../context/project.js", () => ({
  useProject: () => ({
    activeProjectId,
    projects: [
      { id: "p1", name: "Shop" },
      { id: "p2", name: "Docs" },
    ],
    setActiveProject: () => {},
    refreshProjects: async () => {},
  }),
}));

import { ChatScreen } from "./chat.js";
import { ChatQueue } from "../components/chat/ChatQueue.js";
import { resetChatStore } from "../components/chat/useTurn.js";
import { ShortcutsPopup } from "../components/layout/ShortcutsPopup.js";
import { CopyButton } from "../components/chat/Message.js";
import { Markdown } from "../components/Markdown.js";

const roster = [{ agent: "agent-a", toolCapable: true, models: [{ name: "model-a" }] }];
const sess = { id: "s1", title: "Mine", model: "agent-a::model-a", projectId: "p1", createdAt: "2026-01-01T00:00:00Z" };
const at = "2026-01-01T00:00:01Z";
const user = { id: "u1", role: "user", body: "question", createdAt: at };
const reply = (meta: object | null, body = "answer") => ({ id: "a1", role: "assistant", body, createdAt: at, meta });

let detail: any;
let output: () => Promise<any>;
let post: (body: any) => Promise<any>;

beforeEach(() => {
  activeProjectId = "p1";
  resetChatStore();
  localStorage.clear();
  sessionStorage.clear();
  window.history.replaceState({}, "", "/chat");
  detail = { session: sess, messages: [], more: false, running: false, turn: null };
  output = async () => ({ turn: null, status: "idle", next: 0, events: [] });
  post = async () => ({ turn: "t1" });
  apiFetch.mockReset();
  apiFetch.mockImplementation(async (path: string, o: any) => {
    if (path.replace("?projectId=p1", "") === "/chat/sessions" && o.method === "GET") {
      return { sessions: [{ ...sess, updatedAt: at, running: false, last: null }], more: false };
    }
    if (path === "/chat/models") return roster;
    if (path === "/chat/sessions/s1") return detail;
    if (path.includes("/output")) return output();
    if (path.endsWith("/messages")) return post(o.body);
    return {};
  });
});

afterEach(() => {
  vi.useRealTimers();
});

const show = () => render(
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <ChatQueue />
    <ShortcutsPopup />
    <ChatScreen />
  </QueryClientProvider>,
);
const openS1 = () => { window.history.replaceState({}, "", "/chat?s=s1"); return show(); };
const calls = (path: string, method = "POST") => apiFetch.mock.calls.filter(([p, o]) => p === path && o.method === method);
const box = () => screen.getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement;
const type = (value: string, caret = value.length) => fireEvent.change(box(), { target: { value, selectionStart: caret } });
const enter = () => fireEvent.keyDown(box(), { key: "Enter" });
const deferred = () => { let resolve!: (v: any) => void; const promise = new Promise<any>((r) => { resolve = r; }); return { promise, resolve }; };

test("Esc leaves an edit and stops a running answer only at the second press", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  detail = { ...detail, messages: [user, reply({ status: "ok" })] };
  openS1();

  // Esc leaves edit mode.
  fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
  expect(screen.getByText(/Send again from here/)).toBeInTheDocument();
  fireEvent.keyDown(box(), { key: "Escape" });
  expect(screen.queryByText(/Send again from here/)).toBeNull();
  cleanup();

  // Esc stops a running answer only when empty and pressed twice within 2 s.
  resetChatStore();
  detail = { ...detail, messages: [user], running: true, turn: "t1" };
  output = () => deferred().promise;
  openS1();
  await screen.findByRole("button", { name: "Stop" });

  type("keep typing");
  fireEvent.keyDown(box(), { key: "Escape" });
  expect(screen.queryByText("Press Esc again to stop")).toBeNull();
  expect(calls("/chat/sessions/s1/stop")).toHaveLength(0);

  type("");
  fireEvent.keyDown(box(), { key: "Escape" });
  expect(screen.getByText("Press Esc again to stop")).toBeInTheDocument();
  expect(calls("/chat/sessions/s1/stop")).toHaveLength(0);

  await act(async () => { vi.advanceTimersByTime(2000); });
  expect(screen.queryByText("Press Esc again to stop")).toBeNull();

  fireEvent.keyDown(box(), { key: "Escape" });
  expect(screen.getByText("Press Esc again to stop")).toBeInTheDocument();
  expect(calls("/chat/sessions/s1/stop")).toHaveLength(0);

  fireEvent.keyDown(box(), { key: "Escape" });
  await waitFor(() => expect(calls("/chat/sessions/s1/stop")).toHaveLength(1));

  // New chat and chat search shortcuts, and shortcut list contents.
  fireEvent.keyDown(window, { key: "F", ctrlKey: true, shiftKey: true });
  await act(async () => { vi.advanceTimersByTime(50); });
  expect(document.activeElement).toBe(screen.getByRole("searchbox", { name: "Search chats" }));

  fireEvent.keyDown(window, { key: "O", ctrlKey: true, shiftKey: true });
  await waitFor(() => expect(window.location.search).toBe(""));

  fireEvent.keyDown(window, { key: "F4" });
  expect(screen.getByText("Ctrl + Shift + O")).toBeInTheDocument();
  expect(screen.getByText("Ctrl + Shift + F")).toBeInTheDocument();
  expect(screen.getByText("Ctrl + P")).toBeInTheDocument();
  expect(screen.getByText("ArrowUp")).toBeInTheDocument();
  expect(screen.getByText("Esc")).toBeInTheDocument();
});

test("Copy returns to Copy after two seconds and reports Copy failed when clipboard refuses", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });

  render(
    <div>
      <CopyButton text="hello" />
      <Markdown text={"```ts\nconst x = 1;\n```"} />
    </div>,
  );

  const buttons = screen.getAllByRole("button", { name: "Copy" });
  expect(buttons).toHaveLength(2);

  await act(async () => { fireEvent.click(buttons[0]); });
  expect(buttons[0]).toHaveTextContent("Copied");
  await act(async () => { vi.advanceTimersByTime(2000); });
  expect(buttons[0]).toHaveTextContent("Copy");

  await act(async () => { fireEvent.click(buttons[1]); });
  expect(buttons[1]).toHaveTextContent("Copied");
  await act(async () => { vi.advanceTimersByTime(2000); });
  expect(buttons[1]).toHaveTextContent("Copy");

  writeText.mockRejectedValue(new Error("denied"));
  await act(async () => { fireEvent.click(buttons[0]); });
  expect(buttons[0]).toHaveTextContent("Copy failed");
  await act(async () => { vi.advanceTimersByTime(2000); });
  expect(buttons[0]).toHaveTextContent("Copy");

  await act(async () => { fireEvent.click(buttons[1]); });
  expect(buttons[1]).toHaveTextContent("Copy failed");
  await act(async () => { vi.advanceTimersByTime(2000); });
  expect(buttons[1]).toHaveTextContent("Copy");
});

test("open steps and step detail stay open when the running answer ends", async () => {
  const step = { id: 1, name: "knowledge_search", input: { query: "deploy" }, state: "running", summary: "" };
  const finishedStep = { id: 1, name: "knowledge_search", input: { query: "deploy" }, state: "ok", summary: "1 hit", result: "found-deploy-note" };
  const end = deferred();
  let n = 0;
  detail = { ...detail, messages: [user], running: true, turn: "t1" };
  output = () => (n++ === 0
    ? Promise.resolve({ turn: "t1", status: "running", next: 1, events: [{ t: "step", step }] })
    : end.promise);

  openS1();
  const traceBtn = await screen.findByRole("button", { name: "Searching knowledge: deploy, 1 step" });
  fireEvent.click(traceBtn);
  const stepBtn = await within(await screen.findByTestId("tool-trace-entry")).findByRole("button");
  fireEvent.click(stepBtn);
  expect(stepBtn).toHaveAttribute("aria-expanded", "true");

  detail = { ...detail, messages: [user, reply({ status: "ok", steps: [finishedStep] })], running: false, turn: null };
  await act(async () => { end.resolve({ turn: "t1", status: "idle", next: 1, events: [] }); });

  const doneTrace = await screen.findByRole("button", { name: "1 step" });
  expect(doneTrace).toHaveAttribute("aria-expanded", "true");
  expect(screen.getByText("found-deploy-note")).toBeInTheDocument();
});

test("empty chat list names the active project and Search in all projects widens it", async () => {
  const other = { id: "s2", title: "Docs chat", model: "agent-a::model-a", projectId: "p2", createdAt: at, updatedAt: at, running: false, last: null };
  apiFetch.mockImplementation(async (path: string, o: any) => {
    if (path === "/chat/models") return roster;
    if (path.startsWith("/chat/sessions") && o.method === "GET") {
      if (path.includes("projectId=p1")) return { sessions: [], more: false };
      return { sessions: [other], more: false };
    }
    return {};
  });

  show();
  expect(await screen.findByText("No chats yet in Shop")).toBeInTheDocument();
  const widen = screen.getByRole("button", { name: "Search in all projects" });

  fireEvent.change(screen.getByRole("searchbox", { name: "Search chats" }), { target: { value: "missing" } });
  expect(await screen.findByText("No chat found in Shop")).toBeInTheDocument();

  fireEvent.click(widen);
  expect(await screen.findByText("Docs chat")).toBeInTheDocument();
  expect(apiFetch.mock.calls.some(([p, o]) => o.method === "GET" && p === "/chat/sessions?q=missing")).toBe(true);
});

test("Try again on a good answer that changed files asks first and sends at once when nothing would be taken back", async () => {
  let rewind: { files: number; restorable: boolean } = { files: 2, restorable: true };
  detail = {
    ...detail,
    messages: [user, reply({ status: "ok", changed: { files: 2, additions: 4, deletions: 1 } })],
  };
  apiFetch.mockImplementation(async (path: string, o: any) => {
    if (path.replace("?projectId=p1", "") === "/chat/sessions" && o.method === "GET") {
      return { sessions: [{ ...sess, updatedAt: at, running: false, last: null }], more: false };
    }
    if (path === "/chat/models") return roster;
    if (path === "/chat/sessions/s1") return detail;
    if (path === "/chat/sessions/s1/copy") return { exists: true, branch: "b", base: "main", files: [], additions: 0, deletions: 0, commits: 1 };
    if (path === "/chat/sessions/s1/copy/rewind?from=u1") return rewind;
    if (path.includes("/output")) return output();
    if (path.endsWith("/messages")) return post(o.body);
    return {};
  });

  openS1();
  fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
  expect(await screen.findByText("Send again from here, and changes to 2 files are taken back.")).toBeInTheDocument();
  expect(calls("/chat/sessions/s1/messages")).toHaveLength(0);

  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(screen.queryByText(/Send again from here/)).toBeNull();
  expect(calls("/chat/sessions/s1/messages")).toHaveLength(0);

  // Confirm sends once.
  const warnBtn = screen.getByRole("button", { name: "Try again" });
  fireEvent.click(warnBtn);
  const confirmRow = (await screen.findByText("Send again from here, and changes to 2 files are taken back.")).parentElement!;
  fireEvent.click(within(confirmRow).getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(calls("/chat/sessions/s1/messages")).toHaveLength(1));
  expect(calls("/chat/sessions/s1/messages")[0][1].body).toEqual({ body: "question", model: "agent-a::model-a", replaceFrom: "u1" });
  cleanup();

  // When nothing would be taken back, sends immediately.
  resetChatStore();
  rewind = { files: 0, restorable: false };
  openS1();
  fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
  await waitFor(() => expect(calls("/chat/sessions/s1/messages")).toHaveLength(2));
  expect(screen.queryByText(/Send again from here/)).toBeNull();
});

test("interrupted answer shows Continue", async () => {
  detail = { ...detail, messages: [user, reply({ status: "interrupted" }, "partial")] };
  openS1();
  expect(await screen.findByText("Interrupted.")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Continue" }));
  await waitFor(() => expect(calls("/chat/sessions/s1/messages")).toHaveLength(1));
  expect(calls("/chat/sessions/s1/messages")[0][1].body.body).toBe("Continue where you stopped.");
});

test("slash menu takes Enter only at message start or after arrow navigation and matches only name prefixes", async () => {
  const skills = [
    { name: "deploy-check", description: "Checks release readiness." },
    { name: "review-pr", description: "Checks deploy notes." },
  ];
  apiFetch.mockImplementation(async (path: string, o: any) => {
    if (path.replace("?projectId=p1", "") === "/chat/sessions" && o.method === "GET") {
      return { sessions: [{ ...sess, updatedAt: at, running: false, last: null }], more: false };
    }
    if (path === "/chat/models") return roster;
    if (path === "/chat/sessions/s1") return detail;
    if (path === "/chat/skills?session=s1") return skills;
    if (path.includes("/output")) return output();
    if (path.endsWith("/messages")) return post(o.body);
    return {};
  });

  openS1();
  await screen.findByRole("heading", { name: "Mine" });
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/chat/skills?session=s1", { method: "GET" }));

  // Description word does not open the menu.
  type("/release");
  expect(screen.queryByRole("listbox", { name: "Skills" })).toBeNull();

  // Prefix matches only skill names starting with the query.
  type("/de");
  expect(await screen.findByRole("listbox", { name: "Skills" })).toBeInTheDocument();
  expect(screen.getByText("/deploy-check")).toBeInTheDocument();
  expect(screen.queryByText("/review-pr")).toBeNull();

  // At message start, Enter picks the skill.
  enter();
  expect(box()).toHaveValue("/deploy-check ");

  // Mid-message without arrow keys, Enter sends instead of picking.
  type("run /de");
  expect(await screen.findByRole("listbox", { name: "Skills" })).toBeInTheDocument();
  enter();
  await waitFor(() => expect(calls("/chat/sessions/s1/messages")).toHaveLength(1));
  expect(calls("/chat/sessions/s1/messages")[0][1].body.body).toBe("run /de");

  // Mid-message after ArrowDown, Enter picks the skill.
  type("ask /de");
  expect(await screen.findByRole("listbox", { name: "Skills" })).toBeInTheDocument();
  fireEvent.keyDown(box(), { key: "ArrowDown" });
  enter();
  expect(box()).toHaveValue("ask /deploy-check ");
  expect(calls("/chat/sessions/s1/messages")).toHaveLength(1);
});

test("deleting a running chat offers Stop and delete, waits until stopped, then deletes", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  let stopCalled = false;
  let pollsAfterStop = 0;
  const order: string[] = [];
  detail = { ...detail, running: true, turn: "t1" };
  output = () => deferred().promise;
  apiFetch.mockImplementation(async (path: string, o: any) => {
    if (path.replace("?projectId=p1", "") === "/chat/sessions" && o.method === "GET") {
      return { sessions: [{ ...sess, updatedAt: at, running: !stopCalled || pollsAfterStop < 2, last: null }], more: false };
    }
    if (path === "/chat/models") return roster;
    if (path === "/chat/sessions/s1" && o.method === "GET") {
      if (stopCalled) pollsAfterStop++;
      return { ...detail, running: !stopCalled || pollsAfterStop < 2 };
    }
    if (path === "/chat/sessions/s1/copy" && o.method === "GET") return { exists: false };
    if (path === "/chat/sessions/s1/stop" && o.method === "POST") {
      stopCalled = true;
      order.push("stop");
      return { stopped: true };
    }
    if (path === "/chat/sessions/s1" && o.method === "DELETE") {
      order.push("delete");
      return { ok: true };
    }
    if (path.includes("/output")) return output();
    return {};
  });

  openS1();
  fireEvent.click(await screen.findByRole("button", { name: "Chat actions" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
  const dialog = await screen.findByRole("dialog");
  const btn = within(dialog).getByRole("button", { name: "Stop and delete" });
  fireEvent.click(btn);

  await waitFor(() => expect(order[0]).toBe("stop"));
  await act(async () => { vi.advanceTimersByTime(600); });
  await waitFor(() => expect(order).toEqual(["stop", "delete"]));
});

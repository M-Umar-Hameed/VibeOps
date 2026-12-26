import { expect, test, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, act } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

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
  useProject: () => ({ activeProjectId: "p1", projects: [{ id: "p1", name: "Shop", repoPath: "G:\\Github\\shop" }], setActiveProject: () => {}, refreshProjects: async () => {} }),
}));

import { ChatScreen } from "./chat.js";
import { ChatQueue } from "../components/chat/ChatQueue.js";
import { stepWords } from "../components/chat/Steps.js";
import { flushDrafts, resetChatStore } from "../components/chat/useTurn.js";
import { modelOptions, resolveModel } from "../api/chat.js";

const roster = [{ agent: "claude", toolCapable: true, models: [{ name: "sonnet" }, { name: "opus" }] }];
const sess = { id: "s1", title: "Mine", model: "claude::sonnet", projectId: "p1", createdAt: "2026-01-01T00:00:00Z" };
const at = "2026-01-01T00:00:01Z";
const user = { id: "u1", role: "user", body: "question", createdAt: at };
const reply = (meta: object | null, body = "answer") => ({ id: "a1", role: "assistant", body, createdAt: at, meta });

let detail: any;
let output: (path?: string) => Promise<any>;
let post: (body: any) => Promise<any>;

afterEach(() => { vi.useRealTimers(); });

beforeEach(() => {
  resetChatStore();
  localStorage.clear();
  sessionStorage.clear();
  window.history.replaceState({}, "", "/chat");
  detail = { session: sess, messages: [], more: false, running: false, turn: null };
  output = async () => ({ turn: null, status: "idle", next: 0, events: [] });
  post = async () => ({ turn: "t1" });
  apiFetch.mockReset();
  apiFetch.mockImplementation(async (path: string, o: any) => {
    if (path.replace("?projectId=p1", "") === "/chat/sessions" && o.method === "GET") return { sessions: [{ ...sess, updatedAt: at, running: false, last: null }], more: false };
    if (path.replace("?projectId=p1", "") === "/chat/sessions" && o.method === "POST") return { ...sess, id: "s2" };
    if (path === "/chat/models") return roster;
    if (path === "/chat/sessions/s1" || path === "/chat/sessions/s2") return detail;
    if (path.includes("/output")) return output(path);
    if (path.endsWith("/messages")) return post(o.body);
    if (path.includes("/proposals/")) return { kind: "rule", text: "Use pnpm", state: o.body.accept ? "accepted" : "declined" };
    return {};
  });
});

const deferred = () => { let resolve!: (v: any) => void; const promise = new Promise<any>((r) => { resolve = r; }); return { promise, resolve }; };
const show = () => render(
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><ChatQueue /><ChatScreen /></QueryClientProvider>,
);
const openS1 = () => { window.history.replaceState({}, "", "/chat?s=s1"); return show(); };
const calls = (path: string, method = "POST") => apiFetch.mock.calls.filter(([p, o]) => p === path && o.method === method);
const box = () => screen.getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement;
const type = (value: string) => fireEvent.change(box(), { target: { value } });
const enter = () => fireEvent.keyDown(box(), { key: "Enter" });

test("the card shows every stored field of a rule or decision", async () => {
  detail = { ...detail, messages: [user, reply({ status: "ok", proposals: [{ kind: "decision", text: "Prices stay in cents", rationale: "because rounding", domain: "payments", state: "open" }] })] };
  openS1();
  expect(await screen.findByText("Prices stay in cents")).toBeInTheDocument();
  expect(screen.getByText("Why: because rounding")).toBeInTheDocument();
  expect(screen.getByText("Area: payments")).toBeInTheDocument();
});

test("a rule of a chat without a project says it is for all projects", async () => {
  detail = { ...detail, session: { ...sess, projectId: null }, messages: [user, reply({ status: "ok", proposals: [{ kind: "rule", text: "Use pnpm", state: "open" }] })] };
  openS1();
  expect(await screen.findByText("Save this rule for all projects?")).toBeInTheDocument();
});

test("the card names another target and what would be replaced", async () => {
  detail = { ...detail, messages: [user, reply({ status: "ok", proposals: [
    { kind: "rule", text: "Use pnpm", state: "open", scope: "global", project: "all projects", supersedesId: "abcdef12-0000" },
    { kind: "ticket", title: "T", text: "body", state: "open", project: "Other" },
  ] })] };
  openS1();
  expect(await screen.findByText("Save this rule for all projects?")).toBeInTheDocument();
  expect(screen.getByText("Replaces the older entry abcdef12")).toBeInTheDocument();
  expect(screen.getByText("Create this ticket for Other?")).toBeInTheDocument();
});

test("cost is stored in millionths of a dollar", async () => {
  detail = { ...detail, messages: [user, reply({ status: "ok", cost: 24600 })] };
  openS1();
  fireEvent.click(await screen.findByRole("button", { name: "Details" }));
  expect(screen.getByText("$0.02")).toBeInTheDocument();
});

test("the list asks for the chats of the selected project", async () => {
  show();
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/chat/sessions?projectId=p1", { method: "GET" }));
});

test("a waiting message is sent while another chat is open, and is kept for a reload", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  detail = { ...detail, messages: [user], running: true, turn: "t1" };
  output = (p?: string) => (p?.includes("wait=")
    ? new Promise(() => {})
    : Promise.resolve({ turn: detail.turn, status: detail.running ? "running" : "idle", next: 0, events: [] }));
  openS1();
  await screen.findByTestId("chat-pending");
  type("later");
  enter();
  type("half typed");
  flushDrafts();
  expect(JSON.parse(sessionStorage.getItem("vibeops.chatDrafts")!).s1).toMatchObject({ text: "half typed", queue: [{ body: "later" }] });
  act(() => { window.history.replaceState({}, "", "/chat"); window.dispatchEvent(new PopStateEvent("popstate")); });
  detail = { ...detail, messages: [user, reply({ status: "ok" })], running: false, turn: null };
  await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
  await waitFor(() => expect(calls("/chat/sessions/s1/messages")[0]?.[1].body.body).toBe("later"));
});

test("the end of an answer does not take the focus from another field", async () => {
  detail = { ...detail, messages: [user], running: true, turn: "t1" };
  const end = deferred();
  output = () => end.promise;
  openS1();
  await screen.findByTestId("chat-pending");
  const search = screen.getByRole("searchbox", { name: "Search chats" });
  search.focus();
  detail = { ...detail, messages: [user, reply({ status: "ok" })], running: false, turn: null };
  await act(async () => { end.resolve({ turn: "t1", status: "idle", next: 0, events: [] }); });
  await waitFor(() => expect(screen.queryByTestId("chat-pending")).toBeNull());
  expect(document.activeElement).toBe(search);
});

test("editing an old message says how many later messages will be deleted", async () => {
  detail = { ...detail, messages: [user, reply({ status: "ok" }), { ...user, id: "u2", body: "second" }, { ...reply({ status: "ok" }), id: "a2" }] };
  openS1();
  await screen.findByText("second");
  fireEvent.click(screen.getAllByRole("button", { name: "Edit" })[0]);
  expect(screen.getByText("Send again from here, 3 later messages will be deleted")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  fireEvent.click(screen.getAllByRole("button", { name: "Edit" })[1]);
  expect(screen.getByText("Send again from here")).toBeInTheDocument();
});

test("edit keeps what stood in the field, for Cancel and for after the send", async () => {
  detail = { ...detail, messages: [user, reply({ status: "ok" })] };
  openS1();
  await screen.findByText("question");
  type("typed for five minutes");
  fireEvent.click(screen.getByRole("button", { name: "Edit" }));
  expect(box().value).toBe("question");
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(box().value).toBe("typed for five minutes");
  fireEvent.click(screen.getByRole("button", { name: "Edit" }));
  fireEvent.click(screen.getByRole("button", { name: "Edit" }));
  type("better question");
  enter();
  await waitFor(() => expect(calls("/chat/sessions/s1/messages")[0]?.[1].body).toMatchObject({ body: "better question", replaceFrom: "u1" }));
  expect(box().value).toBe("typed for five minutes");
});

test("a message over the server limit stays in the field", async () => {
  openS1();
  await screen.findByRole("textbox", { name: "Message" });
  type("x".repeat(200_001));
  enter();
  expect(screen.getByText(/the limit is 200000/)).toBeInTheDocument();
  expect(box().value).toHaveLength(200_001);
  expect(calls("/chat/sessions/s1/messages")).toHaveLength(0);
});

test("a message that was not sent can be edited or removed", async () => {
  post = async () => { throw new Error("nope"); };
  openS1();
  await screen.findByRole("textbox", { name: "Message" });
  type("one");
  enter();
  fireEvent.click(await screen.findByRole("button", { name: "Edit message" }));
  expect(box().value).toBe("one");
  expect(screen.queryByText(/Not sent/)).toBeNull();
  enter();
  fireEvent.click(await screen.findByRole("button", { name: "Remove message" }));
  expect(screen.queryByText(/Not sent/)).toBeNull();
});

test("loading older messages keeps the place", async () => {
  detail = { ...detail, messages: [user], more: true };
  const base = apiFetch.getMockImplementation()!;
  apiFetch.mockImplementation(async (path: string, o: any) =>
    path === "/chat/sessions/s1?before=u1" ? { ...detail, more: false, messages: [{ ...user, id: "u0", body: "oldest" }] } : base(path, o));
  const height = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) {
    return this.textContent?.includes("oldest") ? 1000 : 400;
  });
  openS1();
  const button = await screen.findByRole("button", { name: "Load older messages" });
  const pane = button.closest(".overflow-y-auto") as HTMLElement;
  pane.scrollTop = 10;
  fireEvent.click(button);
  await screen.findByText("oldest");
  expect(pane.scrollTop).toBe(610);
  height.mockRestore();
});

test.each([
  [{ agent: "agy", toolCapable: false, files: "write", models: [{ name: "f1" }] }, "agy / f1 runs in the agent work folder and can change files there. It does not see the files of a project."],
  [{ agent: "openrouter", toolCapable: true, files: "none", models: [{ name: "tooly" }] }, "No project: openrouter / tooly sees tickets and knowledge, no files of a project."],
  [{ agent: "claude-cli", toolCapable: false, files: "read", models: [{ name: "opus" }] }, "claude-cli / opus has no tools."],
  [{ agent: "h", toolCapable: false, files: "none", models: [{ name: "m" }] }, "h / m has no tools."],
  [{ agent: "codex", toolCapable: true, files: "read", secrets: true, models: [{ name: "c1" }] }, "No project: codex / c1 sees tickets and knowledge, no files of a project."],
])("the New chat page hides the line with a project and shows it without one: %s", async (entry, line) => {
  const base = apiFetch.getMockImplementation()!;
  apiFetch.mockImplementation(async (path: string, o: any) => (path === "/chat/models" ? [entry] : base(path, o)));
  show();
  await screen.findByLabelText("Agent");
  expect(screen.queryByText(line)).toBeNull();
  fireEvent.change(screen.getByLabelText("Project"), { target: { value: "" } });
  expect(await screen.findByText(line)).toBeInTheDocument();
});

test("browser and board steps are in words", () => {
  const words = (name: string, input: object = {}) => stepWords({ id: 1, name, input, state: "ok", summary: "" });
  expect(words("browser_act", { targetOrigin: "https://a.b" })).toBe("Acted on page https://a.b");
  expect(words("mcp__vibeops__browser_act")).toBe("Acted on a page");
  expect(words("browser_read", { ref: "e1" })).toBe("Read part of the page");
  expect(words("browser_snapshot")).toBe("Looked at the page");
  expect(words("board_tickets")).toBe("Listed board tickets");
  expect(words("forge_log", { ticketId: "abc" })).toBe("Read the last run of ticket abc");
});

test("an agent without tools and no project says it has no tools", async () => {
  const base = apiFetch.getMockImplementation()!;
  const entry = { agent: "openrouter", toolCapable: false, files: "none", models: [{ name: "plain" }] };
  apiFetch.mockImplementation(async (path: string, o: any) => (path === "/chat/models" ? [entry] : base(path, o)));
  show();
  await screen.findByLabelText("Agent");
  fireEvent.change(screen.getByLabelText("Project"), { target: { value: "" } });
  expect(await screen.findByText("openrouter / plain has no tools.")).toBeInTheDocument();
});

test("a chat stored with a model its agent no longer offers stays with that agent", () => {
  const options = modelOptions([
    { agent: "claude", toolCapable: true, models: [{ name: "sonnet" }] },
    { agent: "gemini", toolCapable: false, models: [{ name: "" }] },
  ]);
  expect(resolveModel(options, "gemini::gemini-2.5-pro")?.value).toBe("gemini::");
});

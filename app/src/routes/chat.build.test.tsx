import { expect, test, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, act, within } from "@testing-library/react";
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
import { resetChatStore } from "../components/chat/useTurn.js";
import { SELECTED_TICKET_KEY } from "./forge/types.js";

const roster = [{ agent: "claude", toolCapable: true, models: [{ name: "sonnet" }] }];
const sess = { id: "s1", title: "Mine", model: "claude::sonnet", projectId: "p1", createdAt: "2026-01-01T00:00:00Z" };
const at = "2026-01-01T00:00:01Z";
const user = { id: "u1", role: "user", body: "question", createdAt: at };
const reply = (id: string, meta: object | null, body = "answer") => ({ id, role: "assistant", body, createdAt: at, meta });
const TICKET_ID = "1a2b3c4d-0000-0000-0000-000000000001";
const RUN_ID = "run-1111";

let detail: any;
let runHandler: (ticketId: string) => Promise<any>;
let ticketHandler: (ticketId: string) => Promise<any>;
let proposalHandler: (path: string, body: any) => Promise<any>;
let promoteHandler: (path: string) => Promise<any>;
let sendBackHandler: (path: string, body: any) => Promise<any>;

beforeEach(() => {
  resetChatStore();
  localStorage.clear();
  sessionStorage.clear();
  window.history.replaceState({}, "", "/chat?s=s1");
  detail = { session: sess, messages: [], more: false, running: false, turn: null };
  runHandler = async () => [{ id: RUN_ID, status: "running", stage: "work", startedAt: new Date(Date.now() - 65_000).toISOString() }];
  ticketHandler = async () => ({ id: TICKET_ID, status: "review", version: 1 });
  proposalHandler = async (_path, body) => ({
    kind: "ticket",
    title: "Fix login",
    text: "details",
    state: body.accept ? "accepted" : "declined",
    ...(body.accept ? { ref: TICKET_ID } : {}),
    ...(body.build ? { runId: RUN_ID } : {}),
  });
  promoteHandler = async () => ({ ok: true });
  sendBackHandler = async () => ({ runId: "run-2222" });

  apiFetch.mockReset();
  apiFetch.mockImplementation(async (path: string, o: any) => {
    if (path.startsWith("/chat/sessions") && !path.includes("/s1") && o.method === "GET") {
      return { sessions: [{ ...sess, updatedAt: at, running: false, last: null }], more: false };
    }
    if (path === "/chat/models") return roster;
    if (path === "/chat/sessions/s1") return detail;
    if (path.startsWith("/chat/messages/") && path.includes("/proposals/")) return proposalHandler(path, o.body);
    if (path.startsWith("/forge/runs?ticketId=") && o.method === "GET") return runHandler(path.slice("/forge/runs?ticketId=".length));
    if (path.startsWith("/tickets/") && o.method === "GET") return ticketHandler(path.slice("/tickets/".length));
    if (path.endsWith("/promote") && o.method === "POST") return promoteHandler(path);
    if (path.endsWith("/send-back") && o.method === "POST") return sendBackHandler(path, o.body);
    return {};
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const deferred = () => {
  let resolve!: (v: any) => void;
  let reject!: (e: any) => void;
  const promise = new Promise<any>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};

const show = () => render(
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <ChatQueue />
    <ChatScreen />
  </QueryClientProvider>,
);

const calls = (path: string, method = "POST") => apiFetch.mock.calls.filter(([p, o]) => p === path && o.method === method);

test("an open ticket suggestion has Build, Create only and Discard in this order", async () => {
  detail = {
    ...detail,
    messages: [
      user,
      reply("a1", {
        status: "ok",
        proposals: [
          { kind: "ticket", title: "Fix login", text: "details", state: "open" },
          { kind: "rule", text: "Use pnpm", state: "open" },
        ],
      }),
    ],
  };
  show();
  const buildBtn = await screen.findByRole("button", { name: "Build" });
  const createBtn = screen.getByRole("button", { name: "Create only" });
  const discardBtns = screen.getAllByRole("button", { name: "Discard" });
  expect(buildBtn.compareDocumentPosition(createBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(createBtn.compareDocumentPosition(discardBtns[0]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(screen.getByRole("button", { name: "Save" })).toBeInTheDocument();
  expect(discardBtns).toHaveLength(2);
});

test("a ticket suggestion shows its title as the main line and says what Build does", async () => {
  detail = {
    ...detail,
    messages: [user, reply("a1", { status: "ok", proposals: [{ kind: "ticket", title: "Fix login", text: "details", state: "open" }] })],
  };
  show();
  const buildBtn = await screen.findByRole("button", { name: "Build" });
  expect(screen.getByText("Fix login").className).toContain("font-medium");
  expect(screen.getByText("Create this ticket?").className).not.toContain("font-medium");
  expect(buildBtn).toHaveAttribute("title", "Creates the ticket and starts the Forge");
});

test("Build sends accept and build", async () => {
  detail = {
    ...detail,
    messages: [user, reply("a1", { status: "ok", proposals: [{ kind: "ticket", title: "Fix login", text: "details", state: "open" }] })],
  };
  show();
  fireEvent.click(await screen.findByRole("button", { name: "Build" }));
  await waitFor(() => expect(calls("/chat/messages/a1/proposals/0")).toHaveLength(1));
  expect(calls("/chat/messages/a1/proposals/0")[0][1].body).toEqual({ accept: true, build: true });
});

test("Create only and Discard send the expected payloads", async () => {
  detail = {
    ...detail,
    messages: [
      user,
      reply("a1", {
        status: "ok",
        proposals: [
          { kind: "ticket", title: "One", text: "a", state: "open" },
          { kind: "ticket", title: "Two", text: "b", state: "open" },
        ],
      }),
    ],
  };
  show();
  const createBtns = await screen.findAllByRole("button", { name: "Create only" });
  fireEvent.click(createBtns[0]);
  await waitFor(() => expect(calls("/chat/messages/a1/proposals/0")).toHaveLength(1));
  expect(calls("/chat/messages/a1/proposals/0")[0][1].body).toEqual({ accept: true });

  const discardBtns = screen.getAllByRole("button", { name: "Discard" });
  fireEvent.click(discardBtns[0]);
  await waitFor(() => expect(calls("/chat/messages/a1/proposals/1")).toHaveLength(1));
  expect(calls("/chat/messages/a1/proposals/1")[0][1].body).toEqual({ accept: false });
});

test("the stage line shows the ticket link, the stage words and a Forge link", async () => {
  detail = {
    ...detail,
    messages: [
      user,
      reply("a1", { status: "ok", proposals: [{ kind: "ticket", title: "Fix login", text: "details", state: "accepted", ref: TICKET_ID, runId: RUN_ID }] }),
    ],
  };
  show();
  expect(await screen.findByText("Writing and editing code")).toBeInTheDocument();
  expect(screen.getByText(/1m 5s/)).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Ticket 1a2b3c4d" })).toHaveAttribute("href", `/tickets/${TICKET_ID}`);
  const forgeLink = screen.getByRole("link", { name: "Open the run on the Forge screen" });
  expect(forgeLink).toHaveAttribute("href", "/forge");
  fireEvent.click(forgeLink);
  expect(localStorage.getItem(SELECTED_TICKET_KEY)).toBe(TICKET_ID);
  expect(window.location.pathname).toBe("/forge");
});

test("the run is read again every 5 seconds while it is active", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  detail = {
    ...detail,
    messages: [
      user,
      reply("a1", { status: "ok", proposals: [{ kind: "ticket", title: "Fix login", text: "details", state: "accepted", ref: TICKET_ID, runId: RUN_ID }] }),
    ],
  };
  show();
  expect(await screen.findByText("Writing and editing code")).toBeInTheDocument();
  expect(calls(`/forge/runs?ticketId=${TICKET_ID}`, "GET")).toHaveLength(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  await waitFor(() => expect(calls(`/forge/runs?ticketId=${TICKET_ID}`, "GET")).toHaveLength(2));
});

test("no reading again after the run is over", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  let count = 0;
  const startedAt = new Date(Date.now() - 10_000).toISOString();
  runHandler = async () => {
    count++;
    if (count === 1) return [{ id: RUN_ID, status: "running", stage: "review", startedAt }];
    return [{ id: RUN_ID, status: "passed", stage: "review", startedAt, finishedAt: new Date(Date.now() - 1000).toISOString() }];
  };
  detail = {
    ...detail,
    messages: [
      user,
      reply("a1", { status: "ok", proposals: [{ kind: "ticket", title: "Fix login", text: "details", state: "accepted", ref: TICKET_ID, runId: RUN_ID }] }),
    ],
  };
  show();
  expect(await screen.findByText("Reviewing the diff and running checks")).toBeInTheDocument();
  expect(count).toBe(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  await waitFor(() => expect(count).toBe(2));
  expect(await screen.findByText("The build passed its review")).toBeInTheDocument();
  await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
  expect(count).toBe(2);
});

test("no reading again while the page is hidden", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  detail = {
    ...detail,
    messages: [
      user,
      reply("a1", { status: "ok", proposals: [{ kind: "ticket", title: "Fix login", text: "details", state: "accepted", ref: TICKET_ID, runId: RUN_ID }] }),
    ],
  };
  show();
  expect(await screen.findByText("Writing and editing code")).toBeInTheDocument();
  expect(calls(`/forge/runs?ticketId=${TICKET_ID}`, "GET")).toHaveLength(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
  expect(calls(`/forge/runs?ticketId=${TICKET_ID}`, "GET")).toHaveLength(1);
});

test("buildError says the build did not start", async () => {
  detail = {
    ...detail,
    messages: [
      user,
      reply("a1", {
        status: "ok",
        proposals: [{
          kind: "ticket",
          title: "Fix login",
          text: "details",
          state: "accepted",
          ref: TICKET_ID,
          buildError: "Forge relay config is missing or invalid.",
        }],
      }),
    ],
  };
  show();
  expect(await screen.findByText(/The build did not start: Forge relay config is missing or invalid\./)).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Ticket 1a2b3c4d created" })).toHaveAttribute("href", `/tickets/${TICKET_ID}`);
});

test("a 409 on a second suggestion shows its text and the card stays open", async () => {
  proposalHandler = async () => {
    const err: any = new Error("a suggestion of this answer is being saved, try again in a moment");
    err.status = 409;
    throw err;
  };
  detail = {
    ...detail,
    messages: [
      user,
      reply("a1", { status: "ok", proposals: [{ kind: "ticket", title: "Fix login", text: "details", state: "open" }] }),
    ],
  };
  show();
  fireEvent.click(await screen.findByRole("button", { name: "Build" }));
  expect(await screen.findByText("a suggestion of this answer is being saved, try again in a moment")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Build" })).toBeInTheDocument();
});

test("Promote with success", async () => {
  const work = deferred();
  promoteHandler = () => work.promise;
  detail = {
    ...detail,
    messages: [
      user,
      reply("b1", { status: "ok", agent: "forge", build: { ticketId: TICKET_ID, runId: RUN_ID, status: "passed" } }, "The build passed."),
    ],
  };
  show();
  const promoteBtn = await screen.findByRole("button", { name: "Promote" });
  fireEvent.click(promoteBtn);
  fireEvent.click(promoteBtn);
  expect(promoteBtn).toBeDisabled();
  expect(calls(`/forge/tickets/${TICKET_ID}/promote`)).toHaveLength(1);
  ticketHandler = async () => ({ id: TICKET_ID, status: "closed", version: 2 });
  await act(async () => { work.resolve({ ok: true }); });
  expect(await screen.findByText("The change is in the project")).toBeInTheDocument();
});

test("Promote with a 409 text", async () => {
  promoteHandler = async () => {
    const err: any = new Error("workdir has uncommitted changes; commit or stash before promoting");
    err.status = 409;
    throw err;
  };
  detail = {
    ...detail,
    messages: [
      user,
      reply("b1", { status: "ok", agent: "forge", build: { ticketId: TICKET_ID, runId: RUN_ID, status: "passed" } }, "The build passed."),
    ],
  };
  show();
  fireEvent.click(await screen.findByRole("button", { name: "Promote" }));
  expect(await screen.findByText("workdir has uncommitted changes; commit or stash before promoting")).toBeInTheDocument();
});

test("Send back without text cannot be sent", async () => {
  detail = {
    ...detail,
    messages: [
      user,
      reply("b1", { status: "ok", agent: "forge", build: { ticketId: TICKET_ID, runId: RUN_ID, status: "passed" } }, "The build passed."),
    ],
  };
  show();
  fireEvent.click(await screen.findByRole("button", { name: "Send back" }));
  const field = await screen.findByRole("textbox", { name: "What is wrong?" });
  expect(document.activeElement).toBe(field);
  const sendBtn = within(field.parentElement!).getByRole("button", { name: "Send to the worker" });
  expect(sendBtn).toBeDisabled();
  fireEvent.change(field, { target: { value: "   " } });
  expect(sendBtn).toBeDisabled();
  fireEvent.click(sendBtn);
  expect(calls(`/forge/tickets/${TICKET_ID}/send-back`)).toHaveLength(0);
  fireEvent.keyDown(field, { key: "Escape" });
  expect(screen.queryByRole("textbox", { name: "What is wrong?" })).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Send back" }));
});

test("Send back with text posts findings", async () => {
  detail = {
    ...detail,
    messages: [
      user,
      reply("b1", { status: "ok", agent: "forge", build: { ticketId: TICKET_ID, runId: RUN_ID, status: "rejected" } }, "The reviewer refused."),
    ],
  };
  show();
  const sendBackBtn = await screen.findByRole("button", { name: "Send back" });
  expect(screen.queryByRole("button", { name: "Promote" })).toBeNull();
  fireEvent.click(sendBackBtn);
  const field = await screen.findByRole("textbox", { name: "What is wrong?" });
  fireEvent.change(field, { target: { value: "  Missing edge case  " } });
  fireEvent.click(within(field.parentElement!).getByRole("button", { name: "Send to the worker" }));
  expect(await screen.findByText("The worker is on it again")).toBeInTheDocument();
  expect(calls(`/forge/tickets/${TICKET_ID}/send-back`)[0][1].body).toEqual({ findings: "Missing edge case" });
});

test("an older build message has no buttons", async () => {
  detail = {
    ...detail,
    messages: [
      user,
      reply("b1", { status: "ok", agent: "forge", build: { ticketId: TICKET_ID, runId: "run-old", status: "rejected" } }, "Old rejected build."),
      reply("b2", { status: "ok", agent: "forge", build: { ticketId: TICKET_ID, runId: RUN_ID, status: "passed" } }, "New passed build."),
    ],
  };
  show();
  expect(await screen.findByRole("button", { name: "Promote" })).toBeInTheDocument();
  expect(screen.getAllByRole("button", { name: "Send back" })).toHaveLength(1);
});

test("a build message has no Try again, no other agent and no Make a ticket", async () => {
  detail = {
    ...detail,
    messages: [
      user,
      reply("b1", { status: "ok", agent: "forge", build: { ticketId: TICKET_ID, runId: RUN_ID, status: "failed" } }, "The build failed."),
    ],
  };
  show();
  expect(await screen.findByText("Forge")).toBeInTheDocument();
  expect(screen.getByText("The build failed.")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Use another agent" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Make a ticket" })).toBeNull();
});

test("no project means a disabled Build with its reason", async () => {
  detail = {
    ...detail,
    session: { ...sess, projectId: null },
    messages: [
      user,
      reply("a1", { status: "ok", proposals: [{ kind: "ticket", title: "Fix login", text: "details", state: "open" }] }),
    ],
  };
  show();
  const buildBtn = await screen.findByRole("button", { name: "Build" });
  expect(buildBtn).toBeDisabled();
  expect(buildBtn).toHaveAttribute("title", "Pick a project for this chat first");
  expect(screen.getByText("Pick a project for this chat first")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Create only" })).not.toBeDisabled();
});

test("a state change is announced politely", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  let count = 0;
  const startedAt = new Date(Date.now() - 10_000).toISOString();
  runHandler = async () => {
    count++;
    const stage = count < 3 ? "work" : "review";
    return [{ id: RUN_ID, status: "running", stage, startedAt }];
  };
  detail = {
    ...detail,
    messages: [
      user,
      reply("a1", { status: "ok", proposals: [{ kind: "ticket", title: "Fix login", text: "details", state: "accepted", ref: TICKET_ID, runId: RUN_ID }] }),
    ],
  };
  show();
  const live = await screen.findByText("Writing and editing code");
  expect(live).toHaveAttribute("aria-live", "polite");
  expect(live.textContent).not.toMatch(/\d+s/);
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  expect(live.textContent).toBe("Writing and editing code");
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  await waitFor(() => expect(live.textContent).toBe("Reviewing the diff and running checks"));
});

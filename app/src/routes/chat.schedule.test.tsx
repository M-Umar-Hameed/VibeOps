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
const at = "2026-06-05T08:00:00Z";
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
let schedules: any[];

beforeEach(() => {
  resetChatStore();
  localStorage.clear();
  sessionStorage.clear();
  window.history.replaceState({}, "", "/chat?s=s1");
  session = { ...baseSession };
  schedules = [];
  apiFetch.mockReset();
  apiFetch.mockImplementation(async (path: string, opts: any) => {
    if (path === "/chat/models") return roster;
    if (path.replace("?projectId=p1", "") === "/chat/sessions" && opts.method === "GET") {
      return { sessions: [{ ...session, running: false, last: null, state: null }], more: false };
    }
    if (path === "/chat/sessions/s1" && opts.method === "GET") {
      return { session, messages: [], more: false, running: false, turn: null };
    }
    if (path === "/chat/sessions/s1/questions" && opts.method === "GET") return { questions: [] };
    if (path === "/chat/sessions/s1/copy" && opts.method === "GET") return { exists: false };
    if (path === "/chat/sessions/s1/schedules" && opts.method === "GET") return { schedules };
    if (path === "/chat/sessions/s1/schedules" && opts.method === "POST") {
      const created = {
        id: "sch-new",
        sessionId: "s1",
        projectId: "p1",
        model: opts.body.model ?? "agent-a::model-a",
        freedom: opts.body.freedom ?? session.freedom,
        body: opts.body.body,
        kind: opts.body.kind,
        timeOfDay: opts.body.timeOfDay,
        weekday: opts.body.weekday ?? null,
        timezone: opts.body.timezone,
        nextAt: "2026-06-06T08:00:00Z",
        lastRunAt: null,
        enabled: true,
        missedNote: null,
        runs: [],
        waitingForTrust: false,
        createdAt: at,
        updatedAt: at,
      };
      schedules = [...schedules, created];
      return created;
    }
    if (path.startsWith("/chat/schedules/") && opts.method === "PATCH") {
      const id = path.split("/").pop()!;
      schedules = schedules.map((s) => (s.id === id ? { ...s, ...opts.body } : s));
      return schedules.find((s) => s.id === id);
    }
    if (path.startsWith("/chat/schedules/") && opts.method === "DELETE") {
      const id = path.split("/").pop()!;
      schedules = schedules.filter((s) => s.id !== id);
      return { ok: true };
    }
    return {};
  });
});

const renderChat = () => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={qc}><ChatScreen /></QueryClientProvider>);
};

const calls = (path: string, method: string) => apiFetch.mock.calls.filter(([p, o]) => p === path && o.method === method);

test("Send later button appears only when text is typed and opens the form", async () => {
  renderChat();
  const box = await screen.findByRole("textbox", { name: "Message" });
  expect(screen.queryByRole("button", { name: "Send later" })).toBeNull();

  fireEvent.change(box, { target: { value: "look at failed checks" } });
  const clockBtn = screen.getByRole("button", { name: "Send later" });
  expect(clockBtn).toBeInTheDocument();

  fireEvent.click(clockBtn);
  const form = screen.getByRole("form", { name: "Send later" });
  const when = within(form).getByLabelText("When") as HTMLSelectElement;
  expect(Array.from(when.options).map((o) => o.value)).toEqual(["today", "tomorrow", "daily", "weekdays", "weekly"]);
  expect(within(form).queryByLabelText("Day")).toBeNull();

  fireEvent.change(when, { target: { value: "weekly" } });
  expect(within(form).getByLabelText("Day")).toBeInTheDocument();

  fireEvent.change(when, { target: { value: "daily" } });
  fireEvent.change(within(form).getByLabelText("Time"), { target: { value: "08:00" } });
  fireEvent.click(within(form).getByRole("button", { name: "Save" }));

  await waitFor(() => expect(calls("/chat/sessions/s1/schedules", "POST")).toHaveLength(1));
  expect(calls("/chat/sessions/s1/schedules", "POST")[0][1].body).toMatchObject({
    body: "look at failed checks",
    kind: "daily",
    timeOfDay: "08:00",
    weekday: null,
    freedom: "ask",
  });
  expect(calls("/chat/sessions/s1/schedules", "POST")[0][1].body.timezone).toBeTruthy();
  await waitFor(() => expect((box as HTMLTextAreaElement).value).toBe(""));
  expect(await screen.findByText("Every day at 08:00: look at failed checks")).toBeInTheDocument();
});

test("shows Work freely warning once when freedom is free and closes on Escape", async () => {
  session = { ...baseSession, freedom: "free" };
  renderChat();
  const box = await screen.findByRole("textbox", { name: "Message" });
  fireEvent.change(box, { target: { value: "run tests" } });
  fireEvent.click(screen.getByRole("button", { name: "Send later" }));

  const warning = "It changes files in the chat's copy and runs commands without asking. The project itself changes only when you take it over.";
  expect(screen.getAllByText(warning)).toHaveLength(1);

  fireEvent.keyDown(screen.getByLabelText("When"), { key: "Escape" });
  expect(screen.queryByRole("form", { name: "Send later" })).toBeNull();
});

test("shows quiet line, last 3 runs, trust wait, missed note, Change and Delete", async () => {
  schedules = [
    {
      id: "sch-1",
      sessionId: "s1",
      projectId: "p1",
      model: "agent-a::model-a",
      freedom: "ask",
      body: "check builds",
      kind: "daily",
      timeOfDay: "08:00",
      weekday: null,
      timezone: "UTC",
      nextAt: "2026-06-06T08:00:00Z",
      lastRunAt: at,
      enabled: true,
      missedNote: null,
      waitingForTrust: true,
      runs: [
        { sessionId: "c1", title: "check builds, 2026-06-02", at: "2026-06-02T08:00:00Z", status: "ok" },
        { sessionId: "c2", title: "check builds, 2026-06-03", at: "2026-06-03T08:00:00Z", status: "failed" },
        { sessionId: "c3", title: "check builds, 2026-06-04", at: "2026-06-04T08:00:00Z", status: "ok", note: "was due at 02:00" },
      ],
      createdAt: at,
      updatedAt: at,
    },
    {
      id: "sch-2",
      sessionId: "s1",
      projectId: "p1",
      model: "agent-a::model-a",
      freedom: "ask",
      body: "old job",
      kind: "daily",
      timeOfDay: "02:00",
      weekday: null,
      timezone: "UTC",
      nextAt: "2026-06-06T02:00:00Z",
      lastRunAt: null,
      enabled: true,
      missedNote: "Missed 02:00 on 2026-06-05 (older than 12 hours)",
      waitingForTrust: false,
      runs: [],
      createdAt: at,
      updatedAt: at,
    },
  ];

  renderChat();
  expect(await screen.findByText("Every day at 08:00: check builds")).toBeInTheDocument();
  expect(screen.getByText("waits until you trust this chat again")).toBeInTheDocument();
  expect(screen.getByText("check builds, 2026-06-02")).toBeInTheDocument();
  expect(screen.getByText("Failed")).toBeInTheDocument();
  expect(screen.getByText("was due at 02:00")).toBeInTheDocument();
  expect(screen.getByText("Missed 02:00 on 2026-06-05 (older than 12 hours)")).toBeInTheDocument();

  // Change
  fireEvent.click(screen.getAllByRole("button", { name: "Change" })[0]);
  const editForm = screen.getByRole("form", { name: "Change planned message" });
  fireEvent.change(within(editForm).getByLabelText("Time"), { target: { value: "09:30" } });
  fireEvent.click(within(editForm).getByRole("button", { name: "Save" }));
  await waitFor(() => expect(calls("/chat/schedules/sch-1", "PATCH")).toHaveLength(1));
  expect(calls("/chat/schedules/sch-1", "PATCH")[0][1].body).toMatchObject({ timeOfDay: "09:30" });
  expect(await screen.findByText("Every day at 09:30: check builds")).toBeInTheDocument();

  // Delete with ConfirmButton
  fireEvent.click(screen.getAllByRole("button", { name: "Delete" })[0]);
  const confirmGroup = screen.getByRole("group", { name: "Delete this planned message?" });
  fireEvent.click(within(confirmGroup).getByRole("button", { name: "Delete" }));
  await waitFor(() => expect(calls("/chat/schedules/sch-1", "DELETE")).toHaveLength(1));
});

test("restores focus to Change on Escape and Cancel", async () => {
  schedules = [
    {
      id: "sch-f",
      sessionId: "s1",
      projectId: "p1",
      model: "agent-a::model-a",
      freedom: "ask",
      body: "focus check",
      kind: "daily",
      timeOfDay: "08:00",
      weekday: null,
      timezone: "UTC",
      nextAt: "2026-06-06T08:00:00Z",
      lastRunAt: null,
      enabled: true,
      missedNote: null,
      waitingForTrust: false,
      runs: [{ sessionId: "c1", title: "focus check, 2026-06-05", at: at, status: "needs" }],
      createdAt: at,
      updatedAt: at,
    },
  ];
  renderChat();
  expect(await screen.findByText("Needs you")).toBeInTheDocument();

  const changeBtn = screen.getByRole("button", { name: "Change" });
  fireEvent.click(changeBtn);
  const form = screen.getByRole("form", { name: "Change planned message" });
  fireEvent.keyDown(within(form).getByLabelText("When"), { key: "Escape" });

  await waitFor(() => expect(screen.getByRole("button", { name: "Change" })).toHaveFocus());

  fireEvent.click(screen.getByRole("button", { name: "Change" }));
  const form2 = screen.getByRole("form", { name: "Change planned message" });
  fireEvent.click(within(form2).getByRole("button", { name: "Cancel" }));

  await waitFor(() => expect(screen.getByRole("button", { name: "Change" })).toHaveFocus());
});

test("editing only text of a once schedule does not send timing fields", async () => {
  schedules = [
    {
      id: "sch-once",
      sessionId: "s1",
      projectId: "p1",
      model: "agent-a::model-a",
      freedom: "ask",
      body: "old text",
      kind: "once",
      timeOfDay: "08:00",
      weekday: null,
      timezone: "UTC",
      nextAt: "2026-06-20T08:00:00Z",
      lastRunAt: null,
      enabled: true,
      missedNote: null,
      waitingForTrust: false,
      runs: [],
      createdAt: at,
      updatedAt: at,
    },
  ];
  renderChat();
  fireEvent.click(await screen.findByRole("button", { name: "Change" }));
  const editForm = screen.getByRole("form", { name: "Change planned message" });
  fireEvent.change(within(editForm).getByLabelText("Message text"), { target: { value: "new text" } });
  fireEvent.click(within(editForm).getByRole("button", { name: "Save" }));

  await waitFor(() => expect(calls("/chat/schedules/sch-once", "PATCH")).toHaveLength(1));
  expect(calls("/chat/schedules/sch-once", "PATCH")[0][1].body).toEqual({ body: "new text" });
});

test("deletes newly created empty chat when scheduling from a new chat fails", async () => {
  window.history.replaceState({}, "", "/chat");
  apiFetch.mockImplementation(async (path: string, opts: any) => {
    if (path === "/chat/models") return roster;
    if (path.replace("?projectId=p1", "") === "/chat/sessions" && opts.method === "GET") {
      return { sessions: [], more: false };
    }
    if (path === "/chat/sessions" && opts.method === "POST") {
      return { ...baseSession, id: "s-temp" };
    }
    if (path === "/chat/sessions/s-temp/schedules" && opts.method === "POST") {
      throw new Error("that time has already passed today");
    }
    if (path === "/chat/sessions/s-temp" && opts.method === "DELETE") {
      return { ok: true };
    }
    return {};
  });

  renderChat();
  const box = await screen.findByRole("textbox", { name: "Message" });
  fireEvent.change(box, { target: { value: "run later" } });
  fireEvent.click(screen.getByRole("button", { name: "Send later" }));
  const form = screen.getByRole("form", { name: "Send later" });
  fireEvent.click(within(form).getByRole("button", { name: "Save" }));

  expect(await screen.findByRole("alert")).toHaveTextContent("that time has already passed today");
  await waitFor(() => expect(calls("/chat/sessions/s-temp", "DELETE")).toHaveLength(1));
  expect(window.location.search).toBe("");
});

import { expect, test, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, within, act } from "@testing-library/react";
import { QueryClientProvider, QueryClient } from "@tanstack/react-query";
import { NotFoundError, ApiError } from "../api/errors.js";

const apiFetch = vi.fn();
vi.mock("../api/client.js", () => ({
  apiFetch: (...a: any[]) => apiFetch(...a),
  apiFetchBlob: vi.fn(),
}));

const nav = vi.fn();
let mockLocationState: Record<string, unknown> = {};
vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => nav,
  useLocation: () => ({ pathname: "/", state: mockLocationState }),
  Link: ({ to, params, onClick, className, children }: any) => {
    const href = typeof to === "string" ? to.replace("$id", params?.id ?? "") : "#";
    return <a href={href} onClick={onClick} className={className}>{children}</a>;
  },
}));

const { mockProject } = vi.hoisted(() => ({ mockProject: { activeProjectId: null as string | null } }));
vi.mock("../context/project.js", () => ({
  ProjectProvider: ({ children }: any) => children,
  useProject: () => ({
    activeProjectId: mockProject.activeProjectId,
    projects: [],
    setActiveProject: () => {},
    refreshProjects: async () => {},
  }),
}));

vi.mock("../settings.js", () => ({
  getSettings: vi.fn(async () => ({ baseUrl: "http://api", apiKey: "k-part1" + "-part2" })),
}));

import { NotesPanel } from "../components/NotesPanel.js";
import { ForgeScreen } from "./forge.js";
import { CreateScreen, VerdictCard } from "./create.js";
import { DetailScreen } from "./detail.js";
import { ListScreen } from "./list.js";
import { ProjectBindingsCard } from "../components/settings/ProjectBindingsCard.js";
import { ObsidianIntegrationCard } from "../components/settings/ObsidianIntegrationCard.js";
import { AgentsConfigCard } from "../components/settings/AgentsConfigCard.js";
import { SELECTED_TICKET_KEY } from "./forge/types.js";

const wrap = (ui: any) => (
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    {ui}
  </QueryClientProvider>
);

beforeEach(() => {
  apiFetch.mockReset();
  nav.mockReset();
  mockLocationState = {};
  mockProject.activeProjectId = null;
  localStorage.clear();
  sessionStorage.clear();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test("Show older notes fetches the next page with before", async () => {
  const page1 = Array.from({ length: 50 }, (_, i) => ({
    id: `n${i}`,
    actorId: "a1",
    body: `Note body ${i}`,
    title: `Note ${i}`,
    scope: "global",
    refId: null,
    indexed: true,
    version: 1,
    deletedAt: null,
    createdAt: new Date(Date.UTC(2026, 0, 1, 12, 0, 50 - i)).toISOString(),
  }));
  const page2 = [{
    id: "n50",
    actorId: "a1",
    body: "Oldest note body",
    title: "Older note 50",
    scope: "global",
    refId: null,
    indexed: true,
    version: 1,
    deletedAt: null,
    createdAt: new Date(Date.UTC(2026, 0, 1, 11, 0, 0)).toISOString(),
  }];

  apiFetch.mockImplementation(async (path: string, init?: any) => {
    if (path === "/notes") {
      return init?.query?.before ? page2 : page1;
    }
    return [];
  });

  render(wrap(<NotesPanel />));
  await screen.findByText("Note 0");
  const olderBtn = screen.getByRole("button", { name: "Show older notes" });
  fireEvent.click(olderBtn);

  await screen.findByText("Older note 50");
  expect(apiFetch).toHaveBeenCalledWith("/notes", expect.objectContaining({
    query: expect.objectContaining({ limit: "50", before: page1[49].createdAt }),
  }));
  expect(screen.queryByRole("button", { name: "Show older notes" })).toBeNull();
});

test("Override gate asks before it writes", async () => {
  apiFetch.mockImplementation(async (path: string) => {
    if (path === "/tickets") return [{ id: "t1", title: "Review Ticket", status: "review", version: 1, body: "spec" }];
    if (path === "/forge/tickets/t1/sandbox") return { exists: true, branch: "forge/t1", lastVerdict: "fail" };
    if (path.split("?")[0] === "/forge/runs") return [];
    if (path === "/forge/agents" || path === "/forge/skills" || path === "/actors" || path === "/forge/doctor") return [];
    if (path === "/forge/recovery") return { interrupted: [] };
    if (path.includes("/comments")) return [];
    return {};
  });

  render(wrap(<ForgeScreen />));
  fireEvent.click(await screen.findByText("Review Ticket"));
  fireEvent.click(await screen.findByRole("button", { name: "Override gate" }));

  const group = screen.getByRole("group", { name: "Treat every gate block as a warning in all later runs of this ticket?" });
  expect(apiFetch).not.toHaveBeenCalledWith("/forge/tickets/t1/override-gate", expect.anything());

  fireEvent.click(within(group).getByRole("button", { name: "Override" }));
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/forge/tickets/t1/override-gate", expect.objectContaining({ method: "POST" })));
});

test("Forge header links to ticket page and allows status select for planned but not review", async () => {
  apiFetch.mockImplementation(async (path: string) => {
    if (path === "/tickets") return [
      { id: "tp", title: "Planned Ticket", status: "planned", version: 1, body: "b" },
      { id: "tr", title: "Review Ticket", status: "review", version: 1, body: "b" },
    ];
    if (path.includes("/sandbox")) return { exists: false };
    if (path.split("?")[0] === "/forge/runs") return [];
    if (path === "/forge/agents" || path === "/forge/skills" || path === "/actors" || path === "/forge/doctor") return [];
    if (path === "/forge/recovery") return { interrupted: [] };
    if (path.includes("/comments")) return [];
    return {};
  });

  render(wrap(<ForgeScreen />));
  fireEvent.click(await screen.findByText("Planned Ticket"));
  const link = await screen.findByRole("link", { name: "Open ticket" });
  expect(link).toHaveAttribute("href", "/tickets/tp");
  const select = screen.getByLabelText("Ticket status") as HTMLSelectElement;
  expect(select.value).toBe("planned");

  fireEvent.click(screen.getByText("Review Ticket"));
  await waitFor(() => expect(screen.getByRole("link", { name: "Open ticket" })).toHaveAttribute("href", "/tickets/tr"));
  expect(screen.queryByLabelText("Ticket status")).toBeNull();
});

test("Quick create navigates on pipeline failure and detail page shows reason", async () => {
  apiFetch.mockImplementation(async (path: string, init?: any) => {
    if (path === "/projects") return [{ id: "p1", key: "k", name: "Proj" }];
    if (path === "/actors") return [];
    if (path === "/forge/agents") return [];
    if (path === "/settings/forge.defaultModel.work") return { value: "" };
    if (path === "/tickets" && init?.method === "POST") return { id: "new1", projectId: "p1", title: "My task", body: "", status: "open", priority: "normal", version: 1 };
    if (path === "/forge/pipeline") throw new Error("quota exceeded");
    if (path === "/tickets/new1") return { id: "new1", projectId: "p1", title: "My task", body: "", status: "open", priority: "normal", assigneeId: null, version: 1 };
    if (path === "/tickets/new1/history" || path === "/tickets/new1/comments") return [];
    if (path === "/system/metrics") return { cpuLoad: 1, memoryUsed: 2 };
    return [];
  });

  const { unmount } = render(wrap(<CreateScreen />));
  fireEvent.click(screen.getByText("Quick create"));
  await waitFor(() => screen.getByText("Proj"));
  fireEvent.change(screen.getByLabelText("Project"), { target: { value: "p1" } });
  fireEvent.change(screen.getByPlaceholderText(/Describe the work/i), { target: { value: "My task" } });
  fireEvent.click(screen.getByRole("button", { name: /Run it/i }));

  await waitFor(() => expect(nav).toHaveBeenCalledWith({
    to: "/tickets/$id",
    params: { id: "new1" },
    state: { runFailed: "quota exceeded" },
  }));
  unmount();

  mockLocationState = { runFailed: "quota exceeded" };
  render(wrap(<DetailScreen id="new1" />));
  expect(await screen.findByRole("alert")).toHaveTextContent("The ticket was created, but its run did not start: quota exceeded");
});

test("Closed tickets show 50+ and fetch missing selected ticket once, dropping only on 404", async () => {
  const closed50 = Array.from({ length: 50 }, (_, i) => ({ id: `c${i}`, title: `Closed ${i}`, status: "closed", version: 1 }));
  const oldTicket = { id: "old-closed", title: "Archived Ticket", status: "closed", version: 1, body: "" };
  let missingStatus: "ok" | "404" = "ok";

  apiFetch.mockImplementation(async (path: string) => {
    if (path.startsWith("/tickets?status=closed")) return closed50;
    if (path === "/tickets") return [];
    if (path === "/tickets/old-closed") {
      if (missingStatus === "404") throw new NotFoundError("ticket not found");
      return oldTicket;
    }
    if (path.includes("/sandbox")) return { exists: false };
    if (path.split("?")[0] === "/forge/runs") return [];
    if (path === "/forge/agents" || path === "/forge/skills" || path === "/actors" || path === "/forge/doctor") return [];
    if (path === "/forge/recovery") return { interrupted: [] };
    if (path.includes("/comments")) return [];
    return {};
  });

  localStorage.setItem(SELECTED_TICKET_KEY, "old-closed");
  const first = render(wrap(<ForgeScreen />));
  expect(await screen.findByText("Closed (50+)")).toBeInTheDocument();
  expect(await screen.findByRole("heading", { name: "Archived Ticket" })).toBeInTheDocument();
  expect(localStorage.getItem(SELECTED_TICKET_KEY)).toBe("old-closed");
  expect(apiFetch.mock.calls.filter((c: any[]) => c[0] === "/tickets/old-closed")).toHaveLength(1);
  first.unmount();

  apiFetch.mockClear();
  missingStatus = "404";
  render(wrap(<ForgeScreen />));
  await waitFor(() => expect(localStorage.getItem(SELECTED_TICKET_KEY)).toBeNull());
  expect(screen.getByText("Choose a ticket on the left, or describe new work above.")).toBeInTheDocument();
});

test("Settings cards and VerdictCard surface errors inline and clear them on retry", async () => {
  let failBindings = true;
  let failObsidianSave = true;
  let failObsidianStart = true;
  let failRepair = true;
  let agentsDown = true;

  apiFetch.mockImplementation(async (path: string, init?: any) => {
    if (path === "/projects/p1/settings") return {};
    if (path === "/settings/gh.token") return { value: "" };
    if (path === "/projects/p1/settings/gh.repo" && init?.method === "PUT") {
      if (failBindings) throw new ApiError("bad repo", 400);
      return { ok: true };
    }
    if (path === "/knowledge/obsidian") return { vaultPath: "/vault", isRunning: false, indexedCount: 0 };
    if (path === "/settings/obsidian.vault_path" && init?.method === "PATCH") {
      if (failObsidianSave) throw new ApiError("invalid path", 400);
      return { ok: true };
    }
    if (path === "/knowledge/obsidian/stop") return {};
    if (path === "/knowledge/obsidian/start") {
      if (failObsidianStart) throw new ApiError("watcher down", 500);
      return {};
    }
    if (path === "/forge/agents") {
      if (agentsDown) throw new Error("config corrupt");
      return [];
    }
    if (path === "/relay/bootstrap") {
      if (failRepair) throw new Error("bootstrap failed");
      return {};
    }
    return {};
  });

  // ProjectBindingsCard
  const b = render(wrap(
    <ProjectBindingsCard id="gh" projectId="p1" title="GitHub" subtitle="sub" bindingKey="gh.repo" label="Repo" globalCredentialKey="gh.token" />,
  ));
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/projects/p1/settings"));
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  fireEvent.change(screen.getByLabelText("Repo"), { target: { value: "org/repo" } });
  const saveBtn = screen.getByRole("button", { name: "Save" });
  expect(saveBtn).not.toBeDisabled();
  fireEvent.click(saveBtn);
  expect(await screen.findByText("bad repo")).toBeInTheDocument();
  failBindings = false;
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(screen.queryByText("bad repo")).toBeNull());
  b.unmount();

  // ObsidianIntegrationCard
  const o = render(wrap(<ObsidianIntegrationCard />));
  fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(await screen.findByText("invalid path")).toBeInTheDocument();
  failObsidianSave = false;
  failObsidianStart = true;
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(await screen.findByText("watcher down")).toBeInTheDocument();
  expect(screen.queryByText("invalid path")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Start watching" }));
  expect(await screen.findByText("watcher down")).toBeInTheDocument();
  failObsidianStart = false;
  fireEvent.click(screen.getByRole("button", { name: "Start watching" }));
  await waitFor(() => expect(screen.queryByText("watcher down")).toBeNull());
  o.unmount();

  // AgentsConfigCard
  const a = render(wrap(<AgentsConfigCard />));
  fireEvent.click(await screen.findByRole("button", { name: "Repair config" }));
  expect(await screen.findByText("bootstrap failed")).toBeInTheDocument();
  failRepair = false;
  agentsDown = false;
  fireEvent.click(screen.getByRole("button", { name: "Repair config" }));
  await waitFor(() => expect(screen.queryByText("bootstrap failed")).toBeNull());
  a.unmount();

  // VerdictCard
  const fetchMock = vi.fn()
    .mockResolvedValueOnce({ ok: false, json: async () => ({ error: "export boom" }), headers: { get: () => null } })
    .mockResolvedValueOnce({ ok: true, text: async () => "# Brief", headers: { get: () => null } });
  vi.stubGlobal("fetch", fetchMock);
  Object.defineProperty(navigator, "clipboard", { value: { writeText: vi.fn(async () => {}) }, configurable: true });
  vi.stubGlobal("open", vi.fn());
  render(<VerdictCard rating={8} decision={"GO" as any} councilId="c1" />);
  fireEvent.click(screen.getByRole("button", { name: "Export brief" }));
  expect(await screen.findByText("Export failed")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Send to NotebookLM" }));
  await waitFor(() => expect(screen.queryByText("Export failed")).toBeNull());
});

test("Board search waits 300ms and says when only the newest 200 matches were searched", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const twoHundred = Array.from({ length: 200 }, (_, i) => ({
    id: `s${String(i).padStart(3, "0")}`,
    projectId: "p1",
    title: `Match ${i}`,
    status: "open",
    priority: "normal",
    assigneeId: null,
    updatedAt: new Date().toISOString(),
  }));

  apiFetch.mockImplementation(async (path: string, init?: any) => {
    if (path === "/tickets") return [];
    if (path === "/search") return init?.query?.q === "abc" ? { tickets: twoHundred, truncated: true } : { tickets: [], truncated: false };
    if (path === "/projects" || path === "/actors" || path === "/system/logs") return [];
    if (path === "/system/metrics") return { uptimeMs: 1000, cpuLoad: 1, memoryUsed: 2 };
    if (path === "/system/status") return { db: "ok", embedder: "fake", activeRuns: 0 };
    return [];
  });

  render(wrap(<ListScreen />));
  const input = await screen.findByLabelText("Filter tickets");
  const searchCalls = () => apiFetch.mock.calls.filter((c: any[]) => c[0] === "/search");

  fireEvent.change(input, { target: { value: "a" } });
  await act(async () => { vi.advanceTimersByTime(100); });
  fireEvent.change(input, { target: { value: "ab" } });
  await act(async () => { vi.advanceTimersByTime(100); });
  fireEvent.change(input, { target: { value: "abc" } });
  await act(async () => { vi.advanceTimersByTime(250); });
  expect(searchCalls()).toHaveLength(0);

  await act(async () => { vi.advanceTimersByTime(60); });
  await waitFor(() => expect(searchCalls()).toHaveLength(1));
  expect(searchCalls()[0][1]?.query).toEqual({ q: "abc" });
  expect(await screen.findByText("Only the newest 200 matches were searched")).toBeInTheDocument();
});

test("NotesPanel asks before discarding unsaved edits when clicking another note", async () => {
  apiFetch.mockImplementation(async (path: string) => {
    if (path === "/notes") return [
      { id: "n1", actorId: "a1", title: "Note one", body: "Body one", scope: "global", refId: null, indexed: true, version: 1, deletedAt: null, createdAt: "2026-01-02T00:00:00Z" },
      { id: "n2", actorId: "a1", title: "Note two", body: "Body two", scope: "global", refId: null, indexed: true, version: 1, deletedAt: null, createdAt: "2026-01-01T00:00:00Z" },
    ];
    return [];
  });

  render(wrap(<NotesPanel />));
  fireEvent.click(await screen.findByText("Note one"));
  const bodyBox = screen.getByDisplayValue("Body one");
  fireEvent.change(bodyBox, { target: { value: "Edited body" } });

  fireEvent.click(screen.getByText("Note two"));
  const group = screen.getByRole("group", { name: "Discard your changes?" });
  expect(screen.getByDisplayValue("Edited body")).toBeInTheDocument();

  fireEvent.click(within(group).getByRole("button", { name: "Cancel" }));
  expect(screen.queryByRole("group", { name: "Discard your changes?" })).toBeNull();
  expect(screen.getByDisplayValue("Edited body")).toBeInTheDocument();

  fireEvent.click(screen.getByText("Note two"));
  const group2 = screen.getByRole("group", { name: "Discard your changes?" });
  fireEvent.click(within(group2).getByRole("button", { name: "Discard" }));
  expect(screen.getByDisplayValue("Body two")).toBeInTheDocument();
});

test("Request changes clears the box after storing the comment and retries only PATCH when empty", async () => {
  const storedComments: any[] = [];
  let patchFails = true;

  apiFetch.mockImplementation(async (path: string, init?: any) => {
    if (path === "/tickets") return [{ id: "t1", title: "Review Ticket", status: "review", version: 1, body: "" }];
    if (path === "/tickets/t1/comments" && init?.method === "POST") {
      storedComments.push({ id: "cm1", ticketId: "t1", authorId: "a1", body: init.body.body, createdAt: new Date().toISOString() });
      return storedComments[storedComments.length - 1];
    }
    if (path === "/tickets/t1/comments") return [...storedComments];
    if (path === "/tickets/t1" && init?.method === "PATCH") {
      if (patchFails) throw new ApiError("conflict", 409);
      return { id: "t1", title: "Review Ticket", status: "planned", version: 2, body: "" };
    }
    if (path.includes("/sandbox")) return { exists: false };
    if (path.split("?")[0] === "/forge/runs") return [];
    if (path === "/forge/agents" || path === "/forge/skills" || path === "/actors" || path === "/forge/doctor") return [];
    if (path === "/forge/recovery") return { interrupted: [] };
    return {};
  });

  render(wrap(<ForgeScreen />));
  fireEvent.click(await screen.findByText("Review Ticket"));
  const box = await screen.findByLabelText("Comment");
  fireEvent.change(box, { target: { value: "Fix the edge case" } });
  fireEvent.click(screen.getByRole("button", { name: "Request changes" }));

  expect(await screen.findByText("conflict")).toBeInTheDocument();
  expect((box as HTMLTextAreaElement).value).toBe("");
  const reqBtn = screen.getByRole("button", { name: "Request changes" });
  expect(reqBtn).not.toBeDisabled();

  patchFails = false;
  fireEvent.click(reqBtn);
  await waitFor(() => {
    const patches = apiFetch.mock.calls.filter((c: any[]) => c[0] === "/tickets/t1" && c[1]?.method === "PATCH");
    expect(patches).toHaveLength(2);
  });
  const posts = apiFetch.mock.calls.filter((c: any[]) => c[0] === "/tickets/t1/comments" && c[1]?.method === "POST");
  expect(posts).toHaveLength(1);
});

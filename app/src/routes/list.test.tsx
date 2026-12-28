import { expect, test, vi, beforeEach } from "vitest";
import { render, screen, waitFor, fireEvent, act } from "@testing-library/react";
import { QueryClientProvider, QueryClient } from "@tanstack/react-query";

const apiFetch = vi.fn();
vi.mock("../api/client.js", () => ({ apiFetch: (...a: any[]) => apiFetch(...a) }));



vi.mock("../api/tickets.js", () => ({ tickets: {
  list: vi.fn(async () => [{ id: "t1", title: "First", status: "open", priority: "normal", assigneeId: null }]),
  search: vi.fn(async () => ({ tickets: [], truncated: false })),
} }));

vi.mock("../api/projects.js", () => ({ projects: { 
  list: vi.fn(async () => [{ id: "p1", name: "Existing Project", key: "existing", repoPath: "/tmp/repo" }]),
  create: vi.fn(async (input) => ({ id: "p2", name: input.name, key: input.key, isGit: true }))
} }));

vi.mock("../api/actors.js", () => ({ actors: { list: vi.fn(async () => []) } }));

vi.mock("@tanstack/react-router", () => ({ 
  Link: (p: any) => <a>{p.children}</a>,
  useLocation: () => ({ pathname: "/" })
}));

import { ListScreen } from "./list.js";
import { Sidebar } from "../components/layout/Sidebar.js";
import { ProjectProvider } from "../context/project.js";
import { tickets } from "../api/tickets.js";
import { projects } from "../api/projects.js";

beforeEach(() => {
  apiFetch.mockReset();
  vi.clearAllMocks();
  apiFetch.mockImplementation((path: string) => {
    if (path === "/system/status") return Promise.resolve({
      db: "ok", embedder: "fake-embedder", watcher: { status: "running", indexed: 42 }, activeRuns: 0, uptimeMs: 123456
    });
    return Promise.resolve(undefined);
  });
});

function TestHarness({ queryClient = new QueryClient() }: { queryClient?: QueryClient }) {
  return (
    <ProjectProvider>
      <QueryClientProvider client={queryClient}>
        <Sidebar />
        <ListScreen />
      </QueryClientProvider>
    </ProjectProvider>
  );
}

test("a server that does not answer is not shown as ok", async () => {
  render(<TestHarness queryClient={new QueryClient({ defaultOptions: { queries: { retry: false } } })} />);
  await screen.findByText("Database");
  apiFetch.mockImplementation(() => Promise.reject(new Error("cannot reach server")));
  fireEvent.click(screen.getByLabelText("Refresh system status"));
  expect(await screen.findByText("Not reachable")).toBeInTheDocument();
  expect(screen.queryByText("Database")).toBeNull();
  expect(screen.queryByText("Uptime")).toBeNull();
});

test("renders tickets and handles project switching & creation", async () => {
  render(<TestHarness />);
  
  await waitFor(() => expect(screen.getByText("First")).toBeInTheDocument());
  
  // Name renders in both the sidebar entry and the TopBar chip; click the first.
  fireEvent.click(screen.getAllByText("Existing Project")[0]);
  await waitFor(() => {
    expect(tickets.list).toHaveBeenCalledWith({ projectId: "p1", status: undefined });
  });
  
  fireEvent.click(screen.getByText("Add project"));
  
  const nameInput = screen.getByPlaceholderText("Project name");
  const pathInput = screen.getByPlaceholderText("Folder");
  
  fireEvent.change(nameInput, { target: { value: "New Proj" } });
  fireEvent.change(pathInput, { target: { value: "/tmp/new" } });
  
  fireEvent.click(screen.getByRole("button", { name: "Add" }));
  
  await waitFor(() => {
    expect(projects.create).toHaveBeenCalledWith({ name: "New Proj", key: undefined, repoPath: "/tmp/new" });
  });
  
  await waitFor(() => {
    expect(tickets.list).toHaveBeenCalledWith({ projectId: "p2", status: undefined });
  });
});

test("renders system status components", async () => {
  render(<TestHarness />);
  await waitFor(() => expect(screen.getByText("Database")).toBeInTheDocument());
  expect(screen.getByText("fake-embedder")).toBeInTheDocument();
  expect(screen.queryByText("Search index")).toBeNull();
});

test.each([[1234, "1234 parts still to be read"], [1, "1 part still to be read"], [0, null]])("search index row with %i parts left", async (partsLeft, text) => {
  apiFetch.mockImplementation((path: string) => Promise.resolve(path === "/system/status"
    ? { db: "ok", embedder: "voyage-4-nano (local)", partsLeft, watcher: { status: "running", indexed: 1 }, activeRuns: 0, uptimeMs: 1 }
    : undefined));
  render(<TestHarness />);
  await waitFor(() => expect(screen.getByText("voyage-4-nano (local)")).toBeInTheDocument());
  if (text) {
    expect(screen.getByText("Search index")).toBeInTheDocument();
    expect(screen.getByText(text)).toBeInTheDocument();
  } else {
    expect(screen.queryByText("Search index")).toBeNull();
  }
});


test("tickets query polls: advancing 5s triggers a refetch", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    render(<TestHarness />);
    await waitFor(() => expect(screen.getByText("First")).toBeInTheDocument());
    const base = (tickets.list as any).mock.calls.length;
    await act(async () => { vi.advanceTimersByTime(5000); });
    await waitFor(() => expect((tickets.list as any).mock.calls.length).toBeGreaterThan(base));
  } finally {
    vi.useRealTimers();
  }
});

test("active-run badge: renders stage for a live run, absent otherwise; one list request for N rows", async () => {
  (tickets.list as any).mockResolvedValue([
    { id: "t1", title: "Live", status: "in_progress", priority: "normal", assigneeId: null, activeRun: { stage: "work" } },
    { id: "t2", title: "Idle", status: "open", priority: "normal", assigneeId: null },
  ]);
  render(<TestHarness />);
  await waitFor(() => expect(screen.getByText("Live")).toBeInTheDocument());

  // Badge present exactly once (the live row only).
  expect(screen.getAllByTestId("active-run-badge")).toHaveLength(1);
  expect(screen.getByTestId("active-run-badge").textContent).toBe("work");

  // ONE request for N tickets — no per-ticket fetch (guards the QW4 N+1).
  expect((tickets.list as any).mock.calls.length).toBe(1);
  expect((apiFetch as any).mock.calls.every((c: any[]) => !String(c[0]).match(/^\/tickets\/[^/]+/))).toBe(true);
});

test("the Assignee column is there only when a ticket of the page has an assignee", async () => {
  (tickets.list as any).mockResolvedValue([
    { id: "t1", title: "Nobody yet", status: "open", priority: "normal", assigneeId: null },
  ]);
  const first = render(<TestHarness />);
  await waitFor(() => expect(screen.getByText("Nobody yet")).toBeInTheDocument());
  expect(screen.queryByText("Assignee")).toBeNull();
  first.unmount();

  (tickets.list as any).mockResolvedValue([
    { id: "t1", title: "Nobody yet", status: "open", priority: "normal", assigneeId: null },
    { id: "t2", title: "Taken", status: "open", priority: "normal", assigneeId: "a1" },
  ]);
  render(<TestHarness />);
  await waitFor(() => expect(screen.getByText("Taken")).toBeInTheDocument());
  expect(screen.getByText("Assignee")).toBeInTheDocument();
});

test("dashboard shows server uptime and no hard-coded ping or health", async () => {
  apiFetch.mockImplementation((path: string) => {
    if (path === "/system/metrics") return Promise.resolve({ uptimeMs: (3 * 3600 + 12 * 60) * 1000, cpuLoad: 1, memoryUsed: 2 });
    if (path === "/system/status") return Promise.resolve({ db: "ok", embedder: "fake-embedder", activeRuns: 0 });
    return Promise.resolve(undefined);
  });
  render(<TestHarness />);
  await waitFor(() => expect(screen.getByText("3h 12m")).toBeInTheDocument());
  expect(screen.queryByText(/ping/i)).toBeNull();
  expect(screen.queryByText(/LHR-1/)).toBeNull();
  expect(screen.queryByText(/cluster/i)).toBeNull();
});

test("Board pages 120 tickets at 50 per page and Next shows the rest", async () => {
  vi.mocked(tickets.list).mockResolvedValue(
    Array.from({ length: 120 }, (_, i) => ({ id: `t${String(i).padStart(3, "0")}`, title: `Order ${i}`, status: "open", priority: "normal", assigneeId: null })) as any,
  );
  render(<TestHarness />);
  await waitFor(() => expect(screen.getByText("Order 0")).toBeInTheDocument());
  expect(screen.getByText("Order 49")).toBeInTheDocument();
  expect(screen.queryByText("Order 50")).toBeNull();
  expect(screen.getByText("1-50 of 120")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Next" }));
  expect(screen.getByText("Order 50")).toBeInTheDocument();
  expect(screen.queryByText("Order 49")).toBeNull();
});

test("system log is folded by default and only fetched once opened", async () => {
  apiFetch.mockImplementation((path: string) => Promise.resolve(path === "/system/logs" ? [{ at: "10:00:00", level: "info", message: "boot ok" }] : undefined));
  render(<TestHarness />);
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/system/metrics", {}));
  expect(screen.queryByText("boot ok")).toBeNull();
  expect(apiFetch.mock.calls.some((c) => c[0] === "/system/logs")).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: /System log/i }));
  expect(await screen.findByText("boot ok")).toBeInTheDocument();
  expect(apiFetch).toHaveBeenCalledWith("/system/logs", {});
});

test("status filter offers planned and review", async () => {
  render(<TestHarness />);
  const statusSelect = await screen.findByDisplayValue("Not closed") as HTMLSelectElement;
  const values = Array.from(statusSelect.options).map((o) => o.value);
  expect(values).toEqual(expect.arrayContaining(["planned", "review"]));
  fireEvent.change(statusSelect, { target: { value: "review" } });
  await waitFor(() => expect(tickets.list).toHaveBeenCalledWith(expect.objectContaining({ status: "review" })));
});

test("Board: every input, select and textarea has an accessible name", async () => {
  const { container } = render(<TestHarness />);
  await screen.findByDisplayValue("Not closed");
  const unnamed = Array.from(container.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>("input:not([type=hidden]):not([type=file]), select, textarea"))
    .filter((el) => !el.getAttribute("aria-label") && !Array.from(el.labels ?? []).some((l) => l.textContent?.trim()))
    .map((el) => el.outerHTML);
  expect(unnamed).toEqual([]);
});

test("search results respect the status filter", async () => {
  (tickets.search as any).mockResolvedValue({ tickets: [
    { id: "s1", projectId: "p1", title: "Match open", status: "open", priority: "normal", assigneeId: null },
    { id: "s2", projectId: "p1", title: "Match closed", status: "closed", priority: "normal", assigneeId: null },
  ], truncated: false });
  render(<TestHarness />);
  const statusSelect = await screen.findByDisplayValue("Not closed");
  fireEvent.change(statusSelect, { target: { value: "closed" } });
  fireEvent.change(screen.getByPlaceholderText("Filter by text"), { target: { value: "Match" } });
  await waitFor(() => expect(screen.getByText("Match closed")).toBeInTheDocument());
  expect(screen.queryByText("Match open")).toBeNull();
});

test("closed tickets are not listed as active", async () => {
  const all = [
    { id: "o1", projectId: "p1", title: "Open one", status: "open", priority: "normal", assigneeId: null },
    { id: "c1", projectId: "p1", title: "Closed one", status: "closed", priority: "normal", assigneeId: null },
  ];
  vi.mocked(tickets.list).mockImplementation((async (f: any) => all.filter((t) => !f?.status || t.status === f.status)) as any);
  render(<TestHarness />);
  await screen.findByText("Open one");
  expect(screen.queryByText("Closed one")).toBeNull();
  expect(screen.getAllByRole("row")).toHaveLength(2);

  // Choosing "closed" still shows closed tickets.
  fireEvent.change(screen.getByDisplayValue("Not closed"), { target: { value: "closed" } });
  await waitFor(() => expect(screen.getByText("Closed one")).toBeInTheDocument());
  expect(screen.queryByText("Open one")).toBeNull();

  // Back to "Not closed": closed tickets leave the list and the count again.
  fireEvent.change(screen.getByDisplayValue("Closed"), { target: { value: "" } });
  await waitFor(() => expect(screen.getByText("Open one")).toBeInTheDocument());
  expect(screen.queryByText("Closed one")).toBeNull();
  expect(screen.getAllByRole("row")).toHaveLength(2);

  // Search with no status also leaves closed tickets out.
  vi.mocked(tickets.search).mockResolvedValue({ tickets: [
    { ...all[0], title: "Search open" },
    { ...all[1], title: "Search closed" },
  ], truncated: false } as any);
  fireEvent.change(screen.getByPlaceholderText("Filter by text"), { target: { value: "search" } });
  await waitFor(() => expect(screen.getByText("Search open")).toBeInTheDocument());
  expect(screen.queryByText("Search closed")).toBeNull();
  expect(screen.getAllByRole("row")).toHaveLength(2);
});

test("a click on a stop of the board track filters the table, a second click clears it", async () => {
  const day = 86400_000, row = (id: string, title: string, status: string, age = 0) =>
    ({ id, projectId: "p1", title, status, priority: "normal", assigneeId: null, updatedAt: new Date(Date.now() - age).toISOString() });
  vi.mocked(tickets.list).mockImplementation((async (f: any) => [
    row("o", "Is open", "open"), row("p", "Is planned", "planned"), row("r", "Is in review", "review"),
    row("c", "Closed now", "closed"), row("d", "Closed long ago", "closed", 30 * day),
  ].filter((t) => !f?.status || t.status === f.status)) as any);
  render(<TestHarness />);
  await screen.findByText("Is open");
  expect(screen.getByText("1 waits for you")).toBeInTheDocument();
  expect(screen.getByText("1 promoted this week")).toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: /^Plan/ }));
  expect(screen.getByText("Is planned")).toBeInTheDocument();
  expect(screen.queryByText("Is in review")).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: /^Promote/ }));
  expect(screen.getByText("Closed now")).toBeInTheDocument();
  expect(screen.queryByText("Closed long ago")).toBeNull();
  expect(screen.queryByText("Is open")).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: /^Promote/ }));
  expect(screen.getByText("Is open")).toBeInTheDocument();
  expect(screen.queryByText("Closed now")).toBeNull();
});

test.each([
  [{ search: "loading" }, "fake-embedder, loading", "bg-outline-variant", null],
  // The first start downloads the model, and the folders are read after that.
  [{ search: "loading", watcher: { status: "stopped", indexed: 0 } }, "Waits for the search model", "bg-outline-variant", null],
  [{ search: "failed", searchError: "no disk space" }, "fake-embedder, not available", "bg-red-500", "no disk space"],
  [{}, "fake-embedder", "bg-green-500", null],
])("the Search model row with %j", async (extra, value, dot, title) => {
  apiFetch.mockImplementation((path: string) => Promise.resolve(path === "/system/status"
    ? { db: "ok", embedder: "fake-embedder", watcher: { status: "running", indexed: 1 }, activeRuns: 0, ...extra }
    : undefined));
  render(<TestHarness />);
  const cell = await screen.findByText(value);
  expect(cell.parentElement!.querySelector(".rounded-full")).toHaveClass(dot);
  expect(cell.getAttribute("title")).toBe(title);
});

test("a failed load is not shown as an empty board", async () => {
  vi.mocked(tickets.list).mockRejectedValue(new Error("down"));
  render(<TestHarness queryClient={new QueryClient({ defaultOptions: { queries: { retry: false } } })} />);
  expect(await screen.findByText("Failed to load tickets")).toBeInTheDocument();
  expect(screen.queryByText("No tickets yet")).toBeNull();
  expect(screen.queryByText("No tickets match")).toBeNull();
});

test("a loading board does not say it is empty", async () => {
  vi.mocked(tickets.list).mockReturnValue(new Promise(() => {}) as any);
  render(<TestHarness />);
  expect(await screen.findByText("Loading tickets")).toBeInTheDocument();
  expect(screen.queryByText("No tickets yet")).toBeNull();
});

test("the Project column is there only while no project is chosen, and its cell names the whole project", async () => {
  vi.mocked(tickets.list).mockResolvedValue([{ id: "t1", projectId: "p1", title: "First", status: "open", priority: "normal", assigneeId: null }] as any);
  render(<TestHarness />);
  await waitFor(() => expect(screen.getByText("First")).toBeInTheDocument());
  const projectCell = () => screen.queryAllByRole("cell").find((c) => c.textContent === "Existing Project");
  await waitFor(() => expect(projectCell()?.getAttribute("title")).toBe("Existing Project"));
  expect(screen.getByRole("columnheader", { name: "Project" })).toBeInTheDocument();

  fireEvent.click(screen.getAllByText("Existing Project")[0]);
  await waitFor(() => expect(screen.queryByRole("columnheader", { name: "Project" })).toBeNull());
  expect(projectCell()).toBeUndefined();
});

test("the empty row spans the Project column only while no project is chosen", async () => {
  vi.mocked(tickets.list).mockResolvedValue([]);
  render(<TestHarness />);
  expect(await screen.findByText("No tickets yet")).toHaveAttribute("colspan", "4");

  fireEvent.click(screen.getAllByText("Existing Project")[0]);
  await waitFor(() => expect(screen.getByText("No tickets yet")).toHaveAttribute("colspan", "3"));
});

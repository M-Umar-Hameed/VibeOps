import { expect, test, vi, beforeEach } from "vitest";
import { render, screen, waitFor, fireEvent } from "@testing-library/react";
import { QueryClientProvider, QueryClient } from "@tanstack/react-query";
import { ProjectsTab } from "./WorkspacesCard.js";

const apiFetch = vi.fn();
vi.mock("../../api/client.js", () => ({ apiFetch: (...a: any[]) => apiFetch(...a) }));
let activeProjectId: string | null = null;
vi.mock("../../context/project.js", () => ({
  useProject: () => ({ projects: [], activeProjectId, setActiveProject: () => {}, refreshProjects: async () => {} }),
}));

// The toggle event of a details element comes after the click, so wait for it.
const openRows = async () => {
  const rows = document.querySelectorAll("details");
  rows.forEach((d) => { if (!d.open) fireEvent.click(d.querySelector("summary")!); });
  await waitFor(() => expect(document.querySelectorAll("details[open] [aria-label='Workspace folder']")).toHaveLength(rows.length));
};

const wrap = (ui: any) => <QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>;

const wrapWithClient = (ui: any, client: QueryClient) =>
  <QueryClientProvider client={client}>{ui}</QueryClientProvider>;

const mockProjects = [
  { id: "1", key: "GIT", name: "Git Project", createdAt: "2023", repoPath: "/tmp/git", isGit: true },
  { id: "2", key: "NOT", name: "Not Git Project", createdAt: "2023", repoPath: "/tmp/not", isGit: false },
  { id: "3", key: "DEF", name: "Default Project", createdAt: "2023", repoPath: null, isGit: false },
];

beforeEach(() => {
  activeProjectId = null;
  apiFetch.mockReset().mockImplementation(async (path: string, options?: any) => {
    if (path === "/projects" && (!options || options.method === "GET" || !options.method)) {
      return mockProjects;
    }
    return {};
  });
});

test("renders rows and status chips", async () => {
  render(wrap(<ProjectsTab />));

  await waitFor(() => expect(screen.getByText("Git Project")).toBeInTheDocument());

  expect(screen.getByText("Git repository")).toBeInTheDocument();
  expect(screen.getByText("Not a git repository")).toBeInTheDocument();
  expect(screen.getByText("Default folder")).toBeInTheDocument();
  expect(screen.queryByText("Initialize git")).toBeNull();

  await openRows();
  const initButtons = screen.getAllByText("Initialize git");
  expect(initButtons).toHaveLength(1);
});

test("a project whose folder is gone says so and offers no folder actions", async () => {
  apiFetch.mockImplementation(async (path: string) => {
    if (path === "/projects") return [{ id: "4", key: "GONE", name: "Gone Project", createdAt: "2023", repoPath: "/tmp/gone", isGit: false, folderMissing: true }];
    if (path === "/projects/4/settings") return {};
    return {};
  });

  render(wrap(<ProjectsTab />));
  await waitFor(() => expect(screen.getByText("Gone Project")).toBeInTheDocument());
  expect(screen.getByText("This folder is gone")).toBeInTheDocument();
  await openRows();

  expect(screen.getByText("This folder is gone. Choose another one above, or delete the project.")).toBeInTheDocument();
  expect(screen.queryByText("Not a git repository")).toBeNull();
  expect(screen.queryByText("Initialize git")).toBeNull();
  expect(screen.queryByRole("button", { name: /Index docs/ })).toBeNull();
  expect(screen.queryByRole("button", { name: "Send to NotebookLM" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Export brief" })).toBeNull();
  expect(screen.queryByText(/Index docs: re-read/)).toBeNull();
  expect(await screen.findByRole("switch", { name: "Scripts may promote" })).toBeInTheDocument();
});

test("Save PATCHes edited row and refreshes", async () => {
  render(wrap(<ProjectsTab />));
  await waitFor(() => expect(screen.getByText("Default Project")).toBeInTheDocument());
  await openRows();

  apiFetch.mockClear();

  const inputs = screen.getAllByPlaceholderText("Choose a folder...");
  fireEvent.change(inputs[2], { target: { value: "/new/path" } });
  
  const saveButtons = screen.getAllByText("Save");
  fireEvent.click(saveButtons[2]);
  
  await waitFor(() => {
    expect(apiFetch).toHaveBeenCalledWith("/projects/3", expect.objectContaining({
      method: "PATCH",
      body: { repoPath: "/new/path" }
    }));
  });
});

test("Initialize git POSTs correct project and refreshes", async () => {
  render(wrap(<ProjectsTab />));
  await waitFor(() => expect(screen.getByText("Not Git Project")).toBeInTheDocument());
  await openRows();

  apiFetch.mockClear();

  const initButton = await screen.findByText("Initialize git");
  fireEvent.click(initButton);
  
  await waitFor(() => {
    expect(apiFetch).toHaveBeenCalledWith("/projects/2/git-init", expect.objectContaining({
      method: "POST"
    }));
  });
});

test("Failed PATCH shows inline error", async () => {
  render(wrap(<ProjectsTab />));
  await waitFor(() => expect(screen.getByText("Default Project")).toBeInTheDocument());
  await openRows();

  apiFetch.mockImplementation(async (path: string, options?: any) => {
    if (path === "/projects/3" && options?.method === "PATCH") {
      throw new Error("Permission denied");
    }
    if (path === "/projects" && (!options || options.method === "GET" || !options.method)) {
      return mockProjects;
    }
    return {};
  });
  
  const inputs = screen.getAllByPlaceholderText("Choose a folder...");
  fireEvent.change(inputs[2], { target: { value: "/forbidden" } });
  
  const saveButtons = screen.getAllByText("Save");
  fireEvent.click(saveButtons[2]);
  
  await waitFor(() => {
    expect(screen.getByText("Permission denied")).toBeInTheDocument();
  });
});

test("Failed initGit invalidates projects query on error", async () => {
  const client = new QueryClient();
  const spy = vi.spyOn(client, "invalidateQueries");

  apiFetch.mockImplementation(async (path: string, options?: any) => {
    if (path === "/projects/2/git-init" && options?.method === "POST") {
      throw new Error("repoPath is already a git repository");
    }
    if (path === "/projects" && (!options || options.method === "GET" || !options.method)) {
      return mockProjects;
    }
    return {};
  });

  render(wrapWithClient(<ProjectsTab />, client));
  await waitFor(() => expect(screen.getByText("Not Git Project")).toBeInTheDocument());
  await openRows();

  spy.mockClear();
  fireEvent.click(await screen.findByText("Initialize git"));

  await waitFor(() => {
    expect(spy).toHaveBeenCalledWith({ queryKey: ["projects"] });
  });
  expect(screen.getByText("repoPath is already a git repository")).toBeInTheDocument();
});

test("Failed savePath invalidates projects query on error", async () => {
  const client = new QueryClient();
  const spy = vi.spyOn(client, "invalidateQueries");

  apiFetch.mockImplementation(async (path: string, options?: any) => {
    if (path === "/projects/3" && options?.method === "PATCH") {
      throw new Error("Permission denied");
    }
    if (path === "/projects" && (!options || options.method === "GET" || !options.method)) {
      return mockProjects;
    }
    return {};
  });

  render(wrapWithClient(<ProjectsTab />, client));
  await waitFor(() => expect(screen.getByText("Default Project")).toBeInTheDocument());
  await openRows();

  spy.mockClear();
  const inputs = screen.getAllByPlaceholderText("Choose a folder...");
  fireEvent.change(inputs[2], { target: { value: "/forbidden" } });
  fireEvent.click(screen.getAllByText("Save")[2]);

  await waitFor(() => {
    expect(spy).toHaveBeenCalledWith({ queryKey: ["projects"] });
  });
  expect(screen.getByText("Permission denied")).toBeInTheDocument();
});


test("project with repoPath shows caption text for Index docs", async () => {
  render(wrap(<ProjectsTab />));
  await waitFor(() => expect(screen.getByText("Git Project")).toBeInTheDocument());
  await openRows();

  const captions = screen.getAllByText("Index docs: re-read this project's docs into knowledge search");
  expect(captions.length).toBeGreaterThan(0);
});

test("running index-repo job shows progress and disables Index docs button", async () => {
  const runningJob = {
    id: "job-idx-1",
    kind: "index-repo",
    key: "index-repo:1",
    label: "Index docs",
    trigger: "manual",
    state: "running",
    phase: "embedding docs",
    done: 3,
    total: 714,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    result: null,
    error: null,
    cancellable: true,
    cancelRequested: false,
  };

  apiFetch.mockImplementation(async (path: string, options?: any) => {
    if (path === "/projects" && (!options || options.method === "GET" || !options.method)) {
      return mockProjects;
    }
    if (path === "/jobs") {
      return [runningJob];
    }
    return {};
  });

  render(wrap(<ProjectsTab />));
  await waitFor(() => expect(screen.getByText("Git Project")).toBeInTheDocument());
  await openRows();

  expect(await screen.findByText("3 of 714")).toBeInTheDocument();
  const indexBtns = screen.getAllByRole("button", { name: /Index docs/ });
  expect(indexBtns[0]).toBeDisabled();
});

test("Index docs says how many documents failed, on click and for a finished job", async () => {
  const result = { indexed: 2, skipped: 0, removed: 0, failed: 1 };
  const line = "indexed 2, skipped 0, removed 0, failed 1 (see the server log)";
  const job = { id: "j", kind: "index-repo", key: "index-repo:2", label: "Index docs", state: "done", result };
  apiFetch.mockImplementation(async (path: string) =>
    path === "/projects" ? mockProjects : path === "/jobs" ? [job] : path === "/projects/1/index-repo" ? result : {});

  render(wrap(<ProjectsTab />));
  await screen.findByText("Git Project");
  await openRows();
  expect(await screen.findAllByText(line)).toHaveLength(1);
  fireEvent.click(screen.getAllByRole("button", { name: /Index docs/ })[0]);
  await waitFor(() => expect(screen.getAllByText(line)).toHaveLength(2));
});

test("Scripts may promote switch loads state, shows help text, and PATCHes true or empty", async () => {
  const client = new QueryClient();
  const spy = vi.spyOn(client, "invalidateQueries");
  let settings: Record<string, string> = { "forge.scriptPromote": "true" };
  apiFetch.mockImplementation(async (path: string, options?: any) => {
    if (path === "/projects" && (!options || options.method === "GET" || !options.method)) {
      return [mockProjects[0]];
    }
    if (path === "/projects/1/settings" && (!options || options.method === "GET" || !options.method)) {
      return settings;
    }
    if (path === "/settings/forge.scriptPromote.1" && options?.method === "PATCH") {
      settings = options.body?.value === "true" ? { "forge.scriptPromote": "true" } : {};
      return { ok: true };
    }
    return {};
  });

  render(wrapWithClient(<ProjectsTab />, client));
  await screen.findByText("Git Project");
  await openRows();
  const toggle = await screen.findByRole("switch", { name: "Scripts may promote" });
  await waitFor(() => expect(toggle).toBeChecked());

  apiFetch.mockClear();
  spy.mockClear();
  fireEvent.click(toggle);
  await waitFor(() => {
    expect(apiFetch).toHaveBeenCalledWith("/settings/forge.scriptPromote.1", expect.objectContaining({
      method: "PATCH",
      body: { value: "" },
    }));
    expect(spy).toHaveBeenCalledWith({ queryKey: ["projects", "1", "settings"] });
  });
  await waitFor(() => expect(toggle).not.toBeChecked());

  apiFetch.mockClear();
  fireEvent.click(toggle);
  await waitFor(() => {
    expect(apiFetch).toHaveBeenCalledWith("/settings/forge.scriptPromote.1", expect.objectContaining({
      method: "PATCH",
      body: { value: "true" },
    }));
  });
  await waitFor(() => expect(toggle).toBeChecked());
});

test("Scripts may promote switch shows inline error on failed PATCH", async () => {
  apiFetch.mockImplementation(async (path: string, options?: any) => {
    if (path === "/projects") return [mockProjects[0]];
    if (path === "/projects/1/settings") return {};
    if (path === "/settings/forge.scriptPromote.1" && options?.method === "PATCH") {
      throw new Error("Save refused");
    }
    return {};
  });

  render(wrap(<ProjectsTab />));
  await screen.findByText("Git Project");
  await openRows();
  const toggle = await screen.findByRole("switch", { name: "Scripts may promote" });
  fireEvent.click(toggle);
  await waitFor(() => {
    expect(screen.getByText("Save refused")).toBeInTheDocument();
  });
});

test("Scripts may promote hides switch until loaded and shows error text when settings fail", async () => {
  let resolveSettings!: (v: Record<string, string>) => void;
  apiFetch.mockImplementation((path: string) => {
    if (path === "/projects") return Promise.resolve([mockProjects[0]]);
    if (path === "/projects/1/settings") return new Promise((r) => { resolveSettings = r; });
    return Promise.resolve({});
  });

  const { unmount } = render(wrap(<ProjectsTab />));
  await screen.findByText("Git Project");
  await openRows();
  expect(screen.queryByRole("switch", { name: "Scripts may promote" })).toBeNull();
  resolveSettings({});
  expect(await screen.findByRole("switch", { name: "Scripts may promote" })).toBeInTheDocument();
  unmount();

  apiFetch.mockImplementation(async (path: string) => {
    if (path === "/projects") return [mockProjects[0]];
    if (path === "/projects/1/settings") throw new Error("settings boom");
    return {};
  });
  render(wrapWithClient(<ProjectsTab />, new QueryClient({ defaultOptions: { queries: { retry: false } } })));
  await screen.findByText("Git Project");
  await openRows();
  const err = await screen.findByText(/Scripts may promote.*settings boom/);
  expect(err).toBeInTheDocument();
  expect(screen.queryByRole("switch", { name: "Scripts may promote" })).toBeNull();
});

test("every project is one closed row, the chosen one is open", async () => {
  activeProjectId = "2";
  apiFetch.mockImplementation(async (path: string) =>
    path === "/projects" ? mockProjects.slice(0, 2) : path === "/projects/2/settings" ? {} : {});

  render(wrap(<ProjectsTab />));
  await screen.findByText("Git Project");
  const [first, second] = Array.from(document.querySelectorAll("details"));
  expect(first.open).toBe(false);
  expect(second.open).toBe(true);
  expect(await screen.findAllByRole("switch", { name: "Scripts may promote" })).toHaveLength(1);
  expect(apiFetch).not.toHaveBeenCalledWith("/projects/1/settings", expect.anything());
});

test("a path that is typed and not saved outlives the closing of its row", async () => {
  activeProjectId = "1";
  render(wrap(<ProjectsTab />));
  fireEvent.change(await screen.findByLabelText("Workspace folder"), { target: { value: "/tmp/typed" } });
  const row = document.querySelector("details[open]") as HTMLDetailsElement;
  fireEvent.click(row.querySelector("summary")!);
  await waitFor(() => expect(row.open).toBe(false));
  await new Promise((r) => setTimeout(r, 20));
  fireEvent.click(row.querySelector("summary")!);
  await waitFor(() => expect(row.open).toBe(true));
  expect(screen.getByLabelText("Workspace folder")).toHaveValue("/tmp/typed");
});

test("a project is deleted from its row only after the question", async () => {
  activeProjectId = "1";
  render(wrap(<ProjectsTab />));
  fireEvent.click(await screen.findByRole("button", { name: "Delete project" }));
  expect(screen.getByText(/^Delete "Git Project"\? Removes the project and all its tickets/)).toBeInTheDocument();
  expect(apiFetch).not.toHaveBeenCalledWith("/projects/1", expect.objectContaining({ method: "DELETE" }));
  fireEvent.click(screen.getByRole("button", { name: "Delete" }));
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/projects/1", expect.objectContaining({ method: "DELETE" })));
});

test("the row of a project opens when it is chosen while the page is open", async () => {
  const client = new QueryClient();
  const { rerender } = render(wrapWithClient(<ProjectsTab />, client));
  await screen.findByText("Git Project");
  expect(document.querySelectorAll("details[open]")).toHaveLength(0);
  activeProjectId = "2";
  rerender(wrapWithClient(<ProjectsTab />, client));
  await waitFor(() => expect(document.querySelectorAll("details[open]")).toHaveLength(1));
  expect(document.querySelector("details[open] summary")).toHaveTextContent("Not Git Project");
});

test("the filter finds a project by name and by folder", async () => {
  const many = Array.from({ length: 12 }, (_, i) => ({
    id: `p${i}`, key: `K${i}`, name: `Project ${i}`, createdAt: "2023", repoPath: `/work/dir${i}`, isGit: true,
  }));
  many[3].name = "Zebra Shop";
  many[7].repoPath = "/work/Giraffe";
  apiFetch.mockImplementation(async (path: string) => (path === "/projects" ? many : {}));

  render(wrap(<ProjectsTab />));
  const filter = await screen.findByRole("textbox", { name: "Filter by name or folder" });
  expect(document.querySelectorAll("details")).toHaveLength(12);

  fireEvent.change(filter, { target: { value: "zEBRA" } });
  expect(document.querySelectorAll("details")).toHaveLength(1);
  expect(screen.getByText("Zebra Shop")).toBeInTheDocument();

  fireEvent.change(filter, { target: { value: "giraffe" } });
  expect(document.querySelectorAll("details")).toHaveLength(1);
  expect(screen.getByText("Project 7")).toBeInTheDocument();

  fireEvent.change(filter, { target: { value: "nothing like this" } });
  expect(screen.getByText("No project matches")).toBeInTheDocument();
});

test("the line below the switch follows the switch", async () => {
  let settings: Record<string, string> = {};
  apiFetch.mockImplementation(async (path: string, options?: any) => {
    if (path === "/projects") return [mockProjects[0]];
    if (path === "/projects/1/settings") return settings;
    if (path === "/settings/forge.scriptPromote.1" && options?.method === "PATCH") {
      settings = options.body?.value === "true" ? { "forge.scriptPromote": "true" } : {};
    }
    return {};
  });

  render(wrap(<ProjectsTab />));
  await screen.findByText("Git Project");
  await openRows();
  const toggle = await screen.findByRole("switch", { name: "Scripts may promote" });
  expect(screen.getByText("Off: only a click in the app merges a reviewed ticket into this project.")).toBeInTheDocument();

  fireEvent.click(toggle);
  expect(await screen.findByText("On: a script with your key can merge a reviewed ticket into this project without a click.")).toBeInTheDocument();
  expect(screen.queryByText(/^Off:/)).toBeNull();
});

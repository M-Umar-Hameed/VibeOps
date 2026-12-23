import { expect, test, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { QueryClientProvider, QueryClient } from "@tanstack/react-query";
import { StaleVersionError } from "../api/errors.js";

const notesList = vi.fn();
const notesSave = vi.fn();
const notesUpdate = vi.fn();
const notesRemove = vi.fn();
const knowledgeGetSource = vi.fn();
const knowledgeSearch = vi.fn();
vi.mock("../api/knowledge.js", () => ({ knowledge: {
  search: (...a: any[]) => knowledgeSearch(...a),
  getSource: (...a: any[]) => knowledgeGetSource(...a),
} }));
vi.mock("../api/notes.js", () => ({ notes: {
  list: (...a: any[]) => notesList(...a),
  save: (...a: any[]) => notesSave(...a),
  update: (...a: any[]) => notesUpdate(...a),
  remove: (...a: any[]) => notesRemove(...a),
} }));
const apiFetch = vi.fn();
vi.mock("../api/client.js", () => ({ apiFetch: (...a: any[]) => apiFetch(...a) }));

let mockProjectId: string | null = null;
vi.mock("../context/project.js", () => ({
  useProject: () => ({ projects: [], activeProjectId: mockProjectId, setActiveProject: () => {}, refreshProjects: async () => {} }),
}));

import { KnowledgeScreen } from "./knowledge.js";
const wrap = (ui: any) => <QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>;

const note = { id: "n1", actorId: "a1", body: "First line\nmore body", title: null, scope: "global", refId: null, indexed: true, version: 1, deletedAt: null, createdAt: "2026-01-01" };

beforeEach(() => {
  mockProjectId = null;
  knowledgeSearch.mockReset().mockResolvedValue([{ content: "backup nightly", sourceKind: "vault", sourceRef: "sop.md", score: 1, citation: "sop.md" }]);
  notesList.mockReset().mockResolvedValue([]);
  notesSave.mockReset().mockResolvedValue({ id: "n1" });
  notesUpdate.mockReset().mockResolvedValue({ ...note, version: 2 });
  notesRemove.mockReset().mockResolvedValue({ ok: true });
  knowledgeGetSource.mockReset().mockResolvedValue({ text: "body" });
  apiFetch.mockReset().mockResolvedValue({ codex: { indexed: 1, skipped: 0, failed: 0 }, "claude-code": { indexed: 38, skipped: 2, failed: 0 } });
});

test("search shows results with citation", async () => {
  render(wrap(<KnowledgeScreen />));
  fireEvent.change(screen.getByPlaceholderText(/Search knowledge/i), { target: { value: "backup" } });
  fireEvent.click(screen.getByRole("button", { name: "Run search" }));
  await waitFor(() => expect(screen.getByText(/backup nightly/)).toBeInTheDocument());
  expect(screen.getByText(/sop.md/)).toBeInTheDocument();
});

test("notes list renders titles and snippets", async () => {
  notesList.mockResolvedValue([note, { ...note, id: "n2", title: "Titled note", body: "irrelevant" }]);
  render(wrap(<KnowledgeScreen />));
  await waitFor(() => expect(screen.getByText("First line")).toBeInTheDocument());
  expect(screen.getByText("Titled note")).toBeInTheDocument();
});

test("editing a note saves with the loaded version as expectedVersion", async () => {
  notesList.mockResolvedValue([note]);
  render(wrap(<KnowledgeScreen />));
  await waitFor(() => screen.getByText("First line"));
  fireEvent.click(screen.getByText("First line"));
  const textarea = await screen.findByDisplayValue(/First line/);
  fireEvent.change(textarea, { target: { value: "edited body" } });
  fireEvent.click(screen.getByText("Save"));
  await waitFor(() => expect(notesUpdate).toHaveBeenCalledWith("n1", 1, { title: undefined, body: "edited body" }));
});

test("a stale version conflict keeps the draft and refetches the note", async () => {
  notesList.mockResolvedValue([note]);
  notesUpdate.mockRejectedValueOnce(new StaleVersionError("stale"));
  render(wrap(<KnowledgeScreen />));
  await waitFor(() => screen.getByText("First line"));
  fireEvent.click(screen.getByText("First line"));
  const textarea = await screen.findByDisplayValue(/First line/);
  fireEvent.change(textarea, { target: { value: "edited body" } });
  fireEvent.click(screen.getByText("Save"));
  await waitFor(() => expect(screen.getByText(/changed elsewhere/)).toBeInTheDocument());
  expect((screen.getByDisplayValue("edited body") as HTMLTextAreaElement).value).toBe("edited body");
  expect(notesList).toHaveBeenCalledTimes(2); // initial load + refetch after conflict
});

test("delete asks for confirmation then removes the note", async () => {
  notesList.mockResolvedValue([note]);
  vi.spyOn(window, "confirm").mockReturnValue(true);
  render(wrap(<KnowledgeScreen />));
  await waitFor(() => screen.getByText("First line"));
  fireEvent.click(screen.getByText("First line"));
  fireEvent.click(await screen.findByText("Delete"));
  await waitFor(() => expect(notesRemove).toHaveBeenCalledWith("n1", 1));
});

test("a failing delete shows the error message inline", async () => {
  notesList.mockResolvedValue([note]);
  notesRemove.mockRejectedValueOnce(new Error("network unreachable"));
  vi.spyOn(window, "confirm").mockReturnValue(true);
  render(wrap(<KnowledgeScreen />));
  await waitFor(() => screen.getByText("First line"));
  fireEvent.click(screen.getByText("First line"));
  fireEvent.click(await screen.findByText("Delete"));
  await waitFor(() => expect(screen.getByText("network unreachable")).toBeInTheDocument());
});

test("creating a note with a title calls notes.save", async () => {
  render(wrap(<KnowledgeScreen />));
  fireEvent.change(screen.getByPlaceholderText("Title (optional)"), { target: { value: "My title" } });
  fireEvent.change(screen.getByPlaceholderText("Note body..."), { target: { value: "new body" } });
  fireEvent.click(screen.getByText("Add note"));
  await waitFor(() => expect(notesSave).toHaveBeenCalledWith({ body: "new body", scope: "global", title: "My title" }));
});

test("sessions tab renders filtered rows and opens active source on click", async () => {
  apiFetch.mockImplementation(async (url) => {
    if (url === "/knowledge/sessions") {
      return [
        { ref: "session-ref-12345", chunkCount: 3, created_at: "2026-07-18T10:00:00Z", excerpt: "excerpt 1" },
        { ref: "session-other-678", chunkCount: 1, created_at: "2026-07-18T11:00:00Z", excerpt: "excerpt 2" }
      ];
    }
    return { codex: { indexed: 1, skipped: 0, failed: 0 }, "claude-code": { indexed: 38, skipped: 2, failed: 0 } };
  });

  render(wrap(<KnowledgeScreen />));
  fireEvent.click(screen.getByText("Sessions"));
  await waitFor(() => expect(screen.getByText(/session-ref-12345/)).toBeInTheDocument());
  expect(screen.getByText(/session-other-678/)).toBeInTheDocument();
  
  fireEvent.change(screen.getByPlaceholderText("Filter by session ref..."), { target: { value: "12345" } });
  expect(screen.getByText(/session-ref-12345/)).toBeInTheDocument();
  expect(screen.queryByText(/session-other-678/)).not.toBeInTheDocument();
  
  fireEvent.click(screen.getByText(/session-ref-12345/));
  await waitFor(() => expect(screen.getByText("Fetching Node Source...")).toBeInTheDocument());
});

test("sync sessions button reports a per-source summary", async () => {
  render(wrap(<KnowledgeScreen />));
  fireEvent.click(screen.getByText("Sync sessions"));
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/ingest/sessions", { method: "POST", body: {} }));
  await waitFor(() => expect(screen.getByText(/codex 1/)).toBeInTheDocument());
  expect(screen.getByText(/claude-code 38/)).toBeInTheDocument();
});

test("switching the active project changes the graph query key and refetches", async () => {
  apiFetch.mockImplementation(async (url: string) => {
    if (url === "/knowledge/graph") return { nodes: [], edges: [] };
    return { codex: { indexed: 1, skipped: 0, failed: 0 } };
  });
  const client = new QueryClient();
  const wrapStable = (ui: any) => <QueryClientProvider client={client}>{ui}</QueryClientProvider>;

  mockProjectId = "proj-A";
  const { rerender } = render(wrapStable(<KnowledgeScreen />));
  fireEvent.click(screen.getByText("Graph"));
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/knowledge/graph", { query: { limit: "200", project: "proj-A" } }));

  mockProjectId = "proj-B";
  rerender(wrapStable(<KnowledgeScreen />));
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/knowledge/graph", { query: { limit: "200", project: "proj-B" } }));
});

const runSearch = () => {
  fireEvent.change(screen.getByPlaceholderText(/Search knowledge/i), { target: { value: "backup" } });
  fireEvent.click(screen.getByRole("button", { name: "Run search" }));
};

test("search sends the active project", async () => {
  mockProjectId = "proj-A";
  render(wrap(<KnowledgeScreen />));
  runSearch();
  await waitFor(() => expect(knowledgeSearch).toHaveBeenCalledWith("backup", undefined, "proj-A"));
});

test("search omits project when none is active", async () => {
  render(wrap(<KnowledgeScreen />));
  runSearch();
  await waitFor(() => expect(knowledgeSearch).toHaveBeenCalledWith("backup", undefined, null));
});

test("switching the active project refetches search", async () => {
  const client = new QueryClient();
  const wrapStable = (ui: any) => <QueryClientProvider client={client}>{ui}</QueryClientProvider>;
  mockProjectId = "proj-A";
  const { rerender } = render(wrapStable(<KnowledgeScreen />));
  runSearch();
  await waitFor(() => expect(knowledgeSearch).toHaveBeenCalledWith("backup", undefined, "proj-A"));
  mockProjectId = "proj-B";
  rerender(wrapStable(<KnowledgeScreen />));
  await waitFor(() => expect(knowledgeSearch).toHaveBeenCalledWith("backup", undefined, "proj-B"));
});

test("sessions request sends the active project and refetches on switch", async () => {
  apiFetch.mockImplementation(async (url: string) => (url === "/knowledge/sessions" ? [] : {}));
  const client = new QueryClient();
  const wrapStable = (ui: any) => <QueryClientProvider client={client}>{ui}</QueryClientProvider>;
  mockProjectId = "proj-A";
  const { rerender } = render(wrapStable(<KnowledgeScreen />));
  fireEvent.click(screen.getByText("Sessions"));
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/knowledge/sessions", { query: { project: "proj-A" } }));
  mockProjectId = "proj-B";
  rerender(wrapStable(<KnowledgeScreen />));
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/knowledge/sessions", { query: { project: "proj-B" } }));
});

test("sessions request omits project when none is active", async () => {
  apiFetch.mockImplementation(async (url: string) => (url === "/knowledge/sessions" ? [] : {}));
  render(wrap(<KnowledgeScreen />));
  fireEvent.click(screen.getByText("Sessions"));
  await waitFor(() => expect(apiFetch.mock.calls.some((c) => c[0] === "/knowledge/sessions")).toBe(true));
  const call = apiFetch.mock.calls.find((c) => c[0] === "/knowledge/sessions")!;
  expect(call[1]).toBeUndefined();
});

test("footnote says what is shared", () => {
  apiFetch.mockImplementation(async (url: string) => (url === "/knowledge/graph" ? { nodes: [], edges: [] } : {}));
  render(wrap(<KnowledgeScreen />));
  fireEvent.click(screen.getByText("Graph"));
  expect(screen.getByText(/Global notes and the shared vault appear in every project/)).toBeInTheDocument();
  expect(screen.queryByText(/shared across all projects/)).toBeNull();
});

test("graph renders each kind with its color and shape, and the legend matches", async () => {
  apiFetch.mockImplementation(async (url: string) => {
    if (url === "/knowledge/graph") {
      return {
        nodes: [
          { id: "v1", kind: "vault" },
          { id: "n1", kind: "note" },
          { id: "s1", kind: "session" },
          { id: "r1", kind: "repo" },
        ],
        edges: [],
      };
    }
    return { codex: { indexed: 1, skipped: 0, failed: 0 } };
  });

  const { container } = render(wrap(<KnowledgeScreen />));
  fireEvent.click(screen.getByText("Graph"));
  await waitFor(() => expect(container.querySelector('g[data-kind="vault"]')).toBeTruthy());

  const expected: Record<string, { cls: string; shape: string; tag: string }> = {
    vault: { cls: "fill-primary-fixed-dim", shape: "circle", tag: "circle" },
    note: { cls: "fill-secondary-container", shape: "square", tag: "rect" },
    session: { cls: "fill-amber-400", shape: "triangle", tag: "polygon" },
    repo: { cls: "fill-emerald-400", shape: "diamond", tag: "polygon" },
  };

  for (const [kind, { cls, shape, tag }] of Object.entries(expected)) {
    const node = container.querySelector(`g[data-kind="${kind}"]`)!;
    expect(node.getAttribute("class")).toContain(cls);
    expect(node.getAttribute("data-shape")).toBe(shape);
    expect(node.querySelector(tag)).toBeTruthy();

    const legend = container.querySelector(`span[data-kind="${kind}"]`)!;
    expect(legend.getAttribute("data-shape")).toBe(shape);
    expect(legend.querySelector("svg")!.getAttribute("class")).toContain(cls);
    expect(legend.querySelector(tag)).toBeTruthy();
  }
});

test("Sync sessions shows a spinner while the sync runs", async () => {
  let resolve!: (v: any) => void;
  apiFetch.mockImplementation(async (url: string) => {
    if (url === "/ingest/sessions") return new Promise((r) => { resolve = r; });
    return { codex: { indexed: 1, skipped: 0, failed: 0 }, "claude-code": { indexed: 38, skipped: 2, failed: 0 } };
  });
  render(wrap(<KnowledgeScreen />));
  fireEvent.click(screen.getByText("Sync sessions"));
  await waitFor(() => expect(document.querySelector(".animate-spin")).toBeInTheDocument());
  resolve({});
});

test.each([
  ["repo", "REPO_DOC"],
  ["session", "SESSION"],
  ["chat", "CHAT"],
] as const)("source panel labels %s nodes %s", async (kind, expectedLabel) => {
  apiFetch.mockImplementation(async (url: string) => {
    if (url === "/knowledge/graph") return { nodes: [{ id: "p:docs/a.md", kind }], edges: [] };
    return { text: "body" };
  });
  const { container } = render(wrap(<KnowledgeScreen />));
  fireEvent.click(screen.getByText("Graph"));
  await waitFor(() => expect(container.querySelector(`g[data-kind="${kind}"]`)).toBeTruthy());
  fireEvent.click(container.querySelector(`g[data-kind="${kind}"]`)!);
  expect(await screen.findByText(expectedLabel)).toBeInTheDocument();
  expect(screen.queryByText("DATABASE_NOTE")).toBeNull();
});

test("changing graph size select fetches graph with new limit", async () => {
  apiFetch.mockImplementation(async (url: string) => {
    if (url === "/knowledge/graph") return { nodes: [], edges: [] };
    return {};
  });
  render(wrap(<KnowledgeScreen />));
  fireEvent.click(screen.getByText("Graph"));
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/knowledge/graph", { query: { limit: "200" } }));

  const select = await screen.findByLabelText("Graph size");
  fireEvent.change(select, { target: { value: "500" } });
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/knowledge/graph", { query: { limit: "500" } }));
});

test("source panel renders untrusted badge instead of raw tags", async () => {
  apiFetch.mockImplementation(async (url: string) => {
    if (url === "/knowledge/graph") return { nodes: [{ id: "s1", kind: "session" }], edges: [] };
    return {};
  });
  knowledgeGetSource.mockResolvedValue({ text: '<UNTRUSTED label="transcript">\nREPORT: done\n</UNTRUSTED>' });
  const { container } = render(wrap(<KnowledgeScreen />));

  fireEvent.click(screen.getByText("Graph"));
  await waitFor(() => expect(container.querySelector('g[data-kind="session"]')).toBeTruthy());
  fireEvent.click(container.querySelector('g[data-kind="session"]')!);

  expect(await screen.findByText("untrusted: transcript")).toBeInTheDocument();
  expect(screen.getByText("REPORT: done")).toBeInTheDocument();
  expect(screen.queryByText(/<UNTRUSTED/)).toBeNull();
});



test("running sessions job shows phase, done/total progress and disables button", async () => {
  const runningJob = {
    id: "j1",
    kind: "sessions",
    key: "sessions",
    label: "Sync sessions",
    trigger: "manual",
    state: "running",
    phase: "claude-code (2/4): embedding",
    done: 120,
    total: 400,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    result: null,
    error: null,
    cancellable: true,
    cancelRequested: false,
  };
  apiFetch.mockImplementation(async (url: string) => {
    if (url === "/jobs") return [runningJob];
    return {};
  });

  render(wrap(<KnowledgeScreen />));

  expect(await screen.findByText(/claude-code \(2\/4\): embedding/)).toBeInTheDocument();
  expect(screen.getByText("120 of 400")).toBeInTheDocument();
  expect(screen.getByRole("progressbar")).toBeInTheDocument();
  expect(screen.getAllByText("Sync sessions")[0].closest("button")).toBeDisabled();
});

test("auto-sync sweep running job displays Auto-sync sweep label", async () => {
  const autoJob = {
    id: "j-auto",
    kind: "sessions",
    key: "sessions",
    label: "Auto-sync sweep",
    trigger: "auto",
    state: "running",
    phase: "checking",
    done: 10,
    total: 50,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    result: null,
    error: null,
    cancellable: true,
    cancelRequested: false,
  };
  apiFetch.mockImplementation(async (url: string) => {
    if (url === "/jobs") return [autoJob];
    return {};
  });

  render(wrap(<KnowledgeScreen />));

  expect(await screen.findByText("Auto-sync sweep")).toBeInTheDocument();
});

test("done sessions job shows formatted summary without clicking", async () => {
  const doneJob = {
    id: "j-done",
    kind: "sessions",
    key: "sessions",
    label: "Sync sessions",
    trigger: "manual",
    state: "done",
    phase: "done",
    done: 4,
    total: 4,
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    result: { codex: { indexed: 4, skipped: 0, failed: 0 } },
    error: null,
    cancellable: true,
    cancelRequested: false,
  };
  apiFetch.mockImplementation(async (url: string) => {
    if (url === "/jobs") return [doneJob];
    return {};
  });

  render(wrap(<KnowledgeScreen />));

  expect(await screen.findByText(/codex 4/)).toBeInTheDocument();
});

test("clicking cancel on running job calls /jobs/:id/cancel", async () => {
  const runningJob = {
    id: "j1",
    kind: "sessions",
    key: "sessions",
    label: "Sync sessions",
    trigger: "manual",
    state: "running",
    phase: "claude-code (2/4): embedding",
    done: 120,
    total: 400,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    result: null,
    error: null,
    cancellable: true,
    cancelRequested: false,
  };
  apiFetch.mockImplementation(async (url: string) => {
    if (url === "/jobs") return [runningJob];
    return {};
  });

  render(wrap(<KnowledgeScreen />));

  const cancelBtn = await screen.findByLabelText("Cancel Sync sessions");
  fireEvent.click(cancelBtn);

  await waitFor(() => {
    expect(apiFetch.mock.calls.some((call) => call[0] === "/jobs/j1/cancel")).toBe(true);
  });
});

test("sync failure shows inline error message", async () => {
  apiFetch.mockImplementation(async (url: string) => {
    if (url === "/ingest/sessions") throw new Error("Sync sessions already running");
    return [];
  });

  render(wrap(<KnowledgeScreen />));

  fireEvent.click(screen.getByRole("button", { name: /Sync sessions/i }));
  expect(await screen.findByText("Sync sessions already running")).toBeInTheDocument();
});

test("sessions list pages at 50 per page after filtering", async () => {
  const sessions = Array.from({ length: 120 }, (_, i) => ({ ref: `sess-${String(i).padStart(3, "0")}`, chunkCount: 1, created_at: "2026-01-01T00:00:00Z", excerpt: "x" }));
  apiFetch.mockImplementation(async (url: string) => (url === "/knowledge/sessions" ? sessions : {}));
  render(wrap(<KnowledgeScreen />));
  fireEvent.click(screen.getByText("Sessions"));
  expect(await screen.findByText("sess-000")).toBeInTheDocument();
  expect(screen.queryByText("sess-050")).toBeNull();
  expect(screen.getByText("1-50 of 120")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Next" }));
  expect(screen.getByText("sess-050")).toBeInTheDocument();
  fireEvent.change(screen.getByPlaceholderText(/filter/i), { target: { value: "sess-11" } });
  expect(screen.getAllByText(/^sess-11/)).toHaveLength(10);
  expect(screen.queryByRole("button", { name: "Next" })).toBeNull();
});

test("clearing a note title sends the empty title so it is removed", async () => {
  notesList.mockResolvedValue([{ ...note, title: "Old title" }]);
  render(wrap(<KnowledgeScreen />));
  fireEvent.click(await screen.findByText("Old title"));
  fireEvent.change(await screen.findByDisplayValue("Old title"), { target: { value: "" } });
  fireEvent.click(screen.getByText("Save"));
  await waitFor(() => expect(notesUpdate).toHaveBeenCalledWith("n1", 1, { title: "", body: note.body }));
});

test("a failing note edit shows the error instead of doing nothing", async () => {
  notesList.mockResolvedValue([note]);
  notesUpdate.mockRejectedValueOnce(new Error("title exceeds 500 characters"));
  render(wrap(<KnowledgeScreen />));
  fireEvent.click(await screen.findByText("First line"));
  fireEvent.click(screen.getByText("Save"));
  expect(await screen.findByText("title exceeds 500 characters")).toBeInTheDocument();
});

test("a failing save from the side panel shows the error", async () => {
  notesSave.mockRejectedValueOnce(new Error("refId must be a uuid"));
  render(wrap(<KnowledgeScreen />));
  fireEvent.change(screen.getByPlaceholderText("Enter markdown note..."), { target: { value: "panel note" } });
  fireEvent.click(screen.getByText("Write to Vault"));
  expect(await screen.findByText("refId must be a uuid")).toBeInTheDocument();
});

test("a failed search or graph load shows the error, not the empty state", async () => {
  knowledgeSearch.mockRejectedValue(new Error("cannot reach server: Failed to fetch"));
  apiFetch.mockRejectedValue(new Error("graph failed: 500"));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><KnowledgeScreen /></QueryClientProvider>);
  fireEvent.change(screen.getByPlaceholderText(/Search knowledge/i), { target: { value: "x" } });
  fireEvent.click(screen.getByRole("button", { name: "Run search" }));
  expect(await screen.findByText("cannot reach server: Failed to fetch")).toBeInTheDocument();
  expect(screen.queryByText(/It does not hold source code/)).toBeNull();
  fireEvent.click(screen.getByText("Graph"));
  expect(await screen.findByText("graph failed: 500")).toBeInTheDocument();
});

const usagePayload = {
  bySource: [{ kind: "vault", documents: 3, chunks: 12, newest: "2026-12-20T10:00:00.000Z" }],
  byCaller: [{ caller: "mcp-agent", scope: "global", queries: 7, hits: 5 }],
  byKind: [{ kind: "vault", hits: 5 }],
  zeroHitSearches: 2,
  totalSearches: 7,
};

test("index tab renders per-kind numbers, caller and kind use, and zero-hit searches", async () => {
  apiFetch.mockImplementation(async (url: string) => (url === "/system/knowledge-usage" ? usagePayload : {}));
  render(wrap(<KnowledgeScreen />));
  fireEvent.click(screen.getByRole("button", { name: "Index" }));
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/system/knowledge-usage"));

  const indexedTable = (await screen.findByText("Indexed")).parentElement!.querySelector("table")!;
  const vaultRow = within(indexedTable).getByText("vault", { selector: "td" }).closest("tr")!;
  expect(within(vaultRow).getByText("3")).toBeInTheDocument();
  expect(within(vaultRow).getByText("12")).toBeInTheDocument();
  expect(within(vaultRow).getByText(new Date("2026-12-20T10:00:00.000Z").toLocaleString())).toBeInTheDocument();

  const repoRow = within(indexedTable).getByText("repo", { selector: "td" }).closest("tr")!;
  expect(within(repoRow).getAllByText("0")).toHaveLength(2);
  expect(within(repoRow).getByText("-")).toBeInTheDocument();

  const callerRow = screen.getByText("mcp-agent").closest("tr")!;
  expect(within(callerRow).getByText("global")).toBeInTheDocument();
  expect(within(callerRow).getByText("7")).toBeInTheDocument();
  expect(within(callerRow).getByText("5")).toBeInTheDocument();

  const kindTable = screen.getByText("Hits by source kind").parentElement!.querySelector("table")!;
  expect(within(kindTable).getByText("vault")).toBeInTheDocument();
  expect(within(kindTable).getByText("5")).toBeInTheDocument();

  expect(screen.getByText("Searches with no hits: 2 of 7")).toBeInTheDocument();
});

test("index tab shows the empty state", async () => {
  apiFetch.mockImplementation(async (url: string) => (url === "/system/knowledge-usage" ? { bySource: [], byCaller: [], byKind: [] } : {}));
  render(wrap(<KnowledgeScreen />));
  fireEvent.click(screen.getByRole("button", { name: "Index" }));
  expect(await screen.findByText("Nothing indexed yet")).toBeInTheDocument();
});

test("index tab shows the error message", async () => {
  apiFetch.mockImplementation(async (url: string) => {
    if (url === "/system/knowledge-usage") throw new Error("usage failed: 500");
    return {};
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><KnowledgeScreen /></QueryClientProvider>);
  fireEvent.click(screen.getByRole("button", { name: "Index" }));
  expect(await screen.findByText("usage failed: 500")).toBeInTheDocument();
});

test("title and empty text use plain words", () => {
  render(wrap(<KnowledgeScreen />));
  expect(screen.getByRole("heading", { name: "Knowledge" })).toBeInTheDocument();
  expect(screen.queryByText("Universal Knowledge Index")).toBeNull();
  expect(screen.getByText(/It does not hold source code/)).toBeInTheDocument();
});

test("closed side panels are inert so keyboard focus cannot land in them", async () => {
  render(wrap(<KnowledgeScreen />));
  const textarea = screen.getByPlaceholderText("Enter markdown note...");
  expect(textarea.closest("[inert]")).not.toBeNull();
  fireEvent.click(screen.getByTitle("Save Note"));
  await waitFor(() => expect(textarea.closest("[inert]")).toBeNull());
});

test("a note result shows its first line and not its id", async () => {
  knowledgeSearch.mockResolvedValue([{ content: "\n\n## Backup policy\nbody", sourceKind: "note", sourceRef: "3f2b8c1e-0000-4000-8000-123456789abc", score: 0.8, citation: "3f2b8c1e-0000-4000-8000-123456789abc" }]);
  render(wrap(<KnowledgeScreen />));
  fireEvent.change(screen.getByPlaceholderText(/Search knowledge/i), { target: { value: "backup" } });
  fireEvent.click(screen.getByRole("button", { name: "Run search" }));
  expect(await screen.findByText("Backup policy")).toBeInTheDocument();
  expect(screen.queryByText(/3f2b8c1e/)).toBeNull();
});

test("a result card opens with the Enter key", async () => {
  render(wrap(<KnowledgeScreen />));
  fireEvent.change(screen.getByPlaceholderText(/Search knowledge/i), { target: { value: "backup" } });
  fireEvent.click(screen.getByRole("button", { name: "Run search" }));
  const card = await screen.findByRole("button", { name: /sop.md/ });
  card.focus();
  expect(document.activeElement).toBe(card);
  fireEvent.keyDown(card, { key: "Enter" });
  await waitFor(() => expect(knowledgeGetSource).toHaveBeenCalledWith("vault", "sop.md"));
});

test("the page shows no placeholder signals", async () => {
  const { container } = render(wrap(<KnowledgeScreen />));
  fireEvent.change(screen.getByPlaceholderText(/Search knowledge/i), { target: { value: "backup" } });
  fireEvent.click(screen.getByRole("button", { name: "Run search" }));
  await screen.findByText("sop.md");
  expect(container.textContent).not.toMatch(/INDEX_MATCH/);
  expect(container.textContent).not.toMatch(/obsidian_core/);
  expect(container.textContent).not.toMatch(/\bstar\b/);
  expect(screen.queryByText("star")).toBeNull();
  expect(Array.from(container.querySelectorAll(".material-symbols-outlined")).some((el) => el.textContent === "star")).toBe(false);
});

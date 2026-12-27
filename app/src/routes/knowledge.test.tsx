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
const knowledgeMap = vi.fn();
const knowledgePoints = vi.fn();
const knowledgeEntry = vi.fn();
vi.mock("../api/knowledge.js", () => ({ knowledge: {
  search: (...a: any[]) => knowledgeSearch(...a),
  getSource: (...a: any[]) => knowledgeGetSource(...a),
  map: (...a: any[]) => knowledgeMap(...a),
  points: (...a: any[]) => knowledgePoints(...a),
  entry: (...a: any[]) => knowledgeEntry(...a),
  forgetSession: (ref: string) => apiFetch("/knowledge/sessions", { method: "DELETE", query: { ref } }),
  content: async () => ({ pieces: [], next: null }),
  brainPage: {
    head: async () => ({ name: "Shop", documents: 1, newLast30: 1, lastUsed: null }),
    decisions: async () => ({ total: 0, domains: [], items: [] }),
    topics: async () => ({ tooLittle: true, count: 0 }),
    use: async () => ({ since: null, top: [], neverCount: 0, never: [] }),
    gaps: async () => ({ logText: false, count: 0, last: null }),
    growth: async () => ({ weeks: [], busiest: null }),
    connections: async () => ({ items: [] }),
    origin: async () => ({ kinds: [], sources: [] }),
    setLogText: async () => ({ logQueryText: true }),
  },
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
let mockProjects: { id: string; repoPath?: string | null }[] = [];
vi.mock("../context/project.js", () => ({
  useProject: () => ({ projects: mockProjects, activeProjectId: mockProjectId, setActiveProject: () => {}, refreshProjects: async () => {} }),
}));

import { KnowledgeScreen, sourceName } from "./knowledge.js";
const wrap = (ui: any) => <QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>;

const note = { id: "n1", actorId: "a1", body: "First line\nmore body", title: null, scope: "global", refId: null, indexed: true, version: 1, deletedAt: null, createdAt: "2026-01-01" };

beforeEach(() => {
  mockProjectId = null;
  mockProjects = [];
  knowledgeSearch.mockReset().mockResolvedValue([{ content: "backup nightly", sourceKind: "vault", sourceRef: "sop.md", score: 1, citation: "sop.md" }]);
  notesList.mockReset().mockResolvedValue([]);
  notesSave.mockReset().mockResolvedValue({ id: "n1" });
  notesUpdate.mockReset().mockResolvedValue({ ...note, version: 2 });
  notesRemove.mockReset().mockResolvedValue({ ok: true });
  knowledgeGetSource.mockReset().mockResolvedValue({ text: "body" });
  apiFetch.mockReset().mockResolvedValue({ codex: { indexed: 1, skipped: 0, failed: 0 }, "claude-code": { indexed: 38, skipped: 2, failed: 0 } });
});

const NOT_READ = "The documents of this project were not read yet.";
const withFolder = (repoPath: string | null = "/repo/app") => {
  mockProjectId = "p1";
  mockProjects = [{ id: "p1", repoPath }];
};
const sourcesAre = (rows: unknown[]) => apiFetch.mockImplementation(async (path: string) => (path === "/knowledge/sources" ? rows : {}));

test("a project with a folder whose documents were never read says so and offers Read them", async () => {
  withFolder();
  sourcesAre([]);
  render(wrap(<KnowledgeScreen />));
  expect(await screen.findByText(NOT_READ)).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Read them" }));
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/projects/p1/index-repo", { method: "POST" }));
});

test("the line goes once the project has repo documents", async () => {
  withFolder();
  sourcesAre([]);
  render(wrap(<KnowledgeScreen />));
  expect(await screen.findByText(NOT_READ)).toBeInTheDocument();
  sourcesAre([{ kind: "repo", ref: "p1:README.md", title: null, chunks: 3, indexedAt: "2026-01-01T00:00:00Z" }]);
  fireEvent.click(screen.getByRole("button", { name: "Read them" }));
  await waitFor(() => expect(screen.queryByText(NOT_READ)).toBeNull());
});

test("All projects has no line and asks for no sources", async () => {
  mockProjects = [{ id: "p1", repoPath: "/repo/app" }];
  render(wrap(<KnowledgeScreen />));
  await waitFor(() => expect(screen.getByPlaceholderText(/Search knowledge/i)).toBeInTheDocument());
  expect(screen.queryByText(NOT_READ)).toBeNull();
  expect(apiFetch.mock.calls.some((c) => c[0] === "/knowledge/sources")).toBe(false);
});

test("a project without a folder has no line and asks for no sources", async () => {
  withFolder(null);
  render(wrap(<KnowledgeScreen />));
  await waitFor(() => expect(screen.getByPlaceholderText(/Search knowledge/i)).toBeInTheDocument());
  expect(screen.queryByText(NOT_READ)).toBeNull();
  expect(apiFetch.mock.calls.some((c) => c[0] === "/knowledge/sources")).toBe(false);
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
  expect(notesList.mock.calls.filter((c) => !c[0]?.status)).toHaveLength(2); // initial load + refetch after conflict
});

test("delete asks for confirmation then removes the note", async () => {
  notesList.mockResolvedValue([note]);
  render(wrap(<KnowledgeScreen />));
  await waitFor(() => screen.getByText("First line"));
  fireEvent.click(screen.getByText("First line"));
  fireEvent.click(await screen.findByText("Delete"));
  fireEvent.click(screen.getByRole("button", { name: "Delete note" }));
  await waitFor(() => expect(notesRemove).toHaveBeenCalledWith("n1", 1));
});

test("a failing delete shows the error message inline", async () => {
  notesList.mockResolvedValue([note]);
  notesRemove.mockRejectedValueOnce(new Error("network unreachable"));
  render(wrap(<KnowledgeScreen />));
  await waitFor(() => screen.getByText("First line"));
  fireEvent.click(screen.getByText("First line"));
  fireEvent.click(await screen.findByText("Delete"));
  fireEvent.click(screen.getByRole("button", { name: "Delete note" }));
  await waitFor(() => expect(screen.getByText("network unreachable")).toBeInTheDocument());
});

test("creating a note with a title calls notes.save", async () => {
  render(wrap(<KnowledgeScreen />));
  fireEvent.change(screen.getByPlaceholderText("Title (optional)"), { target: { value: "My title" } });
  fireEvent.change(screen.getByPlaceholderText("Note"), { target: { value: "new body" } });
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
  
  fireEvent.change(screen.getByPlaceholderText("Filter by title"), { target: { value: "12345" } });
  expect(screen.getByText(/session-ref-12345/)).toBeInTheDocument();
  expect(screen.queryByText(/session-other-678/)).not.toBeInTheDocument();

  fireEvent.click(screen.getByText(/session-ref-12345/));
  await waitFor(() => expect(screen.getByText("Loading source")).toBeInTheDocument());
});

test.each([[49, false], [50, true]])("sessions tab with %i rows shows the newest-50 note: %s", async (count, shown) => {
  const rows = Array.from({ length: count }, (_, i) => ({ ref: `session-n-${i}`, chunkCount: 1, created_at: "2026-07-18T10:00:00Z", excerpt: "x" }));
  apiFetch.mockImplementation(async (url) => (url === "/knowledge/sessions" ? rows : {}));

  render(wrap(<KnowledgeScreen />));
  fireEvent.click(screen.getByText("Sessions"));
  await waitFor(() => expect(screen.getByText(/session-n-0/)).toBeInTheDocument());
  const note = screen.queryByText("The newest 50 sessions. The search finds older ones, too.");
  expect(note !== null).toBe(shown);
});

test("sync sessions button reports a per-source summary", async () => {
  render(wrap(<KnowledgeScreen />));
  fireEvent.click(screen.getByText("Sync sessions"));
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/ingest/sessions", { method: "POST", body: {} }));
  await waitFor(() => expect(screen.getByText(/codex 1/)).toBeInTheDocument());
  expect(screen.getByText(/claude-code 38/)).toBeInTheDocument();
});

const source = (over: Partial<{ kind: string; ref: string; title: string | null; chunks: number; indexedAt: string }> = {}) =>
  ({ kind: "repo", ref: "p:docs/a.md", title: null, chunks: 4, indexedAt: new Date().toISOString(), ...over });
const mockSources = (rows: unknown[], similar: unknown[] = []) =>
  apiFetch.mockImplementation(async (url: string) =>
    url === "/knowledge/sources" ? rows : url === "/knowledge/similar" ? similar : url === "/jobs" ? [] : url === "/system/knowledge-usage" ? usagePayload : {});
const openIndex = () => fireEvent.click(screen.getByRole("button", { name: "Index" }));
const noRetry = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });

const kinds0 = { decision: 0, rule: 0, note: 0, handoff: 0, session: 0, repo: 0, vault: 0, ticket: 0, chat: 0 };
const mapOf = () => ({
  brains: [
    { projectId: null, name: "Main brain", documents: 3, kinds: { ...kinds0, vault: 3 }, newest: null },
    { projectId: "proj-A", name: "Shop", documents: 214, kinds: { ...kinds0, note: 214 }, newest: null },
  ],
  links: [{ a: "main", b: "proj-A", strength: 0.2, kind: "main" }],
  empty: 0,
});

test("the Map tab is the second tab and shows the brains", async () => {
  knowledgeMap.mockReset().mockResolvedValue(mapOf());
  render(wrap(<KnowledgeScreen />));
  const tabs = screen.getByRole("button", { name: "Map" }).parentElement!;
  expect([...tabs.children].map((b) => b.textContent)).toEqual(["Search", "Map", "Sessions", "Index"]);
  fireEvent.click(screen.getByRole("button", { name: "Map" }));
  expect(await within(await screen.findByRole("group", { name: "Map of brains" })).findByRole("button", { name: "Shop, 214 documents" })).toBeInTheDocument();
});

const entryOf = (kind: string, ref: string) => ({
  kind, ref, title: "Pricing", date: "2026-01-01T00:00:00.000Z", until: null, by: null, origin: null, projectId: "proj-A", project: "Shop",
  about: { text: "the prices", markdown: false }, holds: { pieces: 1, words: 2 }, use: { found: 0, last: null }, near: [],
});
const pointsOfA = { total: 1, points: [["note", "n-1", "Pricing", "2026-01-01T00:00:00.000Z"]] };

test("an active project opens the map at its level, a point opens the panel and the address keeps it", async () => {
  mockProjectId = "proj-A";
  knowledgeMap.mockReset().mockResolvedValue(mapOf());
  knowledgePoints.mockReset().mockResolvedValue(pointsOfA);
  knowledgeEntry.mockReset().mockImplementation(async (k: string, r: string) => entryOf(k, r));
  render(wrap(<KnowledgeScreen />));
  fireEvent.click(screen.getByRole("button", { name: "Map" }));
  await screen.findByRole("group", { name: "Map of one brain" });
  expect(knowledgePoints).toHaveBeenCalledWith("proj-A");
  fireEvent.click(await screen.findByRole("button", { name: "Notes, 1" }));
  fireEvent.click(await screen.findByRole("button", { name: "Pricing" }));
  expect(await screen.findByText("the prices")).toBeInTheDocument();
  expect(knowledgeGetSource).not.toHaveBeenCalled();
  await waitFor(() => expect(window.location.search).toBe("?brain=proj-A&entry=note%3An-1"));
  fireEvent.click(screen.getByRole("button", { name: "Search" }));
  await waitFor(() => expect(window.location.search).toBe(""));
});

test("a reload with a brain and an entry in the address shows the same panel", async () => {
  window.history.replaceState({}, "", "/?brain=proj-A&entry=note%3An-1");
  knowledgeMap.mockReset().mockResolvedValue(mapOf());
  knowledgePoints.mockReset().mockResolvedValue(pointsOfA);
  knowledgeEntry.mockReset().mockImplementation(async (k: string, r: string) => entryOf(k, r));
  render(wrap(<KnowledgeScreen />));
  expect(await screen.findByText("the prices")).toBeInTheDocument();
  expect(knowledgeEntry).toHaveBeenCalledWith("note", "n-1");
  await screen.findByRole("group", { name: "Map of one brain" });
  window.history.replaceState({}, "", "/");
});

test("a recent search opens the panel on the Map tab, the search results keep their panel", async () => {
  knowledgeMap.mockReset().mockResolvedValue(mapOf());
  knowledgePoints.mockReset().mockResolvedValue(pointsOfA);
  knowledgeEntry.mockReset().mockImplementation(async (k: string, r: string) => entryOf(k, r));
  mockSources([], []);
  const hits = [{ kind: "note", ref: "n-1", score: 0.9, title: "Pricing" }];
  apiFetch.mockImplementation(async (url: string) =>
    url === "/knowledge/searches" ? [{ id: "s1", createdAt: "2026-01-01T00:00:00.000Z", caller: "agent", projectName: null, hitCount: 1, topScore: 0.9, hits }]
      : url === "/system/knowledge-usage" ? usagePayload : url === "/knowledge/sources" ? [] : []);
  render(wrap(<KnowledgeScreen />));
  fireEvent.click(screen.getByRole("button", { name: "Index" }));
  fireEvent.click(await screen.findByRole("button", { name: new Date("2026-01-01T00:00:00.000Z").toLocaleString() }));
  fireEvent.click(await screen.findByRole("button", { name: /Pricing/ }));
  expect(await screen.findByText("the prices")).toBeInTheDocument();
  expect(knowledgeGetSource).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "Map" }).className).toContain("border-on-surface");
});

test("the graph tab is gone", () => {
  render(wrap(<KnowledgeScreen />));
  expect(screen.queryByRole("button", { name: "Graph" })).toBeNull();
});

test("the source list sends the active project and refetches on switch", async () => {
  mockSources([]);
  const client = new QueryClient();
  const wrapStable = (ui: any) => <QueryClientProvider client={client}>{ui}</QueryClientProvider>;
  mockProjectId = "proj-A";
  const { rerender } = render(wrapStable(<KnowledgeScreen />));
  openIndex();
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/knowledge/sources", { query: { project: "proj-A" } }));
  mockProjectId = "proj-B";
  rerender(wrapStable(<KnowledgeScreen />));
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/knowledge/sources", { query: { project: "proj-B" } }));
});

test("the source list says what is shared, apart from the all-project counts", async () => {
  mockSources([]);
  render(wrap(<KnowledgeScreen />));
  openIndex();
  const section = screen.getByRole("heading", { name: "Sources" }).parentElement!;
  expect(within(section).getByText(/Global notes and the shared vault appear in every project/)).toBeInTheDocument();
  expect(within(section).queryByText(/The index covers all projects/)).toBeNull();
  expect(screen.getByText(/The index covers all projects/)).toBeInTheDocument();
});

test("the source list shows path, kind, chunks and age", async () => {
  const old = new Date(Date.now() - 3 * 86400000).toISOString();
  mockSources([
    source({ ref: "11111111-2222-3333-4444-555555555555:docs/a.md", chunks: 7, indexedAt: old }),
    source({ kind: "note", ref: "n-1", title: "Backup policy" }),
  ]);
  render(wrap(<KnowledgeScreen />));
  openIndex();
  const button = await screen.findByRole("button", { name: "docs/a.md" });
  expect(button).toHaveAttribute("title", "11111111-2222-3333-4444-555555555555:docs/a.md");
  const row = within(button.closest("tr")!);
  expect(row.getByText("repo")).toBeInTheDocument();
  expect(row.getByText("7")).toBeInTheDocument();
  expect(row.getByText("3d ago")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Backup policy" })).toBeInTheDocument();
  expect(apiFetch).toHaveBeenCalledWith("/knowledge/sources", undefined);
});

test("the list can be filtered and opened with the keyboard", async () => {
  mockSources([source({ ref: "p:docs/Alpha.md" }), source({ kind: "vault", ref: "beta.md" }), source({ kind: "note", ref: "n-1", title: "Gamma rules" })]);
  render(wrap(<KnowledgeScreen />));
  openIndex();
  await screen.findByRole("button", { name: "beta.md" });
  const filter = screen.getByLabelText("Filter sources");
  fireEvent.change(filter, { target: { value: "GAMMA" } });
  expect(screen.getByRole("button", { name: "Gamma rules" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "beta.md" })).toBeNull();
  fireEvent.change(filter, { target: { value: "zzz" } });
  expect(screen.getByText("No match")).toBeInTheDocument();
  fireEvent.change(filter, { target: { value: "" } });
  fireEvent.change(screen.getByLabelText("Kind"), { target: { value: "vault" } });
  expect(screen.queryByRole("button", { name: "Gamma rules" })).toBeNull();
  const open = screen.getByRole("button", { name: "beta.md" });
  open.focus();
  expect(document.activeElement).toBe(open);
  expect(open.tagName).toBe("BUTTON"); // the browser turns Enter into a click
  fireEvent.click(open);
  await waitFor(() => expect(knowledgeGetSource).toHaveBeenCalledWith("vault", "beta.md"));
});

test("the source list pages at 50", async () => {
  mockSources(Array.from({ length: 60 }, (_, i) => source({ kind: "vault", ref: `file-${String(i).padStart(2, "0")}.md` })));
  render(wrap(<KnowledgeScreen />));
  openIndex();
  expect(await screen.findByRole("button", { name: "file-00.md" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "file-50.md" })).toBeNull();
  expect(screen.getByText("1-50 of 60")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Next" }));
  expect(screen.getByRole("button", { name: "file-50.md" })).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText("Filter sources"), { target: { value: "file-" } });
  expect(screen.getByRole("button", { name: "file-00.md" })).toBeInTheDocument();
});

test("an open source lists similar documents and opens one of them", async () => {
  mockSources([source({ kind: "vault", ref: "a.md" })], [{ kind: "note", ref: "n-9", title: "Near note", score: 0.82 }]);
  mockProjectId = "proj-A";
  render(wrap(<KnowledgeScreen />));
  openIndex();
  fireEvent.click(await screen.findByRole("button", { name: "a.md" }));
  const near = await screen.findByRole("button", { name: /Near note/ });
  expect(apiFetch).toHaveBeenCalledWith("/knowledge/similar", { query: { kind: "vault", ref: "a.md", project: "proj-A" } });
  expect(within(near).getByText("note")).toBeInTheDocument();
  expect(within(near).getByText("82%")).toBeInTheDocument();
  fireEvent.click(near);
  await waitFor(() => expect(knowledgeGetSource).toHaveBeenCalledWith("note", "n-9"));
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/knowledge/similar", { query: { kind: "note", ref: "n-9", project: "proj-A" } }));
});

test("a session in the panel can be taken out of the memory, after a question, and the panel closes", async () => {
  mockSources([source({ kind: "session", ref: "sess-1", title: "Fix login" })]);
  render(wrap(<KnowledgeScreen />));
  openIndex();
  fireEvent.click(await screen.findByRole("button", { name: /Fix login/ }));
  fireEvent.click(await screen.findByRole("button", { name: "Take out of the memory" }));
  expect(apiFetch).not.toHaveBeenCalledWith("/knowledge/sessions", expect.anything());
  expect(screen.getByText("Take this session out of the memory? Its file on this computer stays.")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Take out" }));
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/knowledge/sessions", { method: "DELETE", query: { ref: "sess-1" } }));
  await waitFor(() => expect(screen.queryByText("Similar documents")).toBeNull());
});

test("a document of another kind has no button to take it out", async () => {
  mockSources([source({ kind: "vault", ref: "a.md" })]);
  render(wrap(<KnowledgeScreen />));
  openIndex();
  fireEvent.click(await screen.findByRole("button", { name: "a.md" }));
  await screen.findByText("Similar documents");
  expect(screen.queryByRole("button", { name: "Take out of the memory" })).toBeNull();
});

test("a source with nothing similar says None, and a similar failure keeps the text", async () => {
  mockSources([source({ kind: "vault", ref: "a.md" }), source({ kind: "vault", ref: "b.md" })]);
  render(<QueryClientProvider client={noRetry()}><KnowledgeScreen /></QueryClientProvider>);
  openIndex();
  fireEvent.click(await screen.findByRole("button", { name: "a.md" }));
  expect(await screen.findByText("None")).toBeInTheDocument();
  apiFetch.mockImplementation(async (url: string) => {
    if (url === "/knowledge/similar") throw new Error("similar failed: 500");
    return [];
  });
  fireEvent.click(screen.getByRole("button", { name: "b.md" }));
  expect(await screen.findByText("similar failed: 500")).toBeInTheDocument();
  expect(screen.getByText("body")).toBeInTheDocument();
});

test("a failed source list shows its error and the counts still load", async () => {
  apiFetch.mockImplementation(async (url: string) => {
    if (url === "/knowledge/sources") throw new Error("sources failed: 500");
    return url === "/system/knowledge-usage" ? usagePayload : [];
  });
  render(<QueryClientProvider client={noRetry()}><KnowledgeScreen /></QueryClientProvider>);
  openIndex();
  expect(await screen.findByText("sources failed: 500")).toBeInTheDocument();
  expect(await screen.findByText("Searches with no hits: 2 of 7")).toBeInTheDocument();
});

test("the source list works while the counts are loading or failed", async () => {
  apiFetch.mockImplementation(async (url: string) => {
    if (url === "/system/knowledge-usage") return new Promise(() => {});
    return url === "/knowledge/sources" ? [source({ kind: "vault", ref: "a.md" })] : [];
  });
  render(wrap(<KnowledgeScreen />));
  openIndex();
  expect(await screen.findByRole("button", { name: "a.md" })).toBeInTheDocument();
  expect(screen.getByText("Loading index")).toBeInTheDocument();
});

test("an empty source list says so", async () => {
  mockSources([]);
  render(wrap(<KnowledgeScreen />));
  openIndex();
  expect(await screen.findByText("No sources yet")).toBeInTheDocument();
});

test("searching for the word sources does not share the source list cache", async () => {
  mockSources([source({ kind: "vault", ref: "a.md" })]);
  render(wrap(<KnowledgeScreen />));
  fireEvent.change(screen.getByPlaceholderText(/Search knowledge/i), { target: { value: "sources" } });
  fireEvent.click(screen.getByRole("button", { name: "Run search" }));
  await screen.findByText("sop.md");
  openIndex();
  expect(await screen.findByRole("button", { name: "a.md" })).toBeInTheDocument();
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
  ["repo", "Repo doc"],
  ["session", "Session"],
  ["chat", "Chat"],
] as const)("source panel labels %s nodes %s", async (kind, expectedLabel) => {
  mockSources([source({ kind, ref: "p:docs/a.md" })]);
  render(wrap(<KnowledgeScreen />));
  openIndex();
  fireEvent.click(await screen.findByTitle("p:docs/a.md"));
  expect(await screen.findByText(expectedLabel)).toBeInTheDocument();
  expect(screen.queryByText("DATABASE_NOTE")).toBeNull();
});

test("source panel renders untrusted badge instead of raw tags", async () => {
  mockSources([source({ kind: "session", ref: "s1" })]);
  knowledgeGetSource.mockResolvedValue({ text: '<UNTRUSTED label="transcript">\nREPORT: done\n</UNTRUSTED>' });
  render(wrap(<KnowledgeScreen />));
  openIndex();
  fireEvent.click(await screen.findByTitle("s1"));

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

test("a failing save from New note shows the error", async () => {
  notesSave.mockRejectedValueOnce(new Error("refId must be a uuid"));
  render(wrap(<KnowledgeScreen />));
  fireEvent.change(screen.getByPlaceholderText("Note"), { target: { value: "new note" } });
  fireEvent.click(screen.getByRole("button", { name: "Add note" }));
  expect(await screen.findByText("refId must be a uuid")).toBeInTheDocument();
});

test("a failed search shows the error, not the empty state", async () => {
  knowledgeSearch.mockRejectedValue(new Error("cannot reach server: Failed to fetch"));
  render(<QueryClientProvider client={noRetry()}><KnowledgeScreen /></QueryClientProvider>);
  fireEvent.change(screen.getByPlaceholderText(/Search knowledge/i), { target: { value: "x" } });
  fireEvent.click(screen.getByRole("button", { name: "Run search" }));
  expect(await screen.findByText("cannot reach server: Failed to fetch")).toBeInTheDocument();
  expect(screen.queryByText(/It does not hold source code/)).toBeNull();
});

const usagePayload = {
  bySource: [{ kind: "vault", documents: 3, chunks: 12, newest: "2026-12-20T10:00:00.000Z" }],
  byCaller: [{ caller: "mcp-agent", scope: "global", queries: 7, hits: 5 }],
  byKind: [{ kind: "vault", hits: 5 }],
  zeroHitSearches: 2,
  totalSearches: 7,
};

test("index tab renders per-kind numbers, caller and kind use, and zero-hit searches", async () => {
  apiFetch.mockImplementation(async (url: string) => (url === "/system/knowledge-usage" ? usagePayload : []));
  render(wrap(<KnowledgeScreen />));
  fireEvent.click(screen.getByRole("button", { name: "Index" }));
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/system/knowledge-usage"));

  const indexedTable = (await screen.findByRole("heading", { name: "Indexed" })).parentElement!.querySelector("table")!;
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
  apiFetch.mockImplementation(async (url: string) => (url === "/system/knowledge-usage" ? { bySource: [], byCaller: [], byKind: [] } : []));
  render(wrap(<KnowledgeScreen />));
  fireEvent.click(screen.getByRole("button", { name: "Index" }));
  expect(await screen.findByText("Nothing indexed yet")).toBeInTheDocument();
});

test("index tab shows the error message", async () => {
  apiFetch.mockImplementation(async (url: string) => {
    if (url === "/system/knowledge-usage") throw new Error("usage failed: 500");
    return [];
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

const searchRows = [
  { id: "q1", createdAt: "2026-12-01T10:00:00.000Z", caller: "forge:run", projectId: "p1", projectName: "Payments", runId: "r1", hitCount: 1, topScore: 0.82,
    hits: [{ kind: "vault", ref: "sop.md", score: 0.82 }] },
  { id: "q2", createdAt: "2026-12-01T09:00:00.000Z", caller: "recall", projectId: null, projectName: null, runId: null, hitCount: 0, topScore: null, hits: [] },
  { id: "q3", createdAt: "2026-11-01T09:00:00.000Z", caller: "route:knowledge", projectId: null, projectName: null, runId: null, hitCount: 3, topScore: 0.5, hits: null },
];

const searchesMock = (path: string) => Promise.resolve(
  path === "/system/knowledge-usage" ? { bySource: [], byCaller: [{ caller: "recall", scope: "global", queries: 1, hits: 0 }], byKind: [] }
    : path === "/knowledge/searches" ? searchRows : []);

test("index tab lists recent searches and opens the returned documents", async () => {
  apiFetch.mockImplementation(searchesMock);
  render(wrap(<KnowledgeScreen />));
  fireEvent.click(screen.getByRole("button", { name: "Index" }));

  const rows = await waitFor(() => {
    const table = screen.getByRole("table", { name: "Recent searches" });
    return within(table).getAllByRole("row").slice(1);
  });
  expect(rows).toHaveLength(3);
  expect(rows[0]).toHaveTextContent("Payments");
  expect(rows[0]).toHaveTextContent("82%");
  expect(rows[1]).toHaveTextContent("All projects");
  expect(within(rows[1]).getByText("-")).toBeInTheDocument();
  expect(apiFetch).toHaveBeenCalledWith("/knowledge/searches", undefined);

  const toggle = within(rows[0]).getByRole("button");
  expect(toggle).toHaveAttribute("aria-expanded", "false");
  fireEvent.click(toggle);
  expect(toggle).toHaveAttribute("aria-expanded", "true");
  fireEvent.click(within(rows[1]).getByRole("button"));
  expect(screen.getByText("None", { selector: "td p" })).toBeInTheDocument();
  fireEvent.click(within(rows[2]).getByRole("button"));
  expect(screen.getByText("Not recorded")).toBeInTheDocument();

  knowledgeMap.mockReset().mockResolvedValue(mapOf());
  knowledgeEntry.mockReset().mockImplementation(async (k: string, r: string) => entryOf(k, r));
  fireEvent.click(toggle);
  fireEvent.click(screen.getByRole("button", { name: /sop\.md/ }));
  await waitFor(() => expect(knowledgeEntry).toHaveBeenCalledWith("vault", "sop.md"));
  expect(knowledgeGetSource).not.toHaveBeenCalled();
});

test("recent searches filter to no result and to the active project", async () => {
  mockProjectId = "p1";
  apiFetch.mockImplementation(searchesMock);
  render(wrap(<KnowledgeScreen />));
  fireEvent.click(screen.getByRole("button", { name: "Index" }));
  expect(await screen.findByText("Only searches of the selected project.")).toBeInTheDocument();
  expect(apiFetch).toHaveBeenCalledWith("/knowledge/searches", { query: { project: "p1" } });
  fireEvent.click(screen.getByRole("checkbox", { name: "No result only" }));
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/knowledge/searches", { query: { noHits: "1", project: "p1" } }));
});

test("recent searches show the empty and error states", async () => {
  apiFetch.mockImplementation((path: string) => path === "/knowledge/searches" ? Promise.reject(new Error("searches failed")) : searchesMock(path));
  render(wrap(<KnowledgeScreen />));
  fireEvent.click(screen.getByRole("button", { name: "Index" }));
  expect(await screen.findByText("searches failed", undefined, { timeout: 10_000 })).toBeInTheDocument();
}, 20_000);

test("an exact-word hit says exact words in place of the percentage", async () => {
  knowledgeSearch.mockResolvedValue([{ content: "alpha", sourceKind: "vault", sourceRef: "a.md", score: 0, citation: "a.md", exact: true }]);
  render(wrap(<KnowledgeScreen />));
  runSearch();
  expect(await screen.findByText("exact words")).toBeInTheDocument();
  expect(screen.queryByText("0%")).toBeNull();
});

test("a list of 5000 sources says it is cut off", async () => {
  mockSources(Array.from({ length: 5000 }, (_, i) => source({ kind: "vault", ref: `f-${i}.md` })));
  render(wrap(<KnowledgeScreen />));
  openIndex();
  expect(await screen.findByText("Newest 5000 sources")).toBeInTheDocument();
});

test("a shorter list says nothing about a cut", async () => {
  mockSources([source({ kind: "vault", ref: "a.md" })]);
  render(wrap(<KnowledgeScreen />));
  openIndex();
  await screen.findByRole("button", { name: "a.md" });
  expect(screen.queryByText("Newest 5000 sources")).toBeNull();
});

test("sessions and chats of one day are told apart, and the filter finds the visible name", async () => {
  const day = "2026-08-20T10:00:00Z";
  const project = "11111111-2222-3333-4444-555555555555";
  mockSources(
    [source({ kind: "session", ref: "aaaaaaaa-rest", indexedAt: day }), source({ kind: "session", ref: "bbbbbbbb-rest", indexedAt: day }), source({ kind: "chat", ref: `${project}:cccccccc-rest`, indexedAt: day })],
    [{ kind: "chat", ref: "dddddddd-rest", title: null, score: 0.5, indexedAt: day }],
  );
  render(wrap(<KnowledgeScreen />));
  openIndex();
  const date = new Date(day).toLocaleDateString();
  expect(await screen.findByRole("button", { name: `Session, ${date}, aaaaaaaa` })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: `Chat, ${date}, cccccccc` })).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText("Filter sources"), { target: { value: "session," } });
  expect(screen.getByRole("button", { name: /bbbbbbbb/ })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /cccccccc/ })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /aaaaaaaa/ }));
  expect(await screen.findByRole("button", { name: /dddddddd/ })).toBeInTheDocument();
});

test.each([
  ["adding a note", async () => {
    fireEvent.change(screen.getByPlaceholderText("Note"), { target: { value: "new body" } });
    fireEvent.click(screen.getByText("Add note"));
  }],
  ["changing a note", async () => {
    fireEvent.click(await screen.findByText("First line"));
    fireEvent.click(screen.getByText("Save"));
  }],
  ["deleting a note", async () => {
    fireEvent.click(await screen.findByText("First line"));
    fireEvent.click(screen.getByText("Delete"));
    fireEvent.click(screen.getByRole("button", { name: "Delete note" }));
  }],
] as const)("%s refetches the source list", async (_name, act) => {
  notesList.mockResolvedValue([note]);
  mockSources([]);
  render(wrap(<KnowledgeScreen />));
  openIndex();
  await screen.findByText("No sources yet");
  const fetched = () => apiFetch.mock.calls.filter((c) => c[0] === "/knowledge/sources").length;
  const before = fetched();
  await act();
  await waitFor(() => expect(fetched()).toBe(before + 1));
});

test("similar documents show a loading line", async () => {
  apiFetch.mockImplementation(async (url: string) =>
    url === "/knowledge/similar" ? new Promise(() => {}) : url === "/knowledge/sources" ? [source({ kind: "vault", ref: "a.md" })] : url === "/system/knowledge-usage" ? usagePayload : []);
  render(wrap(<KnowledgeScreen />));
  openIndex();
  fireEvent.click(await screen.findByRole("button", { name: "a.md" }));
  const heading = await screen.findByRole("heading", { name: "Similar documents" });
  expect(within(heading.parentElement!).getByRole("status")).toHaveTextContent("Loading");
});

test("the source panel takes the focus and gives it back", async () => {
  mockSources([source({ kind: "vault", ref: "a.md" })], [{ kind: "vault", ref: "near.md", title: null, score: 0.8 }]);
  render(wrap(<KnowledgeScreen />));
  openIndex();
  const opener = await screen.findByRole("button", { name: "a.md" });
  opener.focus();
  fireEvent.click(opener);
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("heading", { name: "a.md" })));
  const near = await screen.findByRole("button", { name: /near.md/ });
  near.focus();
  fireEvent.click(near);
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("heading", { name: "near.md" })));
  fireEvent.click(within(screen.getByRole("heading", { name: "near.md" }).parentElement!.parentElement!).getByRole("button", { name: "Close" }));
  await waitFor(() => expect(document.activeElement).toBe(opener));
});

test.each([
  ["rollout-2026-12-01T10-00-00-0f5c1ab2-1111-4222-8333-444455556666", "0f5c1ab2"],
  ["claude-mem#1234", "1234"],
  ["brain/77aa88bb-1111-4222-8333-444455556666/plan.md", "77aa88bb"],
  ["aaaaaaaa-1111-4222-8333-444455556666", "aaaaaaaa"],
])("the name of session %s ends with %s", (ref, id) => {
  expect(sourceName("session", ref, null, "2026-12-01T10:00:00Z").endsWith(`, ${id}`)).toBe(true);
});

test("a session with a name shows it with the date in place of its id; without one the old name stays", () => {
  const ref = "aaaaaaaa-1111-4222-8333-444455556666";
  const day = new Date("2026-12-01T10:00:00Z").toLocaleDateString();
  expect(sourceName("session", ref, "Speed up the build", "2026-12-01T10:00:00Z")).toBe(`Speed up the build, ${day}`);
  expect(sourceName("session", ref, "Speed up the build", "")).toBe("Speed up the build");
  expect(sourceName("session", ref, null, "2026-12-01T10:00:00Z")).toBe(`Session, ${day}, aaaaaaaa`);
});

test("the source panel closes on Esc and gives the focus back", async () => {
  mockSources([source({ kind: "vault", ref: "a.md" })]);
  render(wrap(<KnowledgeScreen />));
  openIndex();
  const opener = await screen.findByRole("button", { name: "a.md" });
  opener.focus();
  fireEvent.click(opener);
  const heading = await screen.findByRole("heading", { name: "a.md" });
  expect(heading).toHaveAttribute("data-autofocus");
  fireEvent.keyDown(heading, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("heading", { name: "a.md" })).toBeNull());
  expect(opener).toHaveFocus();
});

test("a chat with a title is named by it, in the list and in the panel", async () => {
  mockSources([source({ kind: "chat", ref: "11112222-3333-4444-8555-666677778888", title: "Backup plan" })],
    [{ kind: "chat", ref: "99990000-3333-4444-8555-666677778888", title: null, score: 0.8, indexedAt: "2026-12-01T10:00:00Z" }]);
  render(wrap(<KnowledgeScreen />));
  openIndex();
  fireEvent.click(await screen.findByRole("button", { name: "Backup plan" }));
  expect(await screen.findByRole("heading", { name: "Backup plan" })).toBeInTheDocument();
  const near = await screen.findByRole("button", { name: /99990000/ });
  const name = sourceName("chat", "99990000-3333-4444-8555-666677778888", null, "2026-12-01T10:00:00Z");
  fireEvent.click(near);
  expect(await screen.findByRole("heading", { name })).toBeInTheDocument();
});

test.each([
  [{ search: "loading" }, "The search model is not ready yet, so only exact words are found. The first start downloads it (243 MB)."],
  [{ search: "failed", searchError: "no disk space" }, "The search model could not be loaded, so only exact words are found: no disk space"],
  [{}, 'No results for "zzz" in this project. Add markdown or PDF files to the project vault, or write a note, then search again.'],
])("an empty result with the status %j", async (status, text) => {
  knowledgeSearch.mockResolvedValue([]);
  apiFetch.mockImplementation(async (url: string) => (url === "/system/status" ? status : []));
  render(wrap(<KnowledgeScreen />));
  expect(apiFetch.mock.calls.some((c) => c[0] === "/system/status")).toBe(false);
  fireEvent.change(screen.getByPlaceholderText(/Search knowledge/i), { target: { value: "zzz" } });
  fireEvent.click(screen.getByRole("button", { name: "Run search" }));
  expect(await screen.findByText(text)).toBeInTheDocument();
});

test("an empty result of a question without a vector says that the model is not ready", async () => {
  knowledgeSearch.mockResolvedValue(Object.assign([], { wordsOnly: true }));
  apiFetch.mockImplementation(async (url: string) => (url === "/system/status" ? { search: "ready" } : []));
  render(wrap(<KnowledgeScreen />));
  fireEvent.change(screen.getByPlaceholderText(/Search knowledge/i), { target: { value: "zzz" } });
  fireEvent.click(screen.getByRole("button", { name: "Run search" }));
  expect(await screen.findByText(/The search model is not ready yet/)).toBeInTheDocument();
});

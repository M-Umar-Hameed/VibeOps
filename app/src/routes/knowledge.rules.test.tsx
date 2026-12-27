import { expect, test, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { QueryClientProvider, QueryClient } from "@tanstack/react-query";

const notesList = vi.fn();
const notesSave = vi.fn();
const notesUpdate = vi.fn();
const notesAccept = vi.fn();
const notesRemove = vi.fn();
const knowledgeGetSource = vi.fn();
const knowledgeSearch = vi.fn();
vi.mock("../api/knowledge.js", () => ({ knowledge: {
  search: (...a: any[]) => knowledgeSearch(...a),
  getSource: (...a: any[]) => knowledgeGetSource(...a),
  map: vi.fn(),
  points: vi.fn(),
  entry: vi.fn(),
} }));
vi.mock("../api/notes.js", () => ({ notes: {
  list: (...a: any[]) => notesList(...a),
  save: (...a: any[]) => notesSave(...a),
  update: (...a: any[]) => notesUpdate(...a),
  accept: (...a: any[]) => notesAccept(...a),
  remove: (...a: any[]) => notesRemove(...a),
} }));
const apiFetch = vi.fn();
vi.mock("../api/client.js", () => ({ apiFetch: (...a: any[]) => apiFetch(...a) }));
vi.mock("../context/project.js", () => ({
  useProject: () => ({ projects: [], activeProjectId: null, setActiveProject: () => {}, refreshProjects: async () => {} }),
}));

import { KnowledgeScreen } from "./knowledge.js";
const wrap = (ui: any) => <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{ui}</QueryClientProvider>;

const proposedRule = (id: string, body: string) => ({
  id, actorId: "a1", body, title: null, scope: "global", refId: null,
  kind: "rule", status: "proposed", indexed: false, version: 1, deletedAt: null, createdAt: "2026-12-27T00:00:00Z",
});

beforeEach(() => {
  notesList.mockReset().mockImplementation(async (filter?: { kind?: string; status?: string }) => {
    if (filter?.kind === "rule" && filter?.status === "proposed") {
      return [{ ...proposedRule("r1", "Always run checks"), replaces: "Run checks when you like" }, proposedRule("r2", "Never push force")];
    }
    return [];
  });
  notesSave.mockReset().mockResolvedValue({});
  notesUpdate.mockReset().mockResolvedValue({ ...proposedRule("r1", "Edited rule"), version: 2 });
  notesAccept.mockReset().mockResolvedValue({ ...proposedRule("r1", "Always run checks"), status: "active", version: 2 });
  notesRemove.mockReset().mockResolvedValue({ ok: true });
  apiFetch.mockReset().mockResolvedValue([]);
});

test("shows the waiting line closed by default and opens the three actions", async () => {
  render(wrap(<KnowledgeScreen />));
  const toggle = await screen.findByRole("button", { name: "2 rules wait for you" });
  expect(toggle).toHaveAttribute("aria-expanded", "false");
  expect(screen.queryByText("Always run checks")).toBeNull();

  fireEvent.click(toggle);
  expect(toggle).toHaveAttribute("aria-expanded", "true");
  const row = (await screen.findByText("Always run checks")).closest("li")!;
  expect(within(row).getByText("Takes the place of: Run checks when you like")).toBeInTheDocument();
  expect(within(row).getByRole("button", { name: "Accept" })).toBeInTheDocument();
  expect(within(row).getByRole("button", { name: "Edit" })).toBeInTheDocument();
  expect(within(row).getByRole("button", { name: "Discard" })).toBeInTheDocument();
});

test("Accept, Edit, and Discard call the notes endpoints", async () => {
  render(wrap(<KnowledgeScreen />));
  fireEvent.click(await screen.findByRole("button", { name: "2 rules wait for you" }));

  const row1 = (await screen.findByText("Always run checks")).closest("li")!;
  fireEvent.click(within(row1).getByRole("button", { name: "Accept" }));
  await waitFor(() => expect(notesAccept).toHaveBeenCalledWith("r1", 1));

  fireEvent.click(within(row1).getByRole("button", { name: "Edit" }));
  const box = within(row1).getByRole("textbox");
  fireEvent.change(box, { target: { value: "Edited rule" } });
  fireEvent.click(within(row1).getByRole("button", { name: "Save" }));
  await waitFor(() => expect(notesUpdate).toHaveBeenCalledWith("r1", 1, { body: "Edited rule" }));

  const row2 = screen.getByText("Never push force").closest("li")!;
  fireEvent.click(within(row2).getByRole("button", { name: "Discard" }));
  fireEvent.click(within(row2).getByRole("button", { name: "Discard rule" }));
  await waitFor(() => expect(notesRemove).toHaveBeenCalledWith("r2", 1));
});

test("a server error is shown beside the action and moves to the latest failed row", async () => {
  notesAccept
    .mockRejectedValueOnce(new Error("only the owner can accept a rule"))
    .mockRejectedValueOnce(new Error("second failure"));
  render(wrap(<KnowledgeScreen />));
  fireEvent.click(await screen.findByRole("button", { name: "2 rules wait for you" }));

  const row1 = (await screen.findByText("Always run checks")).closest("li")!;
  const row2 = screen.getByText("Never push force").closest("li")!;
  fireEvent.click(within(row1).getByRole("button", { name: "Accept" }));
  expect(await within(row1).findByRole("alert")).toHaveTextContent("only the owner can accept a rule");

  fireEvent.click(within(row2).getByRole("button", { name: "Accept" }));
  expect(await within(row2).findByRole("alert")).toHaveTextContent("second failure");
  expect(within(row1).queryByRole("alert")).toBeNull();
});

test("shows nothing when no rules wait and singular text for one rule", async () => {
  notesList.mockImplementation(async () => []);
  const { unmount } = render(wrap(<KnowledgeScreen />));
  await waitFor(() => expect(notesList).toHaveBeenCalled());
  expect(screen.queryByText(/wait for you|waits for you/)).toBeNull();
  unmount();

  notesList.mockImplementation(async (filter?: { kind?: string; status?: string }) =>
    filter?.kind === "rule" && filter?.status === "proposed" ? [proposedRule("r1", "One rule")] : []);
  render(wrap(<KnowledgeScreen />));
  expect(await screen.findByRole("button", { name: "1 rule waits for you" })).toBeInTheDocument();
});

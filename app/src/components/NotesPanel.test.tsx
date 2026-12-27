import { expect, test, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { QueryClientProvider, QueryClient } from "@tanstack/react-query";

const list = vi.fn();
const remove = vi.fn();
vi.mock("../api/notes.js", () => ({ notes: { list: (...a: any[]) => list(...a), remove: (...a: any[]) => remove(...a), save: vi.fn(), update: vi.fn() } }));

import { NotesPanel } from "./NotesPanel.js";

const note = { id: "n1", body: "First line", title: null, scope: "global", version: 1 };
const realConfirm = window.confirm;
const wrap = () => <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><NotesPanel /></QueryClientProvider>;

beforeEach(() => {
  list.mockReset().mockResolvedValue([note]);
  remove.mockReset().mockResolvedValue({ ok: true });
  // What the dialog plugin of the desktop window does.
  window.confirm = (() => Promise.resolve(false)) as any;
});
afterEach(() => { window.confirm = realConfirm; });

async function openDelete() {
  render(wrap());
  fireEvent.click(await screen.findByText("First line"));
  fireEvent.click(screen.getByRole("button", { name: "Delete" }));
}

test("one click on Delete asks and deletes nothing", async () => {
  await openDelete();
  expect(screen.getByRole("group", { name: "Delete this note?" })).toBeInTheDocument();
  expect(remove).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
});

test("Cancel deletes nothing and the focus goes back", async () => {
  await openDelete();
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(screen.getByRole("button", { name: "Delete" })).toHaveFocus();
  expect(remove).not.toHaveBeenCalled();
});

test("Esc cancels, stops there, and the focus goes back", async () => {
  const onWindow = vi.fn();
  window.addEventListener("keydown", onWindow);
  await openDelete();
  fireEvent.keyDown(screen.getByRole("button", { name: "Cancel" }), { key: "Escape" });
  window.removeEventListener("keydown", onWindow);
  expect(onWindow).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "Delete" })).toHaveFocus();
  expect(remove).not.toHaveBeenCalled();
});

test("the second button deletes", async () => {
  await openDelete();
  fireEvent.click(screen.getByRole("button", { name: "Delete note" }));
  await waitFor(() => expect(remove).toHaveBeenCalledWith("n1", 1));
});

test("automatic notes stay out until the button shows them, and carry the word", async () => {
  const auto = { ...note, id: "n2", body: "Auto line", source: "auto" };
  list.mockImplementation(async (f: any) => (f?.source === "manual" ? [note] : [note, auto]));
  render(wrap());
  expect(await screen.findByText("First line")).toBeInTheDocument();
  expect(list).toHaveBeenCalledWith(expect.objectContaining({ source: "manual" }));
  expect(screen.queryByText("Auto line")).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Show automatic ones" }));
  expect(await screen.findByText("Auto line")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Hide automatic ones" })).toBeInTheDocument();
  expect(screen.getByText("Auto line").closest("button")).toHaveTextContent("automatic");
  expect(screen.getByText("First line").closest("button")).not.toHaveTextContent("automatic");

  fireEvent.click(screen.getByRole("button", { name: "Hide automatic ones" }));
  await waitFor(() => expect(screen.queryByText("Auto line")).toBeNull());
  expect(screen.getByRole("button", { name: "Show automatic ones" })).toBeInTheDocument();
});

test("a failed list says so", async () => {
  list.mockRejectedValue(new Error("down"));
  render(wrap());
  expect(await screen.findByText("Failed to load notes")).toBeInTheDocument();
  expect(screen.queryByText("No notes yet")).toBeNull();
});

test("shows 50 or more rules wait for you when 50 proposed rules are returned", async () => {
  const rules = Array.from({ length: 50 }, (_, i) => ({
    id: `r${i}`,
    body: `Rule ${i}`,
    title: null,
    scope: "global",
    kind: "rule",
    status: "proposed",
    version: 1,
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
  }));
  list.mockResolvedValue(rules);
  render(wrap());
  expect(await screen.findByRole("button", { name: "50 or more rules wait for you" })).toBeInTheDocument();
});

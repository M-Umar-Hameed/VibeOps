import { expect, test, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Entry, MapKind } from "../../api/knowledge.js";

const entryFn = vi.fn();
const contentFn = vi.fn();
const forgetFn = vi.fn();
const continueChatFn = vi.fn();
const handoverTextFn = vi.fn();
vi.mock("../../api/knowledge.js", () => ({ knowledge: { entry: (...a: any[]) => entryFn(...a), content: (...a: any[]) => contentFn(...a), forgetSession: (...a: any[]) => forgetFn(...a) } }));
vi.mock("../../api/chat.js", () => ({
  MODEL_KEY: "vibeops.chat.model",
  continueChat: (...a: any[]) => continueChatFn(...a),
  handoverText: (...a: any[]) => handoverTextFn(...a),
}));

import { EntryPanel } from "./EntryPanel.js";

const base = (kind: MapKind, about: Entry["about"], over: Partial<Entry> = {}): Entry => ({
  kind, ref: `${kind}-1`, title: `A ${kind}`, date: "2026-03-01T10:00:00.000Z", until: null, by: "Sam", origin: "person",
  projectId: "pa", project: "Shop", about, holds: { pieces: 125, words: 84000 }, use: { found: 0, last: null }, near: [], ...over,
});
const handlers = { onClose: vi.fn(), onBack: vi.fn(), onOpenEntry: vi.fn(), onOpenBrain: vi.fn(), onOpenChat: vi.fn(), onOpenTicket: vi.fn() };
function show(e: Entry | Error, withBack = true) {
  if (e instanceof Error) entryFn.mockRejectedValue(e); else entryFn.mockResolvedValue(e);
  const kind = e instanceof Error ? "note" : e.kind;
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <EntryPanel entry={{ kind, ref: "x" }} {...handlers} onBack={withBack ? handlers.onBack : undefined} />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  Object.values(handlers).forEach((h) => h.mockReset());
  entryFn.mockReset();
  contentFn.mockReset().mockResolvedValue({ pieces: [], next: null });
  continueChatFn.mockReset();
  forgetFn.mockReset().mockResolvedValue({ removed: 3 });
  handoverTextFn.mockReset();
  localStorage.clear();
});

test("EntryPanel shows a decision with its reason and replacement", async () => {
  show(base("decision", { text: "Use Postgres", reason: "It scales", domain: "storage", replaced: { date: "2026-04-01T10:00:00.000Z", by: "Umut" } }, { until: "2026-04-01T10:00:00.000Z", by: null, origin: "agent" }));
  expect(await screen.findByRole("heading", { name: "A decision" })).toBeInTheDocument();
  expect(screen.getByText("Use Postgres")).toBeInTheDocument();
  expect(screen.getByText("It scales")).toBeInTheDocument();
  expect(screen.getByText("storage")).toBeInTheDocument();
  expect(screen.getByText(/Replaced on .* by Umut/)).toBeInTheDocument();
  expect(screen.getByText(/written by an agent/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Shop" }));
  expect(handlers.onOpenBrain).toHaveBeenCalledWith("pa");
});

test("a note is Markdown and the main brain opens as main", async () => {
  show(base("note", { text: "# Heading\n\nsome **bold**", markdown: true }, { projectId: null, project: "Main brain", origin: "session", by: null }));
  expect(await screen.findByText("Heading")).toBeInTheDocument();
  expect(screen.getByText(/taken from a session/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Main brain" }));
  expect(handlers.onOpenBrain).toHaveBeenCalledWith("main");
});

test("a session says its program, what was asked and what came out", async () => {
  show(base("session", { program: "Codex", first: "Fix the cart", last: "Done, tests pass" }, { until: "2026-03-02T10:00:00.000Z" }));
  expect(await screen.findByText("Codex")).toBeInTheDocument();
  expect(screen.getByText("Fix the cart")).toBeInTheDocument();
  expect(screen.getByText("Done, tests pass")).toBeInTheDocument();
});

test("a chat has its model, messages and a button to open it", async () => {
  show(base("chat", { model: "some-model", messages: 12, first: "Hello?", last: "Bye", chatId: "c-1" }));
  expect(await screen.findByText("some-model")).toBeInTheDocument();
  expect(screen.getByText("12 messages")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Open the chat" }));
  expect(handlers.onOpenChat).toHaveBeenCalledWith("c-1");
});

test("a ticket has status, the last five comments, runs and no near part", async () => {
  const comments = Array.from({ length: 7 }, (_, i) => ({ by: "Ann", date: "2026-03-02T10:00:00.000Z", text: `comment ${i}` }));
  show(base("ticket", { status: "doing", priority: "high", text: "Fix **it**", comments, runs: [{ status: "passed", stage: "Review", date: "2026-03-03T10:00:00.000Z" }] }));
  expect(await screen.findByText(/doing, priority high/)).toBeInTheDocument();
  expect(screen.queryByText("comment 1")).toBeNull();
  expect(screen.getByText("comment 2")).toBeInTheDocument();
  expect(screen.getByText("comment 6")).toBeInTheDocument();
  expect(screen.getByText(/Forge run, Review: passed/)).toBeInTheDocument();
  expect(screen.queryByText("Near it")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Open the ticket" }));
  expect(handlers.onOpenTicket).toHaveBeenCalledWith("ticket-1");
});

test("a vault file shows its path, plain text stays plain", async () => {
  show(base("vault", { text: "# not a heading", markdown: false }, { ref: "docs/a.txt" }));
  expect(await screen.findByText("# not a heading")).toBeInTheDocument();
  expect(screen.getByText("# not a heading").tagName).toBe("PRE");
});

test("what it holds is folded, loads 20 at a time and never as HTML", async () => {
  contentFn
    .mockResolvedValueOnce({ pieces: [{ index: 0, role: "user", text: "<script>alert(1)</script>", date: "2026-03-01T10:00:00.000Z" }], next: 20 })
    .mockResolvedValueOnce({ pieces: [{ index: 20, role: "assistant", text: "second page", date: "2026-03-01T10:00:00.000Z" }], next: null });
  const { container } = show(base("chat", { model: "m", messages: 2, first: null, last: null, chatId: "c" }));
  const fold = await screen.findByRole("button", { name: "125 pieces, 84,000 words" });
  expect(contentFn).not.toHaveBeenCalled();
  fireEvent.click(fold);
  expect(await screen.findByText("<script>alert(1)</script>")).toBeInTheDocument();
  expect(container.querySelector("script")).toBeNull();
  expect(screen.getByText("user")).toBeInTheDocument();
  expect(contentFn).toHaveBeenCalledWith("chat", "chat-1", 0);
  fireEvent.click(screen.getByRole("button", { name: "Show more" }));
  expect(await screen.findByText("second page")).toBeInTheDocument();
  expect(contentFn).toHaveBeenLastCalledWith("chat", "chat-1", 20);
  expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
});

test("use says how often and when it was found", async () => {
  show(base("note", { text: "t", markdown: true }, { use: { found: 12, last: new Date(Date.now() - 2 * 3600_000).toISOString() } }));
  expect(await screen.findByText("Found 12 times in 30 days, last 2 hours ago")).toBeInTheDocument();
});

test("use says when nothing found it", async () => {
  show(base("note", { text: "t", markdown: true }));
  expect(await screen.findByText("Not found by any search in 30 days")).toBeInTheDocument();
});

test("near entries have project and percent and open on a click", async () => {
  show(base("note", { text: "t", markdown: true }, { near: [{ kind: "rule", ref: "r1", title: "Be kind", projectId: "pb", project: "Store", score: 0.876 }] }));
  const row = await screen.findByRole("button", { name: /Be kind/ });
  expect(within(row).getByText("Store")).toBeInTheDocument();
  expect(within(row).getByText("88%")).toBeInTheDocument();
  fireEvent.click(row);
  expect(handlers.onOpenEntry).toHaveBeenCalledWith("rule", "r1");
});

test("loading, then an error that still lets Close and Back work", async () => {
  show(new Error("Not found"));
  expect(screen.getByRole("status")).toHaveTextContent("Loading");
  expect(await screen.findByText("Not found")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(handlers.onBack).toHaveBeenCalled();
  expect(handlers.onClose).toHaveBeenCalled();
  await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
});

test("there is no Back button without an entry before", async () => {
  show(base("note", { text: "t", markdown: true }), false);
  await screen.findByRole("heading", { level: 3 });
  expect(screen.queryByRole("button", { name: "Back" })).toBeNull();
});

test("session shows both buttons and Go on in the chat opens the new chat", async () => {
  continueChatFn.mockResolvedValue({ id: "new-chat-9" });
  show(base("session", { program: "Codex", first: "Fix it", last: "Halfway" }, { ref: "sess-42", projectId: "pa" }));
  const goBtn = await screen.findByRole("button", { name: "Go on in the chat" });
  expect(screen.getByRole("button", { name: "Copy hand-over" })).toBeInTheDocument();
  fireEvent.click(goBtn);
  await waitFor(() => {
    expect(continueChatFn).toHaveBeenCalledWith("sess-42", { projectId: "pa", model: undefined });
    expect(handlers.onOpenChat).toHaveBeenCalledWith("new-chat-9");
  });
});

test("a session can be taken out of the memory, after a question, and the entry closes", async () => {
  show(base("session", { program: "Codex", first: "Fix it", last: "Halfway" }, { ref: "sess-42" }));
  fireEvent.click(await screen.findByRole("button", { name: "Take out of the memory" }));
  expect(forgetFn).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Take out" }));
  await waitFor(() => expect(forgetFn).toHaveBeenCalledWith("sess-42"));
  await waitFor(() => expect(handlers.onClose).toHaveBeenCalled());
});

test("chat shows only Copy hand-over", async () => {
  show(base("chat", { model: "m", messages: 3, first: "Hi", last: "Ok", chatId: "c-9" }));
  expect(await screen.findByRole("button", { name: "Copy hand-over" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Go on in the chat" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Take out of the memory" })).toBeNull();
});

test("Copy hand-over puts the text on the clipboard and says Copied", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  handoverTextFn.mockResolvedValue("hand-over body");
  show(base("session", { program: "Codex", first: "Fix it", last: "Done" }, { ref: "sess-7" }));
  fireEvent.click(await screen.findByRole("button", { name: "Copy hand-over" }));
  await waitFor(() => {
    expect(handoverTextFn).toHaveBeenCalledWith("sess-7");
    expect(writeText).toHaveBeenCalledWith("hand-over body");
    expect(screen.getByText("Copied")).toBeInTheDocument();
  });
});

test("a server error stands beside the button", async () => {
  continueChatFn.mockRejectedValue(new Error("No session found with ref sess-bad"));
  show(base("session", { program: "Codex", first: "Fix it", last: "Done" }, { ref: "sess-bad" }));
  fireEvent.click(await screen.findByRole("button", { name: "Go on in the chat" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("No session found with ref sess-bad");
});

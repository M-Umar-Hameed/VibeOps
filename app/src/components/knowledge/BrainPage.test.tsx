import { expect, test, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const bpHead = vi.fn();
const bpDecisions = vi.fn();
const bpTopics = vi.fn();
const bpUse = vi.fn();
const bpGaps = vi.fn();
const bpGrowth = vi.fn();
const bpConnections = vi.fn();
const bpOrigin = vi.fn();
const bpSetLogText = vi.fn();
const sharedFn = vi.fn();

vi.mock("../../api/knowledge.js", () => ({
  knowledge: {
    shared: (...a: any[]) => sharedFn(...a),
    brainPage: {
      head: (...a: any[]) => bpHead(...a),
      decisions: (...a: any[]) => bpDecisions(...a),
      topics: (...a: any[]) => bpTopics(...a),
      use: (...a: any[]) => bpUse(...a),
      gaps: (...a: any[]) => bpGaps(...a),
      growth: (...a: any[]) => bpGrowth(...a),
      connections: (...a: any[]) => bpConnections(...a),
      origin: (...a: any[]) => bpOrigin(...a),
      setLogText: (...a: any[]) => bpSetLogText(...a),
    },
  },
}));

import { BRAIN_FOLD_KEY, BrainPage } from "./BrainPage.js";

const onOpenEntry = vi.fn();
const onHighlight = vi.fn();
const onWriteNote = vi.fn();

function show(brainId = "pa", name = "Shop") {
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <BrainPage brainId={brainId} name={name} onOpenEntry={onOpenEntry} onHighlight={onHighlight} onWriteNote={onWriteNote} />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  localStorage.clear();
  [onOpenEntry, onHighlight, onWriteNote].forEach((f) => f.mockReset());
  bpHead.mockReset().mockResolvedValue({
    name: "Shop", documents: 214, newLast30: 12, lastUsed: new Date(Date.now() - 2 * 3600_000).toISOString(),
  });
  bpDecisions.mockReset().mockResolvedValue({
    total: 2,
    domains: ["api", "db"],
    items: [
      { ref: "d2", kind: "decision", text: "Use JSON RPC", reason: "Typed", date: "2026-12-01T00:00:00.000Z", by: "Sam", domain: "api", replaced: null },
      { ref: "d1", kind: "decision", text: "Use REST", reason: null, date: "2026-11-01T00:00:00.000Z", by: "Sam", domain: "api", replaced: { date: "2026-12-01T00:00:00.000Z" } },
    ],
  });
  bpTopics.mockReset().mockResolvedValue({ tooLittle: true, count: 4 });
  bpUse.mockReset().mockResolvedValue({ since: "2026-10-01T00:00:00.000Z", top: [], neverCount: 0, never: [] });
  bpGaps.mockReset().mockResolvedValue({
    logText: true, count: 2, items: [{ text: "How to deploy?", words: ["deploy"], count: 2, last: "2026-12-20T00:00:00.000Z", callers: ["alice"] }],
  });
  bpGrowth.mockReset().mockResolvedValue({
    weeks: Array.from({ length: 26 }, (_, i) => ({ week: `2026-${String(i + 1).padStart(2, "0")}-01`, count: i === 25 ? 5 : 0 })),
    busiest: { week: "2026-26-01", count: 5 },
  });
  bpConnections.mockReset().mockResolvedValue({ items: [{ other: "pb", name: "Store", percent: 88 }] });
  sharedFn.mockReset().mockResolvedValue([
    { a: { kind: "note", ref: "n1", title: "Cart" }, b: { kind: "note", ref: "n2", title: "Basket" }, score: 0.9 },
  ]);
  bpOrigin.mockReset().mockResolvedValue({
    kinds: [{ kind: "session", count: 3, newest: "2026-10-20T00:00:00.000Z" }],
    sources: [{ source: "Codex sessions", count: 3, newest: "2026-10-20T00:00:00.000Z", stale: true, since: "2026-10-20T00:00:00.000Z" }],
  });
  bpSetLogText.mockReset().mockResolvedValue({ logQueryText: true });
});

test("loads only head, decisions and topics by default; other sections load when opened", async () => {
  show();
  expect(await screen.findByText(/214 documents, 12 new in 30 days, last used 2 hours ago/)).toBeInTheDocument();
  expect(screen.getByText("Too little for topics")).toBeInTheDocument();
  expect(bpHead).toHaveBeenCalledWith("pa");
  expect(bpDecisions).toHaveBeenCalledTimes(1);
  expect(bpTopics).toHaveBeenCalledTimes(1);
  expect(bpUse).not.toHaveBeenCalled();
  expect(bpGaps).not.toHaveBeenCalled();
  expect(bpGrowth).not.toHaveBeenCalled();
  expect(bpConnections).not.toHaveBeenCalled();
  expect(bpOrigin).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("button", { name: "What is used" }));
  expect(await screen.findByText(/Counting since/)).toBeInTheDocument();
  expect(screen.getByText("Nothing found in 30 days")).toBeInTheDocument();
  expect(bpUse).toHaveBeenCalledTimes(1);

  fireEvent.click(screen.getByRole("button", { name: "Growth" }));
  expect(await screen.findByText("Busiest week: 2026-26-01 (5)")).toBeInTheDocument();
  expect(document.querySelectorAll("svg rect")).toHaveLength(26);

  fireEvent.click(screen.getByRole("button", { name: "Connections" }));
  fireEvent.click(await screen.findByRole("button", { name: "What they share" }));
  expect(await screen.findByRole("button", { name: "Cart" })).toBeInTheDocument();
  expect(sharedFn).toHaveBeenCalledWith("pa", "pb");

  fireEvent.click(screen.getByRole("button", { name: "Where it comes from" }));
  expect(await screen.findByText("Codex sessions: nothing new since 20 October")).toBeInTheDocument();
});

test("whole page folding persists in localStorage", async () => {
  const first = show();
  await screen.findByText("Shop");
  fireEvent.click(screen.getByRole("button", { name: "Fold" }));
  expect(localStorage.getItem(BRAIN_FOLD_KEY)).toBe("1");
  expect(screen.getByRole("button", { name: "Show Shop" })).toBeInTheDocument();
  first.unmount();

  bpHead.mockClear();
  show();
  expect(screen.getByRole("button", { name: "Show Shop" })).toBeInTheDocument();
  expect(bpHead).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Show Shop" }));
  expect(localStorage.getItem(BRAIN_FOLD_KEY)).toBe("0");
  await waitFor(() => expect(bpHead).toHaveBeenCalledWith("pa"));
});

test("replaced decision is struck through and domain filter requests the domain", async () => {
  show();
  expect(await screen.findByText(/Replaced on/)).toBeInTheDocument();
  const old = screen.getByRole("button", { name: "Use REST" });
  expect(old.className).toContain("line-through");

  const select = screen.getByLabelText("Filter by domain");
  fireEvent.change(select, { target: { value: "api" } });
  await waitFor(() => expect(bpDecisions).toHaveBeenCalledWith("pa", { domain: "api", offset: 0 }));
});

test("gaps Write a note calls onWriteNote, hover highlights gap words, and off state shows Store the questions button", async () => {
  show();
  fireEvent.click(screen.getByRole("button", { name: "Gaps" }));
  const gapText = await screen.findByText("How to deploy?");
  fireEvent.mouseEnter(gapText);
  expect(onHighlight).toHaveBeenCalledWith({ words: ["deploy"] });
  fireEvent.click(screen.getByRole("button", { name: "Write a note" }));
  expect(onWriteNote).toHaveBeenCalledWith("How to deploy?");

  bpGaps.mockResolvedValue({ logText: false, count: 4, last: "2026-12-20T00:00:00.000Z" });
  const q = screen.getByRole("button", { name: "Gaps" });
  fireEvent.click(q);
  fireEvent.click(q);
  fireEvent.click(await screen.findByRole("button", { name: "Store the questions" }));
  await waitFor(() => expect(bpSetLogText).toHaveBeenCalledWith(true));
});

test("topic groups with the same name open independently", async () => {
  bpTopics.mockResolvedValue({
    tooLittle: false,
    total: 12,
    groups: [
      {
        name: "Same", count: 6,
        typical: [{ kind: "note", ref: "a1", title: "A1" }],
        members: [{ kind: "note", ref: "a1", title: "A1" }, { kind: "note", ref: "a2", title: "A2" }],
      },
      {
        name: "Same", count: 6,
        typical: [{ kind: "note", ref: "b1", title: "B1" }],
        members: [{ kind: "note", ref: "b1", title: "B1" }, { kind: "note", ref: "b2", title: "B2" }],
      },
    ],
  });
  show();
  const buttons = await screen.findAllByRole("button", { name: /Same/ });
  expect(buttons).toHaveLength(2);
  fireEvent.click(buttons[0]);
  expect(buttons[0]).toHaveAttribute("aria-expanded", "true");
  expect(buttons[1]).toHaveAttribute("aria-expanded", "false");
  expect(screen.getByRole("button", { name: "A2" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "B2" })).toBeNull();
});

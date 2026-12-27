import { expect, test, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { KnowledgeMap, MapKind } from "../../api/knowledge.js";

const points = vi.fn();
const shared = vi.fn();
const entryFn = vi.fn();
const contentFn = vi.fn();
const bpHead = vi.fn();
const bpDecisions = vi.fn();
const bpTopics = vi.fn();
const bpUse = vi.fn();
const bpGaps = vi.fn();
const bpGrowth = vi.fn();
const bpConnections = vi.fn();
const bpOrigin = vi.fn();
const bpSetLogText = vi.fn();
vi.mock("../../api/knowledge.js", () => ({ knowledge: {
  points: (...a: any[]) => points(...a), shared: (...a: any[]) => shared(...a),
  entry: (...a: any[]) => entryFn(...a), content: (...a: any[]) => contentFn(...a),
  brainPage: {
    head: (...a: any[]) => bpHead(...a), decisions: (...a: any[]) => bpDecisions(...a),
    topics: (...a: any[]) => bpTopics(...a), use: (...a: any[]) => bpUse(...a),
    gaps: (...a: any[]) => bpGaps(...a), growth: (...a: any[]) => bpGrowth(...a),
    connections: (...a: any[]) => bpConnections(...a), origin: (...a: any[]) => bpOrigin(...a),
    setLogText: (...a: any[]) => bpSetLogText(...a),
  },
} }));

import { BrainMap } from "./BrainMap.js";
import { clashes, cutName, layoutBrains } from "./layoutBrains.js";
import { layoutPoints, pointAt } from "./layoutPoints.js";

const projectsOf = (n: number) => Array.from({ length: n }, (_, i) => ({
  id: `p${i}`, name: `Project number ${i} with a long name`, documents: 1 + ((i * 37) % 400),
}));

test("a name keeps 28 characters on the map; a longer one is cut to 28 and …", () => {
  expect(cutName("a".repeat(28))).toBe("a".repeat(28));
  expect(cutName("a".repeat(29))).toBe(`${"a".repeat(28)}…`);
});

test.each([0, 1, 12, 13, 40, 60])("layoutBrains keeps %i projects apart and inside the frame", (n) => {
  const { w, h, main, nodes } = layoutBrains(projectsOf(n));
  expect(nodes).toHaveLength(n);
  const all = [main, ...nodes];
  for (let i = 0; i < all.length; i++) {
    const c = all[i];
    expect(c.x - c.r).toBeGreaterThanOrEqual(0);
    expect(c.x + c.r).toBeLessThanOrEqual(w);
    expect(c.label.x).toBeGreaterThanOrEqual(0);
    expect(c.label.x + c.label.w).toBeLessThanOrEqual(w);
    expect(c.y - c.r).toBeGreaterThanOrEqual(0);
    expect(c.label.y + c.label.h).toBeLessThanOrEqual(h);
    for (const o of all.slice(i + 1)) expect(clashes(c, o)).toBe(false);
  }
});

test("copies stand as dots around their project, inside the frame and off its name", () => {
  const list = [...projectsOf(14), ...Array.from({ length: 30 }, (_, i) => ({ id: `c${i}`, name: `Copy ${i}`, documents: 900, copyOf: i < 11 ? "p1" : "p2" }))];
  const { w, h, main, nodes, copies } = layoutBrains(list);
  expect(nodes).toHaveLength(14);
  expect(copies).toHaveLength(30);
  const all = [main, ...nodes];
  for (let i = 0; i < all.length; i++) for (const o of all.slice(i + 1)) expect(clashes(all[i], o)).toBe(false);
  for (const c of copies) {
    expect(c.x - c.r).toBeGreaterThanOrEqual(0);
    expect(c.x + c.r).toBeLessThanOrEqual(w);
    expect(c.y - c.r).toBeGreaterThanOrEqual(0);
    expect(c.y + c.r).toBeLessThanOrEqual(h);
    for (const { label: b } of all) expect(c.x > b.x && c.x < b.x + b.w && c.y > b.y && c.y < b.y + b.h).toBe(false);
    for (const o of copies) if (o !== c) expect(Math.hypot(o.x - c.x, o.y - c.y)).toBeGreaterThan(2 * c.r);
  }
});

test("the circle of a brain follows from its documents, main at least 40", () => {
  const { nodes, main } = layoutBrains([{ id: "a", name: "A", documents: 1 }, { id: "b", name: "B", documents: 400 }, { id: "c", name: "C", documents: 100 }], 9);
  expect(nodes.map((c) => c.id)).toEqual(["b", "c", "a"]);
  expect(nodes[0].r).toBeCloseTo(0.56 * 2.6 * 20 + 5, 5);
  expect(nodes[1].r).toBeCloseTo(0.56 * 2.6 * 10 + 5, 5);
  expect(nodes[2].r).toBe(12);
  expect(main.r).toBe(40);
});

const kinds0 = { decision: 0, rule: 0, note: 0, handoff: 0, session: 0, repo: 0, vault: 0, ticket: 0, chat: 0 };
const map: KnowledgeMap = {
  brains: [
    { projectId: null, name: "Main brain", documents: 9, kinds: { ...kinds0, vault: 9 }, newest: null },
    { projectId: "pa", name: "Shop", documents: 214, kinds: { ...kinds0, note: 214 }, newest: null },
    { projectId: "pb", name: "Store with a really long name", documents: 5, kinds: { ...kinds0, note: 5 }, newest: null },
  ],
  links: [
    { a: "main", b: "pa", strength: 0.5, kind: "main" },
    { a: "main", b: "pb", strength: 0.2, kind: "main" },
    { a: "pa", b: "pb", strength: 0.9, kind: "similar" },
  ],
  empty: 2,
};

const NOW = new Date().toISOString();
const OLD = "2020-01-01T00:00:00.000Z";
const LIST: [MapKind, string, string | null, string][] = [
  ["decision", "d0", "Use Postgres", NOW], ["decision", "d1", "Use Redis", NOW], ["decision", "d2", "Old decision", OLD],
  ["ticket", "t1", "Fix cart", NOW], ["note", "n1", "Pricing", NOW],
];
const entryOf = (kind: MapKind, ref: string, over: object = {}) => ({
  kind, ref, title: ref, date: NOW, until: null, by: "Sam", origin: "person", projectId: "pa", project: "Shop",
  about: { text: `text of ${ref}`, markdown: false }, holds: { pieces: 1, words: 3 }, use: { found: 0, last: null }, near: [], ...over,
});

const nameOf = (_k: string, ref: string, title: string | null) => title ?? ref;
const onChange = vi.fn();
const onOpenChat = vi.fn();
const onOpenTicket = vi.fn();
function show(initialProjectId: string | null = null, extra: object = {}, shown = map) {
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <BrainMap map={shown} initialProjectId={initialProjectId} nameOf={nameOf as any} onOpenChat={onOpenChat} onOpenTicket={onOpenTicket} onChange={onChange} {...extra} />
    </QueryClientProvider>,
  );
}
const svg = () => screen.getByRole("group", { name: /^Map of/ });
const countsOf = (list: typeof LIST) => [...list.reduce((m, p) => m.set(p[0], (m.get(p[0]) ?? 0) + 1), new Map<MapKind, number>())].map(([kind, count]) => ({ kind, count }));

// The svg has no size in jsdom: it is as large as its map, so a point of the map is a place on the screen.
let lay = layoutPoints(countsOf(LIST));
function fitScreen(list = LIST) {
  lay = layoutPoints(countsOf(list));
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(() => ({ left: 0, top: 0, right: lay.bounds.w, bottom: lay.bounds.h, x: 0, y: 0, width: lay.bounds.w, height: lay.bounds.h, toJSON: () => ({}) }));
}
const place = (kind: MapKind, i: number) => {
  const p = pointAt(lay.clouds.find((c) => c.kind === kind)!, i);
  return { clientX: p.x - lay.bounds.x, clientY: p.y - lay.bounds.y };
};

beforeEach(() => {
  localStorage.clear();
  [onChange, onOpenChat, onOpenTicket].forEach((f) => f.mockReset());
  points.mockReset().mockResolvedValue({ total: LIST.length, points: LIST });
  entryFn.mockReset().mockImplementation(async (kind: MapKind, ref: string) => entryOf(kind, ref));
  contentFn.mockReset().mockResolvedValue({ pieces: [], next: null });
  shared.mockReset().mockResolvedValue([
    { a: { kind: "note", ref: "n1", title: "Cart rules" }, b: { kind: "note", ref: "n2", title: "Basket rules" }, score: 0.93 },
  ]);
  bpHead.mockReset().mockResolvedValue({ name: "Shop", documents: 214, newLast30: 12, lastUsed: null });
  bpDecisions.mockReset().mockResolvedValue({ total: 0, domains: [], items: [] });
  bpTopics.mockReset().mockResolvedValue({ tooLittle: true, count: 0 });
  bpUse.mockReset().mockResolvedValue({ since: null, top: [], neverCount: 0, never: [] });
  bpGaps.mockReset().mockResolvedValue({ logText: false, count: 0, last: null });
  bpGrowth.mockReset().mockResolvedValue({ weeks: [], busiest: null });
  bpConnections.mockReset().mockResolvedValue({ items: [] });
  bpOrigin.mockReset().mockResolvedValue({ kinds: [], sources: [] });
  bpSetLogText.mockReset().mockResolvedValue({ logQueryText: true });
  fitScreen();
});
afterEach(() => vi.restoreAllMocks());

test("the first level shows every brain with its count, its documents as dots, and the projects without knowledge", () => {
  const { container } = show();
  const map1 = within(svg());
  expect(map1.getByRole("button", { name: "Main brain, 9 documents" })).toBeInTheDocument();
  expect(map1.getByRole("button", { name: "Shop, 214 documents" })).toBeInTheDocument();
  // The name is cut at 28 characters now (it was 18).
  expect(map1.getByText("Store with a really long nam…")).toBeInTheDocument();
  expect(map1.getByText("Store with a really long name", { selector: "title" })).toBeInTheDocument();
  expect(screen.getByText("2 projects have no knowledge and are not shown")).toBeInTheDocument();
  const dots = [...container.querySelectorAll("path")].map((p) => (p.getAttribute("d")!.match(/M/g) ?? []).length);
  expect(dots.sort((a, b) => a - b)).toEqual([5, 9, 214]);
});

test("a copy is a dot that says whose copy it is", async () => {
  const copy = { projectId: "pc", name: "Shop (try)", documents: 3, kinds: { ...kinds0, note: 3 }, newest: null, copyOf: "pa" };
  show(null, {}, { ...map, brains: [...map.brains, copy], links: [...map.links, { a: "pa", b: "pc", strength: 0.2, kind: "copy" }] });
  fireEvent.click(within(svg()).getByRole("button", { name: "Shop (try), 3 documents, a copy of Shop" }));
  await waitFor(() => expect(points).toHaveBeenCalledWith("pc"));
});

test("a project opens as the second level and the breadcrumb and Esc lead back", async () => {
  show();
  fireEvent.click(within(svg()).getByRole("button", { name: "Shop, 214 documents" }));
  expect(await screen.findByRole("group", { name: "Map of one brain" })).toBeInTheDocument();
  expect(points).toHaveBeenCalledWith("pa");
  await screen.findByText("Decisions, 3", { selector: "text" });
  expect(screen.getByText("Tickets, 1", { selector: "text" })).toBeInTheDocument();
  expect(screen.queryByText(/^Rules/, { selector: "text" })).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "All brains" }));
  expect(screen.getByRole("group", { name: "Map of brains" })).toBeInTheDocument();

  fireEvent.click(within(svg()).getByRole("button", { name: "Shop, 214 documents" }));
  await screen.findByRole("group", { name: "Map of one brain" });
  fireEvent.keyDown(svg(), { key: "Escape" });
  expect(screen.getByRole("group", { name: "Map of brains" })).toBeInTheDocument();
});

test("the main brain asks for main", async () => {
  show();
  fireEvent.click(within(svg()).getByRole("button", { name: "Main brain, 9 documents" }));
  await waitFor(() => expect(points).toHaveBeenCalledWith("main"));
});

test("every point is a dot in one path per kind and age, with no element per point", async () => {
  const { container } = show("pa");
  await screen.findByText("Decisions, 3", { selector: "text" });
  const paths = [...container.querySelectorAll("path[data-kind]")];
  expect(paths.map((p) => `${p.getAttribute("data-kind")}${p.getAttribute("data-band")}`).sort()).toEqual(["decision0", "decision2", "note0", "ticket0"]);
  const fresh = paths.find((p) => p.getAttribute("data-kind") === "decision" && p.getAttribute("data-band") === "0")!;
  expect(fresh.getAttribute("d")).toMatch(/^M[\d.-]+ [\d.-]+h0M[\d.-]+ [\d.-]+h0$/);
  expect(fresh.getAttribute("stroke-linecap")).toBe("round");
  expect(fresh.getAttribute("opacity")).toBe("1");
  expect(paths.find((p) => p.getAttribute("data-band") === "2")!.getAttribute("opacity")).toBe("0.3");
  expect(svg().querySelectorAll("circle")).toHaveLength(1); // the middle
});

test("a click on the place of a point opens its panel, a second click closes it", async () => {
  show("pa");
  await screen.findByText("Decisions, 3", { selector: "text" });
  fireEvent.click(svg(), place("decision", 0));
  const panel = await screen.findByRole("complementary", { name: "Entry" });
  expect(entryFn).toHaveBeenCalledWith("decision", "d0");
  expect(await within(panel).findByRole("heading", { name: "d0" })).toBeInTheDocument();
  expect(svg().querySelector("circle.stroke-primary")).not.toBeNull();
  await waitFor(() => expect(onChange).toHaveBeenLastCalledWith({ brain: "pa", entry: { kind: "decision", ref: "d0" } }));
  fireEvent.click(svg(), place("decision", 0));
  expect(screen.queryByRole("complementary", { name: "Entry" })).toBeNull();
  fireEvent.click(svg(), { clientX: 0, clientY: 0 });
  expect(screen.queryByRole("complementary", { name: "Entry" })).toBeNull();
});

test("hovering names the point in a label without a title", async () => {
  show("pa");
  await screen.findByText("Decisions, 3", { selector: "text" });
  fireEvent.pointerMove(svg(), place("ticket", 0));
  const label = screen.getByRole("tooltip");
  expect(label).toHaveTextContent("Fix cart");
  expect(label).toHaveTextContent("Ticket,");
  expect(label.querySelector("[title]")).toBeNull();
  expect(svg().querySelector("[data-ring]")).not.toBeNull();
  fireEvent.pointerMove(svg(), { clientX: 0, clientY: 0 });
  expect(screen.queryByRole("tooltip")).toBeNull();
});

test("find makes the others quiet, counts, and Enter opens the first", async () => {
  const { container } = show("pa");
  await screen.findByText("Decisions, 3", { selector: "text" });
  const field = screen.getByRole("textbox", { name: "Find in this brain" });
  fireEvent.change(field, { target: { value: "use post" } });
  expect(screen.getByText("1 found")).toBeInTheDocument();
  const quiet = [...container.querySelectorAll("path[data-kind]")].filter((p) => p.getAttribute("opacity") === "0.12");
  expect(quiet.length).toBeGreaterThan(0);
  expect(container.querySelector("path[data-kind=decision][data-band='0'][opacity='1']")).not.toBeNull();
  fireEvent.keyDown(field, { key: "Enter" });
  await waitFor(() => expect(entryFn).toHaveBeenCalledWith("decision", "d0"));
});

test("the keyboard moves between points, Enter opens, Escape goes back one step", async () => {
  show("pa");
  await screen.findByText("Decisions, 3", { selector: "text" });
  expect(svg()).toHaveAttribute("tabindex", "0");
  svg().focus();
  fireEvent.keyDown(svg(), { key: "ArrowRight" });
  const live = document.querySelector("[aria-live]")!;
  expect(live).toHaveTextContent("Use Postgres, Decision");
  fireEvent.keyDown(svg(), { key: "ArrowRight" });
  expect(live.textContent).not.toMatch(/^Use Postgres/);
  expect(svg().querySelector("[data-ring]")).not.toBeNull();
  fireEvent.keyDown(svg(), { key: "Enter" });
  await screen.findByRole("complementary", { name: "Entry" });
  fireEvent.keyDown(svg(), { key: "Escape" });
  expect(screen.queryByRole("complementary", { name: "Entry" })).toBeNull();
  expect(svg()).toHaveAttribute("aria-label", "Map of one brain");
  fireEvent.keyDown(svg(), { key: "Escape" });
  expect(screen.getByRole("group", { name: "Map of brains" })).toBeInTheDocument();
});

test("zoom stays between 1 and 8 times", async () => {
  show("pa");
  await screen.findByText("Decisions, 3", { selector: "text" });
  for (let i = 0; i < 8; i++) fireEvent.click(screen.getByRole("button", { name: "+" }));
  expect(svg()).toHaveAttribute("data-zoom", "8");
  fireEvent.click(screen.getByRole("button", { name: "Fit" }));
  expect(svg()).toHaveAttribute("data-zoom", "1");
  fireEvent.click(screen.getByRole("button", { name: "-" }));
  expect(svg()).toHaveAttribute("data-zoom", "1");
  fireEvent.wheel(svg(), { deltaY: -100, ...place("decision", 0) });
  expect(Number(svg().getAttribute("data-zoom"))).toBeGreaterThan(1);
});

test("from 4 times on the nearest names show, at most 60", async () => {
  const many: typeof LIST = Array.from({ length: 3000 }, (_, i) => ["note", `n${i}`, `Note ${i}`, NOW]);
  points.mockResolvedValue({ total: 3000, points: many });
  fitScreen(many);
  show("pa");
  await screen.findByText("Notes, 3000", { selector: "text" });
  expect(svg().querySelectorAll("[data-name]")).toHaveLength(0);
  for (let i = 0; i < 8; i++) fireEvent.click(screen.getByRole("button", { name: "+" }));
  const shown = [...svg().querySelectorAll("[data-name]")];
  expect(shown).toHaveLength(60);
  expect(shown[0].textContent).toMatch(/^Note \d+$/);
});

test("a reload with an entry in the address shows the same panel", async () => {
  show("pa", { initialEntry: { kind: "note", ref: "n1" } });
  expect(await screen.findByRole("heading", { name: "n1" })).toBeInTheDocument();
  expect(entryFn).toHaveBeenCalledWith("note", "n1");
});

test("near entries of this brain are joined by thin lines, those of another open there, Back returns", async () => {
  entryFn.mockImplementation(async (kind: MapKind, ref: string) => entryOf(kind, ref, ref === "d0" ? {
    near: [
      { kind: "decision", ref: "d1", title: "Use Redis", projectId: "pa", project: "Shop", score: 0.8 },
      { kind: "note", ref: "x9", title: "Elsewhere", projectId: "pb", project: "Store", score: 0.7 },
    ],
  } : ref === "x9" ? { projectId: "pb", project: "Store" } : {}));
  show("pa");
  await screen.findByText("Decisions, 3", { selector: "text" });
  fireEvent.click(svg(), place("decision", 0));
  const row = await screen.findByRole("button", { name: /Elsewhere/ });
  await waitFor(() => expect(svg().querySelectorAll("line.stroke-primary")).toHaveLength(1));
  fireEvent.click(row);
  await waitFor(() => expect(points).toHaveBeenCalledWith("pb"));
  fireEvent.click(await screen.findByRole("button", { name: "Back" }));
  expect(await screen.findByRole("heading", { name: "d0" })).toBeInTheDocument();
});

test("the plain list shows kinds and 50 points at a time", async () => {
  const many: typeof LIST = Array.from({ length: 120 }, (_, i) => ["note", `n${i}`, `Note ${i}`, NOW]);
  points.mockResolvedValue({ total: 120, points: many });
  show("pa");
  const list = within(await screen.findByRole("navigation", { name: "Points as a list" }));
  fireEvent.click(await list.findByRole("button", { name: "Notes, 120" }));
  expect(list.getAllByRole("button", { name: /^Note \d+$/ })).toHaveLength(50);
  fireEvent.click(list.getByRole("button", { name: "Show more" }));
  expect(list.getAllByRole("button", { name: /^Note \d+$/ })).toHaveLength(100);
  fireEvent.click(list.getByRole("button", { name: "Note 3" }));
  await waitFor(() => expect(entryFn).toHaveBeenCalledWith("note", "n3"));
});

test("a brain without points, loading and an error are said", async () => {
  points.mockResolvedValue({ total: 0, points: [] });
  const first = show("pa");
  expect(screen.getAllByRole("status")[0]).toHaveTextContent("Loading");
  expect(await screen.findByText("No knowledge in this brain yet")).toBeInTheDocument();
  first.unmount();
  points.mockRejectedValue(new Error("server down"));
  show("pa");
  expect(await screen.findByText("server down")).toBeInTheDocument();
});

test("a line between two projects lists what they share, each side opens the panel", async () => {
  const { container } = show();
  fireEvent.click(container.querySelector("[data-link='pa:pb']")!);
  const panel = await screen.findByRole("region", { name: "What they share" });
  fireEvent.click(await within(panel).findByRole("button", { name: "Basket rules" }));
  expect(shared).toHaveBeenCalledWith("pa", "pb");
  await waitFor(() => expect(entryFn).toHaveBeenCalledWith("note", "n2"));
});

test("one circle is in the tab order; arrows move to the neighbour and Enter opens", async () => {
  show();
  const stops = within(svg()).getAllByRole("button").filter((b) => b.getAttribute("tabindex") === "0");
  expect(stops).toHaveLength(1);
  stops[0].focus();
  fireEvent.keyDown(stops[0], { key: "ArrowDown" });
  const next = within(svg()).getAllByRole("button").find((b) => b.getAttribute("tabindex") === "0")!;
  expect(next).not.toBe(stops[0]);
  expect(document.activeElement).toBe(next);
  fireEvent.keyDown(next, { key: "Enter" });
  await screen.findByRole("group", { name: "Map of one brain" });
});

test("the same content is a plain list", () => {
  show();
  const list = within(screen.getByRole("navigation", { name: "Brains as a list" }));
  expect(list.getByRole("button", { name: "Shop, 214 documents" })).toBeInTheDocument();
  fireEvent.click(list.getByRole("button", { name: "What Shop and Store with a really long name share" }));
  expect(shared).toHaveBeenCalledWith("pa", "pb");
});

test("brain page shows when no point is chosen and returns when entry is closed", async () => {
  show("pa");
  expect(await screen.findByRole("complementary", { name: "Brain" })).toBeInTheDocument();
  await screen.findByText("Decisions, 3", { selector: "text" });
  fireEvent.click(svg(), place("decision", 0));
  expect(await screen.findByRole("complementary", { name: "Entry" })).toBeInTheDocument();
  expect(screen.queryByRole("complementary", { name: "Brain" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(await screen.findByRole("complementary", { name: "Brain" })).toBeInTheDocument();
});

test("pointing at a gap brightens matching points and leaves nothing quiet when no point matches", async () => {
  bpGaps.mockResolvedValue({
    logText: true,
    count: 2,
    items: [
      { text: "How about Postgres, or missing?", words: ["missing", "postgres"], count: 1, last: NOW, callers: ["alice"] },
      { text: "Totally unmatched", words: ["unmatched"], count: 1, last: NOW, callers: ["bob"] },
    ],
  });
  const { container } = show("pa");
  await screen.findByText("Decisions, 3", { selector: "text" });
  fireEvent.click(screen.getByRole("button", { name: "Gaps" }));

  const partial = await screen.findByText("How about Postgres, or missing?");
  fireEvent.mouseEnter(partial);
  expect(container.querySelectorAll("path[data-kind][opacity='0.12']").length).toBeGreaterThan(0);
  expect(container.querySelector("path[data-kind=decision][data-band='0'][opacity='1']")).not.toBeNull();
  fireEvent.mouseLeave(partial);
  expect(container.querySelectorAll("path[data-kind][opacity='0.12']")).toHaveLength(0);

  const none = screen.getByText("Totally unmatched");
  fireEvent.mouseEnter(none);
  expect(container.querySelectorAll("path[data-kind][opacity='0.12']")).toHaveLength(0);
});

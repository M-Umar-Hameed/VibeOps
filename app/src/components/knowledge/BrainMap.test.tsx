import { expect, test, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { KnowledgeMap } from "../../api/knowledge.js";

const brain = vi.fn();
const shared = vi.fn();
vi.mock("../../api/knowledge.js", () => ({ knowledge: { brain: (...a: any[]) => brain(...a), shared: (...a: any[]) => shared(...a) } }));

import { BrainMap } from "./BrainMap.js";
import { clashes, layoutBrains } from "./layoutBrains.js";

const projectsOf = (n: number) => Array.from({ length: n }, (_, i) => ({
  id: `p${i}`, name: `Project number ${i} with a long name`, documents: 1 + ((i * 37) % 400),
}));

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
  expect(new Set(nodes.map((c) => c.r)).size).toBeLessThanOrEqual(5);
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

test("layoutBrains grows the circle with the documents", () => {
  const { nodes } = layoutBrains([{ id: "a", name: "A", documents: 1 }, { id: "b", name: "B", documents: 400 }]);
  expect(nodes.map((c) => c.id)).toEqual(["b", "a"]);
  expect(nodes[0].r).toBeGreaterThan(nodes[1].r);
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

const nameOf = (_k: string, ref: string, title: string | null) => title ?? ref;
const onOpenEntry = vi.fn();
const onOpenKind = vi.fn();
function show(initialProjectId: string | null = null, shown = map) {
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <BrainMap map={shown} initialProjectId={initialProjectId} nameOf={nameOf as any} onOpenEntry={onOpenEntry} onOpenKind={onOpenKind} />
    </QueryClientProvider>,
  );
}
const svg = () => screen.getByRole("group", { name: /^Map of/ });

beforeEach(() => {
  onOpenEntry.mockReset();
  onOpenKind.mockReset();
  brain.mockReset().mockResolvedValue({
    projectId: "pa",
    kinds: [
      { kind: "decision", count: 2, entries: [{ kind: "decision", ref: "d1", title: "Use Postgres", date: "2026-01-01T00:00:00.000Z" }] },
      { kind: "ticket", count: 1, entries: [{ kind: "ticket", ref: "t1", title: "Fix cart", date: "2026-01-02T00:00:00.000Z" }] },
    ],
  });
  shared.mockReset().mockResolvedValue([
    { a: { kind: "note", ref: "n1", title: "Cart rules" }, b: { kind: "note", ref: "n2", title: "Basket rules" }, score: 0.93 },
  ]);
});

test("the first level shows every brain with its count, and the projects without knowledge", () => {
  show();
  const map1 = within(svg());
  expect(map1.getByRole("button", { name: "Main brain, 9 documents" })).toBeInTheDocument();
  expect(map1.getByRole("button", { name: "Shop, 214 documents" })).toBeInTheDocument();
  expect(map1.getByText("Store with a reall…")).toBeInTheDocument();
  expect(map1.getByText("Store with a really long name", { selector: "title" })).toBeInTheDocument();
  expect(screen.getByText("2 projects have no knowledge and are not shown")).toBeInTheDocument();
});

test("a copy is a dot that says whose copy it is", async () => {
  const copy = { projectId: "pc", name: "Shop (try)", documents: 3, kinds: { ...kinds0, note: 3 }, newest: null, copyOf: "pa" };
  show(null, { ...map, brains: [...map.brains, copy], links: [...map.links, { a: "pa", b: "pc", strength: 0.2, kind: "copy" }] });
  fireEvent.click(within(svg()).getByRole("button", { name: "Shop (try), 3 documents, a copy of Shop" }));
  await waitFor(() => expect(brain).toHaveBeenCalledWith("pc"));
});

test("a project opens as the second level and Main brain, the breadcrumb and Esc lead back", async () => {
  show();
  fireEvent.click(within(svg()).getByRole("button", { name: "Shop, 214 documents" }));
  expect(await screen.findByRole("group", { name: "Map of one brain" })).toBeInTheDocument();
  expect(brain).toHaveBeenCalledWith("pa");
  expect(await within(svg()).findByRole("button", { name: "Decisions, 2" })).toBeInTheDocument();
  expect(within(svg()).getByRole("button", { name: "Tickets, 1" })).toBeInTheDocument();
  expect(within(svg()).queryByRole("button", { name: /^Rules/ })).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "All brains" }));
  expect(screen.getByRole("group", { name: "Map of brains" })).toBeInTheDocument();

  fireEvent.click(within(svg()).getByRole("button", { name: "Shop, 214 documents" }));
  await screen.findByRole("group", { name: "Map of one brain" });
  fireEvent.keyDown(svg(), { key: "Escape" });
  expect(screen.getByRole("group", { name: "Map of brains" })).toBeInTheDocument();

  fireEvent.click(within(svg()).getByRole("button", { name: "Shop, 214 documents" }));
  await screen.findByRole("group", { name: "Map of one brain" });
  fireEvent.click(within(svg()).getByRole("button", { name: "Main brain" }));
  await waitFor(() => expect(brain).toHaveBeenCalledWith("main"));
});

test("an active project opens at its level", async () => {
  show("pa");
  expect(await screen.findByRole("group", { name: "Map of one brain" })).toBeInTheDocument();
  expect(screen.getByText("Shop", { selector: "span" })).toBeInTheDocument();
});

test("an entry and a kind are handed on", async () => {
  show("pa");
  await within(await screen.findByRole("group", { name: "Map of one brain" })).findByRole("button", { name: "Decisions, 2" });
  fireEvent.click(within(svg()).getByRole("button", { name: "Use Postgres" }));
  expect(onOpenEntry).toHaveBeenCalledWith(expect.objectContaining({ kind: "decision", ref: "d1" }), "Use Postgres");
  fireEvent.click(within(svg()).getByRole("button", { name: "Decisions, 2" }));
  expect(onOpenKind).toHaveBeenCalledWith("pa", "decision");
});

test("a line between two projects lists what they share, each side clickable", async () => {
  const { container } = show();
  fireEvent.click(container.querySelector("[data-link='pa:pb']")!);
  const panel = await screen.findByRole("region", { name: "What they share" });
  fireEvent.click(await within(panel).findByRole("button", { name: "Basket rules" }));
  expect(shared).toHaveBeenCalledWith("pa", "pb");
  expect(onOpenEntry).toHaveBeenCalledWith(expect.objectContaining({ ref: "n2" }), "Basket rules");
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

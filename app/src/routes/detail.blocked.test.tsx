import { expect, test, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { QueryClientProvider, QueryClient } from "@tanstack/react-query";

const get = vi.fn();
const search = vi.fn();
const addBlocker = vi.fn();
const removeBlocker = vi.fn();

vi.mock("../api/tickets.js", () => ({
  tickets: {
    get: (...a: any[]) => get(...a),
    update: vi.fn(),
    search: (...a: any[]) => search(...a),
    addBlocker: (...a: any[]) => addBlocker(...a),
    removeBlocker: (...a: any[]) => removeBlocker(...a),
  },
}));
vi.mock("../api/comments.js", () => ({ comments: { list: vi.fn(async () => []), add: vi.fn() } }));
vi.mock("../api/history.js", () => ({ history: { get: vi.fn(async () => []) } }));
vi.mock("../api/actors.js", () => ({ actors: { list: vi.fn(async () => []) } }));
vi.mock("../api/projects.js", () => ({ projects: { list: vi.fn(async () => [{ id: "p1", key: "P1", name: "Alpha Project" }]) } }));
vi.mock("../api/system.js", () => ({ system: { getMetrics: vi.fn(async () => ({ cpuLoad: 1, memoryUsed: 2 })) } }));
vi.mock("@tanstack/react-router", () => ({
  Link: (p: any) => <a href={p.to?.replace("$id", p.params?.id ?? "")} onClick={p.onClick}>{p.children}</a>,
  useLocation: () => ({ state: {} }),
}));

import { DetailScreen } from "./detail.js";

const wrap = (ui: any) => (
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{ui}</QueryClientProvider>
);

beforeEach(() => {
  vi.clearAllMocks();
  get.mockResolvedValue({
    id: "t1",
    projectId: "p1",
    title: "Target ticket",
    body: "body",
    status: "open",
    priority: "normal",
    assigneeId: null,
    version: 1,
    blockedBy: [{ id: "b1", title: "First blocker", status: "open" }],
  });
  search.mockResolvedValue({
    tickets: [
      { id: "t1", title: "Target ticket", status: "open" },
      { id: "b1", title: "First blocker", status: "open" },
      { id: "b2", title: "Second blocker", status: "open" },
    ],
    truncated: false,
  });
});

test("shows Waits for line with blocker link", async () => {
  render(wrap(<DetailScreen id="t1" />));
  await waitFor(() => expect(screen.getByText("Waits for")).toBeInTheDocument());
  const link = screen.getByRole("link", { name: "First blocker" });
  expect(link).toHaveAttribute("href", "/tickets/b1");
});

test("adds a blocker through search and removes an existing blocker", async () => {
  addBlocker.mockResolvedValueOnce([
    { id: "b1", title: "First blocker", status: "open" },
    { id: "b2", title: "Second blocker", status: "open" },
  ]);
  removeBlocker.mockResolvedValueOnce([]);

  render(wrap(<DetailScreen id="t1" />));
  await waitFor(() => expect(screen.getByRole("link", { name: "First blocker" })).toBeInTheDocument());

  fireEvent.click(screen.getByRole("button", { name: "Add" }));
  fireEvent.change(screen.getByRole("textbox", { name: "Search blocker ticket" }), { target: { value: "Second" } });

  await waitFor(() => expect(screen.getByRole("button", { name: /Second blocker/ })).toBeInTheDocument());
  fireEvent.click(screen.getByRole("button", { name: /Second blocker/ }));
  await waitFor(() => expect(addBlocker).toHaveBeenCalledWith("t1", "b2"));

  fireEvent.click(screen.getByRole("button", { name: "Remove First blocker" }));
  await waitFor(() => expect(removeBlocker).toHaveBeenCalledWith("t1", "b1"));
});

test("shows server error beside the Waits for action when adding fails", async () => {
  addBlocker.mockRejectedValueOnce(new Error("circle: Target ticket -> Second blocker -> Target ticket"));

  render(wrap(<DetailScreen id="t1" />));
  await waitFor(() => expect(screen.getByText("Waits for")).toBeInTheDocument());

  fireEvent.click(screen.getByRole("button", { name: "Add" }));
  fireEvent.change(screen.getByRole("textbox", { name: "Search blocker ticket" }), { target: { value: "Second" } });
  await waitFor(() => expect(screen.getByRole("button", { name: /Second blocker/ })).toBeInTheDocument());
  fireEvent.click(screen.getByRole("button", { name: /Second blocker/ }));

  expect(await screen.findByRole("alert")).toHaveTextContent("circle: Target ticket -> Second blocker -> Target ticket");
});

test("shows note under blocker search list when there are more than 20 hits or truncated", async () => {
  const many = Array.from({ length: 25 }, (_, i) => ({ id: `h${i}`, title: `Hit ${i}`, status: "open" }));
  search.mockResolvedValueOnce({ tickets: many, truncated: false });

  render(wrap(<DetailScreen id="t1" />));
  await waitFor(() => expect(screen.getByText("Waits for")).toBeInTheDocument());

  fireEvent.click(screen.getByRole("button", { name: "Add" }));
  const box = screen.getByRole("textbox", { name: "Search blocker ticket" });
  fireEvent.change(box, { target: { value: "Hit" } });

  expect(await screen.findByText("Showing the first 20. Type more of the title.")).toBeInTheDocument();
  expect(screen.getAllByRole("button", { name: /Hit / })).toHaveLength(20);

  search.mockResolvedValueOnce({ tickets: [{ id: "x1", title: "Trunc Hit", status: "open" }], truncated: true });
  fireEvent.change(box, { target: { value: "Trunc" } });
  expect(await screen.findByText("Trunc Hit")).toBeInTheDocument();
  expect(screen.getByText("Showing the first 20. Type more of the title.")).toBeInTheDocument();

  search.mockResolvedValueOnce({ tickets: [{ id: "x2", title: "Exact Hit", status: "open" }], truncated: false });
  fireEvent.change(box, { target: { value: "Exact" } });
  expect(await screen.findByText("Exact Hit")).toBeInTheDocument();
  expect(screen.queryByText("Showing the first 20. Type more of the title.")).toBeNull();
});

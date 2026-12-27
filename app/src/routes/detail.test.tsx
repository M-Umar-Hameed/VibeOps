import { expect, test, vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { QueryClientProvider, QueryClient } from "@tanstack/react-query";
import { StaleVersionError, NotFoundError } from "../api/errors.js";

const update = vi.fn();
vi.mock("../api/tickets.js", () => ({ tickets: {
  get: vi.fn(async () => ({ id: "t1", projectId: "p1", title: "T", body: "b", status: "open", priority: "normal", assigneeId: null, version: 1 })),
  update: (...a: any[]) => update(...a),
} }));
vi.mock("../api/comments.js", () => ({ comments: { list: vi.fn(async () => []), add: vi.fn() } }));
vi.mock("../api/history.js", () => ({ history: { get: vi.fn(async () => []) } }));
vi.mock("../api/actors.js", () => ({ actors: { list: vi.fn(async () => []) } }));
vi.mock("../api/projects.js", () => ({ projects: { list: vi.fn(async () => [{ id: "p1", key: "P1", name: "Alpha Project" }]) } }));
vi.mock("@tanstack/react-router", () => ({
  Link: (p: any) => <a className={p.className} onClick={p.onClick}>{p.children}</a>,
  useLocation: () => ({ state: {} }),
}));

import { DetailScreen } from "./detail.js";
import { SELECTED_TICKET_KEY } from "./forge/types.js";
import { BTN, BTN_MAIN } from "../lib/ui.js";
import { tickets } from "../api/tickets.js";
const wrap = (ui: any) => <QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>;

test("Changing status auto-saves with expectedVersion; a stale 409 shows the banner, reverts the select, and the same status can be retried", async () => {
  update.mockRejectedValueOnce(new StaleVersionError("stale version: expected 1, actual 2"));
  render(wrap(<DetailScreen id="t1" />));
  await waitFor(() => screen.getByText("T"));
  // Status select auto-saves on change (no separate Save button in this UI).
  fireEvent.change(screen.getByRole("combobox"), { target: { value: "closed" } });
  await waitFor(() => expect(update).toHaveBeenCalledWith("t1", 1, { status: "closed" }));
  await waitFor(() => expect(screen.getByText(/changed elsewhere/)).toBeInTheDocument());
  const select = screen.getByRole("combobox") as HTMLSelectElement;
  await waitFor(() => expect(select.value).toBe("open"));
  await waitFor(() => expect(select.disabled).toBe(false));
  update.mockResolvedValueOnce({ id: "t1", status: "closed", version: 2 });
  fireEvent.change(select, { target: { value: "closed" } });
  await waitFor(() => expect(update).toHaveBeenCalledTimes(2));
  expect(update).toHaveBeenLastCalledWith("t1", 1, { status: "closed" });
});

test("Open in Forge writes SELECTED_TICKET_KEY", async () => {
  localStorage.clear();
  render(wrap(<DetailScreen id="t1" />));
  await waitFor(() => screen.getByText("T"));
  fireEvent.click(screen.getByText("Open in Forge"));
  expect(localStorage.getItem(SELECTED_TICKET_KEY)).toBe("t1");
});

test("Open in Forge is the filled button only while the ticket is not closed", async () => {
  const closed = { id: "t1", projectId: "p1", title: "T", body: "b", status: "closed", priority: "normal", assigneeId: null, version: 1 };
  const open = render(wrap(<DetailScreen id="t1" />));
  await waitFor(() => screen.getByText("T"));
  expect(screen.getByText("Open in Forge").className).toBe(BTN_MAIN);
  open.unmount();
  (tickets.get as any).mockResolvedValueOnce(closed);
  render(wrap(<DetailScreen id="t1" />));
  await waitFor(() => screen.getByText("T"));
  expect(screen.getByText("Open in Forge").className).toBe(BTN);
});

test("the comment field stands after the history and does not cover it", async () => {
  render(wrap(<DetailScreen id="t1" />));
  await waitFor(() => screen.getByText("T"));
  // The field stands at the end of the column and never lies over the page.
  expect(screen.getByPlaceholderText(/Comment/).closest(".sticky, .fixed")).toBeNull();
  expect(screen.getByText("History").compareDocumentPosition(screen.getByPlaceholderText(/Comment/)) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

test("A non-version 409 shows the server reason and reverts the status select", async () => {
  update.mockRejectedValueOnce(new StaleVersionError("verification required before close"));
  render(wrap(<DetailScreen id="t1" />));
  await waitFor(() => screen.getByText("T"));
  fireEvent.change(screen.getByRole("combobox"), { target: { value: "closed" } });
  await waitFor(() => expect(screen.getByText("verification required before close")).toBeInTheDocument());
  expect(screen.queryByText(/changed elsewhere/)).toBeNull();
  expect((screen.getByRole("combobox") as HTMLSelectElement).value).toBe("open");
});

test("planned and review tickets show their real status in the select", async () => {
  const { tickets } = await import("../api/tickets.js");
  (tickets.get as any).mockResolvedValueOnce({ id: "t1", title: "T", body: "b", status: "review", priority: "normal", assigneeId: null, version: 1 });
  render(wrap(<DetailScreen id="t1" />));
  await waitFor(() => screen.getByText("T"));
  expect((screen.getByRole("combobox") as HTMLSelectElement).value).toBe("review");
});

test("A failed comment post shows the reason inline and keeps the text", async () => {
  const { comments } = await import("../api/comments.js");
  (comments.add as any).mockRejectedValueOnce(new Error("body must be a string"));
  render(wrap(<DetailScreen id="t1" />));
  await waitFor(() => screen.getByText("T"));
  fireEvent.change(screen.getByPlaceholderText(/Comment/), { target: { value: "hello" } });
  fireEvent.click(screen.getByRole("button", { name: "Add comment" }));
  await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("body must be a string"));
  expect((screen.getByPlaceholderText(/Comment/) as HTMLTextAreaElement).value).toBe("hello");
});

test("A failed brief export shows the server reason", async () => {
  vi.doMock("../settings.js", () => ({ getSettings: async () => ({ baseUrl: "http://x", apiKey: "k" }) }));
  const f = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(JSON.stringify({ error: "ticket t1" }), { status: 404 }));
  render(wrap(<DetailScreen id="t1" />));
  await waitFor(() => screen.getByText("T"));
  fireEvent.click(screen.getByText("Export brief"));
  await waitFor(() => expect(screen.getByText("ticket t1")).toBeInTheDocument());
  f.mockRestore();
});

test("The status select is locked while a status save is in flight", async () => {
  let release!: (v: unknown) => void;
  update.mockImplementationOnce(() => new Promise((r) => { release = r; }));
  render(wrap(<DetailScreen id="t1" />));
  await waitFor(() => screen.getByText("T"));
  fireEvent.change(screen.getByRole("combobox"), { target: { value: "in_progress" } });
  await waitFor(() => expect(screen.getByRole("combobox")).toBeDisabled());
  release({ id: "t1", version: 2 });
  await waitFor(() => expect(screen.getByRole("combobox")).not.toBeDisabled());
});

test("The status select keeps a visible keyboard focus ring", async () => {
  render(wrap(<DetailScreen id="t1" />));
  await waitFor(() => screen.getByText("T"));
  expect(screen.getByRole("combobox").className).toContain("focus-visible:ring-1");
});

test("The status select follows a status changed elsewhere", async () => {
  const { tickets } = await import("../api/tickets.js");
  const qc = new QueryClient();
  render(<QueryClientProvider client={qc}><DetailScreen id="t1" /></QueryClientProvider>);
  await waitFor(() => screen.getByText("T"));
  expect((screen.getByRole("combobox") as HTMLSelectElement).value).toBe("open");
  (tickets.get as any).mockResolvedValueOnce({ id: "t1", title: "T", body: "b", status: "in_progress", priority: "normal", assigneeId: null, version: 2 });
  await qc.invalidateQueries({ queryKey: ["ticket"] });
  await waitFor(() => expect((screen.getByRole("combobox") as HTMLSelectElement).value).toBe("in_progress"));
});

test("The project shows by name, not id", async () => {
  render(wrap(<DetailScreen id="t1" />));
  await waitFor(() => expect(screen.getByText("Alpha Project")).toBeInTheDocument());
});

test("An unknown ticket id shows Ticket not found", async () => {
  (tickets.get as any).mockRejectedValueOnce(new NotFoundError("ticket not found"));
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><DetailScreen id="t404" /></QueryClientProvider>);
  expect(await screen.findByRole("alert")).toHaveTextContent("Ticket not found");
});

test("ticket page shows no placeholder knowledge panel", async () => {
  render(wrap(<DetailScreen id="t1" />));
  await waitFor(() => screen.getByText("T"));
  expect(screen.queryByText(/RAG Insights/)).toBeNull();
  expect(screen.queryByText(/Analyzing Nodes/)).toBeNull();
  expect(screen.queryByText(/I\/O WAIT/)).toBeNull();
});

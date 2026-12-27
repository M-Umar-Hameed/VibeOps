import { expect, test, vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { QueryClientProvider, QueryClient } from "@tanstack/react-query";
import { StaleVersionError } from "../api/errors.js";

const update = vi.fn();
const get = vi.fn();
vi.mock("../api/tickets.js", () => ({ tickets: { update: (...a: any[]) => update(...a), get: (...a: any[]) => get(...a) } }));

import { SpecEditor } from "./SpecEditor.js";

test("after a version conflict the kept draft saves against the fresh version", async () => {
  update.mockRejectedValueOnce(new StaleVersionError("stale version: expected 1, actual 2"));
  update.mockResolvedValueOnce({ id: "t1", version: 3 });
  get.mockResolvedValue({ id: "t1", title: "T", status: "open", body: "theirs", version: 2 });
  render(<QueryClientProvider client={new QueryClient()}><SpecEditor ticket={{ id: "t1", title: "T", status: "open", body: "v1", version: 1 }} /></QueryClientProvider>);
  fireEvent.click(screen.getByText("Edit spec"));
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "mine" } });
  fireEvent.click(screen.getByText("Save"));
  await waitFor(() => screen.getByText(/changed elsewhere/));
  await waitFor(() => expect(get).toHaveBeenCalled());
  fireEvent.click(screen.getByText("Save"));
  await waitFor(() => expect(update).toHaveBeenLastCalledWith("t1", 2, { body: "mine" }));
});

// Tickets are written as Markdown; the folded text may end inside a code block.
test("the spec is shown formatted, also when the fold cuts a code block", () => {
  const body = ["## Order", "", "Sort by `lastUsed`.", "", ...Array.from({ length: 8 }, (_, i) => `- point ${i}`), "", "```ts", ...Array.from({ length: 10 }, (_, i) => `const v${i} = ${i};`), "```"].join("\n");
  render(<QueryClientProvider client={new QueryClient()}><SpecEditor ticket={{ id: "t1", title: "T", status: "open", body, version: 1 }} /></QueryClientProvider>);
  expect(screen.getByRole("heading", { name: "Order" })).toBeInTheDocument();
  expect(screen.getByText("lastUsed").tagName).toBe("CODE");
  expect(screen.queryByText(/```/)).toBeNull();
  expect(screen.getByText(/v1 =/)).toBeInTheDocument();
  expect(screen.queryByText(/v9 =/)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Show all" }));
  expect(screen.getByText(/v9 =/)).toBeInTheDocument();
});

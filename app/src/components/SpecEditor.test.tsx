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

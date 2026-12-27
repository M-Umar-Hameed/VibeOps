import { expect, test, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { QueryClientProvider, QueryClient } from "@tanstack/react-query";

const nav = vi.fn();
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => nav }));
vi.mock("../../context/project.js", () => ({ useProject: () => ({ projects: [], activeProjectId: null }) }));
vi.mock("../../api/tickets.js", () => ({ tickets: { search: async () => ({ tickets: [
  { id: "aaaaaaaa-1", title: "One", status: "open" },
  { id: "bbbbbbbb-2", title: "Two", status: "open" },
], truncated: false }) } }));

import { TopBar } from "./TopBar.js";

async function type() {
  render(<QueryClientProvider client={new QueryClient()}><TopBar /></QueryClientProvider>);
  const field = screen.getByRole("textbox", { name: "Search tickets" });
  field.focus();
  fireEvent.change(field, { target: { value: "o" } });
  await screen.findByRole("button", { name: /One/ });
  return field;
}

test("the arrows move through the results and Esc gives the focus back", async () => {
  const field = await type();
  const [one, two] = [screen.getByRole("button", { name: /One/ }), screen.getByRole("button", { name: /Two/ })];
  fireEvent.keyDown(field, { key: "ArrowDown" });
  expect(one).toHaveFocus();
  fireEvent.keyDown(one, { key: "ArrowDown" });
  expect(two).toHaveFocus();
  fireEvent.keyDown(two, { key: "ArrowUp" });
  fireEvent.keyDown(one, { key: "ArrowUp" });
  expect(field).toHaveFocus();
  fireEvent.keyDown(field, { key: "ArrowDown" });
  fireEvent.keyDown(one, { key: "Escape" });
  expect(field).toHaveFocus();
  expect(screen.queryByRole("button", { name: /One/ })).toBeNull();
});

test("the search field says that it finds tickets", () => {
  render(<QueryClientProvider client={new QueryClient()}><TopBar /></QueryClientProvider>);
  expect(screen.getByRole("textbox", { name: "Search tickets" }).getAttribute("placeholder")).toBe("Search tickets");
});

test("Enter in the field opens the first result", async () => {
  const field = await type();
  fireEvent.keyDown(field, { key: "Enter" });
  expect(nav).toHaveBeenCalledWith({ to: "/tickets/$id", params: { id: "aaaaaaaa-1" } });
});

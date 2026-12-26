import { expect, test, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import { QueryClientProvider, QueryClient } from "@tanstack/react-query";

const list = vi.fn();
vi.mock("../api/actors.js", () => ({ actors: { list: (...a: any[]) => list(...a) } }));

import { Avatar } from "./Avatar.js";

const wrap = (ui: any) => <QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>;

beforeEach(() => {
  list.mockReset().mockResolvedValue([
    { id: "h1", name: "octocat", kind: "human", role: "admin" },
    { id: "a1", name: "Bot", kind: "agent", role: "member" },
  ]);
});

test("an agent gets its initials, and nothing is asked from the web", async () => {
  list.mockResolvedValue([{ id: "a1", name: "review-bot 2", kind: "agent", role: "member" }]);
  render(wrap(<Avatar actorId="a1" />));
  expect(await screen.findByText("RB")).toBeInTheDocument();
  expect(screen.queryByRole("img")).toBeNull();
});

test("a person gets the initials too, no picture from outside", async () => {
  render(wrap(<Avatar actorId="h1" />));
  expect(await screen.findByText("O")).toBeInTheDocument();
  expect(screen.queryByRole("img")).toBeNull();
});

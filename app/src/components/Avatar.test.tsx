import { expect, test, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import { QueryClientProvider, QueryClient } from "@tanstack/react-query";

const list = vi.fn();
const identity = vi.fn();
vi.mock("../api/actors.js", () => ({ actors: { list: (...a: any[]) => list(...a) } }));
vi.mock("../api/git.js", () => ({ git: { identity: (...a: any[]) => identity(...a) } }));

import { Avatar } from "./Avatar.js";
import { fireEvent } from "@testing-library/react";

const wrap = (ui: any) => <QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>;

beforeEach(() => {
  list.mockReset().mockResolvedValue([
    { id: "h1", name: "octocat", kind: "human", role: "admin" },
    { id: "a1", name: "Bot", kind: "agent", role: "member" },
  ]);
  identity.mockReset().mockResolvedValue({ name: "octocat" });
});

test("human actor renders github avatar", async () => {
  render(wrap(<Avatar actorId="h1" />));
  await waitFor(() => {
    const img = screen.getByAltText("octocat") as HTMLImageElement;
    expect(img.src).toBe("https://github.com/octocat.png");
  });
});

test("an agent gets its initials, and nothing is asked from the web", async () => {
  list.mockResolvedValue([{ id: "a1", name: "review-bot 2", kind: "agent", role: "member" }]);
  render(wrap(<Avatar actorId="a1" />));
  expect(await screen.findByText("RB")).toBeInTheDocument();
  expect(screen.queryByRole("img")).toBeNull();
});

test("a human without a git identity gets the initials", async () => {
  identity.mockResolvedValue({ name: null });
  render(wrap(<Avatar actorId="h1" />));
  expect(await screen.findByText("O")).toBeInTheDocument();
  expect(screen.queryByRole("img")).toBeNull();
});

test("a picture that cannot be loaded is replaced by the initials", async () => {
  render(wrap(<Avatar actorId="h1" />));
  fireEvent.error(await screen.findByAltText("octocat"));
  expect(await screen.findByText("O")).toBeInTheDocument();
});

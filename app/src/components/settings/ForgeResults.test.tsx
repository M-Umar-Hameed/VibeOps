import { expect, test, vi, beforeEach } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import { QueryClientProvider, QueryClient } from "@tanstack/react-query";

const apiFetch = vi.fn();
vi.mock("../../api/client.js", () => ({ apiFetch: (...a: any[]) => apiFetch(...a) }));

import { ForgeResults } from "./ForgeResults.js";

const wrap = (ui: any) => (
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    {ui}
  </QueryClientProvider>
);

beforeEach(() => {
  apiFetch.mockReset();
});

test("renders table with percentages, minutes, and cause words", async () => {
  apiFetch.mockImplementation((path: string) => {
    if (path === "/system/agents") return Promise.resolve({ sinceDays: 14 });
    if (path === "/forge/results?days=14") {
      return Promise.resolve([
        {
          lane: "lane-a",
          model: "model-one",
          tickets: 110,
          firstTry: 58,
          passed: 90,
          medianMinutes: 6.5,
          mostRefused: "reviewer",
        },
        {
          lane: "lane-b",
          model: null,
          tickets: 5,
          firstTry: 3,
          passed: 4,
          medianMinutes: null,
          mostRefused: null,
        },
      ]);
    }
    return Promise.resolve({});
  });

  render(wrap(<ForgeResults />));

  await waitFor(() => expect(screen.getByText("Results of the Forge")).toBeInTheDocument());
  expect(screen.getByText("last 14 days")).toBeInTheDocument();
  expect(screen.getByText("lane-a / model-one")).toBeInTheDocument();
  expect(screen.getByText("53% (58 of 110)")).toBeInTheDocument();
  expect(screen.getByText("6.5")).toBeInTheDocument();
  expect(screen.getByText("the reviewer found blocking issues")).toBeInTheDocument();
  expect(screen.getByText("lane-b")).toBeInTheDocument();
  expect(screen.getByText("60% (3 of 5)")).toBeInTheDocument();
  expect(screen.queryByText("few tickets")).not.toBeInTheDocument();
  expect(apiFetch).toHaveBeenCalledWith("/forge/results?days=14");
});

test("marks rows with fewer than 5 tickets in quiet colour and leaves 5 normal", async () => {
  apiFetch.mockImplementation((path: string) => {
    if (path === "/system/agents") return Promise.resolve({ sinceDays: 30 });
    if (path === "/forge/results?days=30") {
      return Promise.resolve([
        { lane: "lane-five", model: "m", tickets: 5, firstTry: 2, passed: 3, medianMinutes: 4, mostRefused: "checks" },
        { lane: "lane-four", model: "m", tickets: 4, firstTry: 1, passed: 2, medianMinutes: 2, mostRefused: "gate" },
      ]);
    }
    return Promise.resolve({});
  });

  render(wrap(<ForgeResults />));

  const rowFive = (await screen.findByText("lane-five / m")).closest("tr")!;
  const rowFour = screen.getByText("lane-four / m").closest("tr")!;
  expect(within(rowFive).queryByText("few tickets")).not.toBeInTheDocument();
  expect(rowFive.className).toContain("text-on-surface");
  expect(within(rowFour).getByText("few tickets")).toBeInTheDocument();
  expect(rowFour.className).toContain("text-outline");
});

test("renders nothing when there are no runs", async () => {
  apiFetch.mockImplementation((path: string) => {
    if (path === "/system/agents") return Promise.resolve({ sinceDays: 7 });
    if (path === "/forge/results?days=7") return Promise.resolve([]);
    return Promise.resolve({});
  });

  const { container } = render(wrap(<ForgeResults />));
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/forge/results?days=7"));
  expect(screen.queryByText("Results of the Forge")).not.toBeInTheDocument();
  expect(container.textContent).toBe("");
});

test("shows server error text when /forge/results fails and defaults to 30 days when sinceDays is missing", async () => {
  apiFetch.mockImplementation((path: string) => {
    if (path === "/system/agents") return Promise.resolve({});
    if (path === "/forge/results?days=30") return Promise.reject(new Error("projectId must be a uuid"));
    return Promise.resolve({});
  });

  render(wrap(<ForgeResults />));
  expect(await screen.findByText("Results unavailable: projectId must be a uuid")).toBeInTheDocument();
  expect(apiFetch).toHaveBeenCalledWith("/forge/results?days=30");
});

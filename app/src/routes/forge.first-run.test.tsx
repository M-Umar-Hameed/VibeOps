import { expect, test, vi, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { QueryClientProvider, QueryClient } from "@tanstack/react-query";

const apiFetch = vi.fn();
vi.mock("../api/client.js", () => ({ apiFetch: (...a: any[]) => apiFetch(...a) }));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ to, className, children }: any) => <a href={to} className={className}>{children}</a>,
}));

const { mockState } = vi.hoisted(() => ({ mockState: { activeProjectId: "p1" as string | null } }));
vi.mock("../context/project.js", () => ({
  useProject: () => ({ projects: [], activeProjectId: mockState.activeProjectId, setActiveProject: () => {}, refreshProjects: async () => {} }),
}));

import { ForgeScreen } from "./forge.js";

const wrap = (ui: any) => <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{ui}</QueryClientProvider>;

function serveAgents(agents: unknown[]) {
  apiFetch.mockImplementation(async (path: string) => {
    if (path === "/forge/agents") return agents;
    if (path === "/projects") return [{ id: "p1", key: "inbox" }];
    if (path.startsWith("/tickets")) return [];
    if (path === "/forge/skills" || path === "/actors") return [];
    if (path.split("?")[0] === "/forge/runs") return [];
    if (path.startsWith("/settings/")) return { value: "" };
    return {};
  });
}

beforeEach(() => {
  mockState.activeProjectId = "p1";
  apiFetch.mockReset();
  window.localStorage.clear();
});

test("with no agent that has a role: the line says so, Run it is off, Save as draft works", async () => {
  serveAgents([]);
  render(wrap(<ForgeScreen />));
  const textarea = await screen.findByPlaceholderText(/Describe the work/i);
  fireEvent.change(textarea, { target: { value: "Fix the header" } });

  expect(await screen.findByText(/No agent is set up yet\./)).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Set one up" })).toHaveAttribute("href", "/settings?tab=ai");
  expect(screen.getByRole("button", { name: /Run it/i })).toBeDisabled();
  expect(screen.getByRole("button", { name: /Save as draft/i })).toBeEnabled();
});

test("with an agent that has a role: no line, and Run it is on", async () => {
  serveAgents([{ name: "WorkGPT", roles: ["work"] }]);
  render(wrap(<ForgeScreen />));
  const textarea = await screen.findByPlaceholderText(/Describe the work/i);
  fireEvent.change(textarea, { target: { value: "Fix the header" } });

  expect(await screen.findByRole("combobox", { name: "Model" })).toBeInTheDocument();
  expect(screen.queryByText(/No agent is set up yet/)).toBeNull();
  expect(screen.getByRole("button", { name: /Run it/i })).toBeEnabled();
});

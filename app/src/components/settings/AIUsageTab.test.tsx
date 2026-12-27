import { expect, test, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import { QueryClientProvider, QueryClient } from "@tanstack/react-query";

const apiFetch = vi.fn();
vi.mock("../../api/client.js", () => ({ apiFetch: (...a: any[]) => apiFetch(...a) }));
// Link renders outside a RouterProvider in these tests
vi.mock("@tanstack/react-router", () => ({ Link: (p: any) => <a href={p.to}>{p.children}</a> }));

import { AIUsageTab } from "./AIUsageTab.js";
const wrap = (ui: any) => (
  <QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>
);

beforeEach(() => {
  apiFetch.mockReset().mockImplementation((path: string) => {
    if (path === "/system/agents") {
      return Promise.resolve({
        sinceDays: 7,
        agents: [
          {
            agent: "claude",
            connected: true,
            account: "dev@example.com",
            plan: "pro",
            authMode: "oauth",
            tokens: { inputTokens: 1_000_000, outputTokens: 300_000, totalTokens: 1_300_000, sessions: 12 },
          },
          {
            agent: "antigravity",
            connected: true,
            account: null,
            authMode: "oauth",
            note: "account not exposed locally",
            tokens: null,
          },
          {
            agent: "codex",
            connected: false,
            account: null,
            authMode: "unknown",
            tokens: null,
          },
        ],
      });
    }
    if (path === "/system/ai-usage") {
      return Promise.resolve({ overview: { totalTokens: 0, totalCost: 0 }, usage: [], agents: [] });
    }
    return Promise.resolve({});
  });
});

test("renders real accounts and observed tokens from /system/agents", async () => {
  render(wrap(<AIUsageTab />));

  await waitFor(() => expect(screen.getByText("dev@example.com")).toBeInTheDocument());
  // "1.3M" renders both in the Overview total and the per-agent row.
  expect(screen.getAllByText("1.3M").length).toBe(2);
  expect(screen.getByText("account not exposed locally")).toBeInTheDocument();
  expect(screen.getByText("Not connected")).toBeInTheDocument();
  expect(
    screen.getByText(/Usage observed by VibeOps from local session logs/),
  ).toBeInTheDocument();
});

test("antigravity shows an em dash when it exposes no token counts", async () => {
  render(wrap(<AIUsageTab />));
  await waitFor(() => expect(screen.getByText("dev@example.com")).toBeInTheDocument());
  expect(screen.getAllByText("None").length).toBeGreaterThan(0);
});

test("shows an honest empty state instead of mock usage numbers", async () => {
  render(wrap(<AIUsageTab />));
  await waitFor(() => expect(screen.getByText(/Nothing logged yet/)).toBeInTheDocument());
  expect(screen.queryByText(/Claude 3.5 Sonnet/)).not.toBeInTheDocument();
  expect(screen.queryByText(/Provider Token Quotas/)).not.toBeInTheDocument();
});

test("Overview shows the real sum of observed agent tokens, not a fake total", async () => {
  render(wrap(<AIUsageTab />));
  await waitFor(() => expect(screen.getByText("Tokens observed (7d)")).toBeInTheDocument());
  // 1,300,000 (claude) + 0 (antigravity/codex have no tokens) = 1.3M
  // "1.3M" also appears in the per-agent Coding Agents row, so scope to the overview card.
  expect(screen.getByText("Tokens observed (7d)").nextSibling?.textContent).toBe("1.3M");
  expect(screen.queryByText("2.87M")).not.toBeInTheDocument();
  expect(screen.queryByText(/vs last week/)).not.toBeInTheDocument();
  expect(screen.queryByText("$14.23")).not.toBeInTheDocument();
  expect(screen.queryByText(/Cost-Optimized/)).not.toBeInTheDocument();
});

test("hides agent sessions line when there are no sessions in 7 days", async () => {
  render(wrap(<AIUsageTab />));
  await waitFor(() => expect(screen.getByText("Tokens observed (7d)")).toBeInTheDocument());
  expect(screen.queryByText(/in 7 days/)).not.toBeInTheDocument();
  expect(screen.queryByText(/No agent sessions recorded yet/)).not.toBeInTheDocument();
  expect(screen.queryByText("42")).not.toBeInTheDocument();
  expect(screen.queryByText(/Top Agent Engines/)).not.toBeInTheDocument();
  expect(screen.queryByText(/Antigravity \(Gemini\)/)).not.toBeInTheDocument();
});

test("Overview sums tokens across multiple agents", async () => {
  apiFetch.mockReset().mockImplementation((path: string) => {
    if (path === "/system/agents") {
      return Promise.resolve({
        sinceDays: 7,
        agents: [
          {
            agent: "claude",
            connected: true,
            account: "a@example.com",
            authMode: "oauth",
            tokens: { inputTokens: 500_000, outputTokens: 100_000, totalTokens: 600_000, sessions: 5 },
          },
          {
            agent: "codex",
            connected: true,
            account: "b@example.com",
            authMode: "oauth",
            tokens: { inputTokens: 300_000, outputTokens: 100_000, totalTokens: 400_000, sessions: 3 },
          },
        ],
      });
    }
    if (path === "/system/ai-usage") {
      return Promise.resolve({ overview: {}, usage: [], agents: [] });
    }
    return Promise.resolve({});
  });

  render(wrap(<AIUsageTab />));
  // 600,000 + 400,000 = 1,000,000 -> "1.0M"
  await waitFor(() => expect(screen.getByText("1.0M")).toBeInTheDocument());
});

test("renders By Ticket list when perTicket data is present", async () => {
  apiFetch.mockReset().mockImplementation((path: string) => {
    if (path === "/system/ai-usage") {
      return Promise.resolve({
        overview: {}, usage: [], agents: [],
        perTicket: [
          { ticketId: "t-1", title: "Implement Auth", tokens: 12000, calls: 5 },
          { ticketId: "t-2", title: "Fix Dashboard", tokens: 5000, calls: 2 },
        ]
      });
    }
    return Promise.resolve({ agents: [] });
  });

  render(wrap(<AIUsageTab />));
  await waitFor(() => expect(screen.getByText("By ticket (Top 10 by tokens)")).toBeInTheDocument());
  expect(screen.getByText("Implement Auth")).toBeInTheDocument();
  expect(screen.getByText("12.0K tokens")).toBeInTheDocument();
  expect(screen.getByText("5 calls")).toBeInTheDocument();
  expect(screen.getByText("Fix Dashboard")).toBeInTheDocument();
  expect(screen.getByText("5.0K tokens")).toBeInTheDocument();
  expect(screen.getByText("2 calls")).toBeInTheDocument();
});

test("subscription accounts show runs and limit hits per account", async () => {
  const base = apiFetch.getMockImplementation()!;
  apiFetch.mockImplementation((path: string, opts?: any) => path === "/relay/accounts"
    ? Promise.resolve({ runsActive: false, lanes: [{ agent: "claude", kind: "claude", canCheckLogin: true, copiesClaudeSettings: true, recent: [], accounts: [{ id: "main", label: "Main", configDir: "C:/a", priority: 1, state: { limitHits: 1 }, runs: 3, lastRunAt: null }] }] })
    : base(path, opts));
  render(wrap(<AIUsageTab />));
  await waitFor(() => expect(screen.getByText("claude / Main")).toBeInTheDocument());
  expect(screen.getByText("3 runs, 1 limit hits")).toBeInTheDocument();
});

test("with no agent connected and nothing counted, the head says there are no logs and an idle agent says No logs", async () => {
  apiFetch.mockReset().mockImplementation((path: string) => Promise.resolve(path !== "/system/agents" ? { agents: [] } : {
    sinceDays: 7,
    counting: false,
    agents: [{
      agent: "codex",
      connected: false,
      account: null,
      authMode: "unknown",
      tokens: { inputTokens: 0, outputTokens: 0, totalTokens: 0, sessions: 0, freshTokens: 0, cacheReadTokens: 0 },
    }],
  }));
  render(wrap(<AIUsageTab />));
  expect(await screen.findByText("No session logs of coding agents found on this computer")).toBeInTheDocument();
  expect(screen.queryByText(/Tokens observed/)).toBeNull();
  expect(screen.getByText("No logs")).toBeInTheDocument();
  expect(screen.queryByText("0 fresh / 0 cache")).toBeNull();
});

test("a failed usage fetch shows an unavailable state instead of zero tokens", async () => {
  apiFetch.mockReset().mockRejectedValue(new Error("Failed to fetch"));
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><AIUsageTab /></QueryClientProvider>);
  expect(await screen.findByText(/Usage unavailable: Failed to fetch/)).toBeInTheDocument();
  expect(screen.queryByText(/Tokens observed/)).toBeNull();
  expect(screen.queryByText("No coding agents detected")).toBeNull();
  expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
});

test("says that it counts, asks again, and then shows every account and today", async () => {
  const tokens = (totalTokens: number, today = 0) => ({ inputTokens: totalTokens, outputTokens: 0, totalTokens, sessions: 1, today });
  const agy = { agent: "antigravity", connected: true, account: null, authMode: "oauth", note: "n", tokens: null };
  let asked = 0;
  apiFetch.mockImplementation((path: string) => Promise.resolve(path !== "/system/agents" ? {} : ++asked === 1
    ? { sinceDays: 7, counting: true, agents: [agy] }
    : { sinceDays: 7, counting: false, agents: [{ ...agy, tokens: tokens(5_000_000, 2_000_000), accounts: [{ label: "Work", tokens: tokens(4_000_000, 2_000_000) }, { label: "Home", tokens: tokens(1_000_000) }] }] }));
  render(wrap(<AIUsageTab />));
  expect((await screen.findAllByText("Counting")).length).toBe(2);
  expect(await screen.findByText("Work: 4.0M, today 2.0M", undefined, { timeout: 4000 })).toBeInTheDocument();
  expect(screen.getByText("Home: 1.0M")).toBeInTheDocument();
  expect(screen.getByText("today 2.0M")).toBeInTheDocument();
});

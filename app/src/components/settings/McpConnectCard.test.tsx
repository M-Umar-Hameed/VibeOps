import { expect, test, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const apiFetch = vi.fn();
vi.mock("../../api/client.js", () => ({ apiFetch: (...a: any[]) => apiFetch(...a) }));

import { McpConnectCard } from "./McpConnectCard.js";

test("shows the member-key notice once the config has loaded", async () => {
  apiFetch.mockResolvedValue({
    url: "http://127.0.0.1:8787/mcp",
    claudeCode: { command: "claude mcp add --transport http vibeops http://127.0.0.1:8787/mcp" },
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <McpConnectCard />
    </QueryClientProvider>,
  );
  await waitFor(() =>
    expect(screen.getByText("The agent gets a member key. It cannot approve or promote.")).toBeInTheDocument(),
  );
});

test("the Claude Code command is shown whole, with the note about the key and the Copy button beside it", async () => {
  const command = "claude mcp add --transport http vibeops http://127.0.0.1:8787/mcp --header \"Authorization: Bearer <your key>\"";
  apiFetch.mockResolvedValue({ url: "http://127.0.0.1:8787/mcp", claudeCode: { command } });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <McpConnectCard />
    </QueryClientProvider>,
  );
  const block = await screen.findByRole("group", { name: "Claude Code command" });
  expect(block).toHaveTextContent(command);
  expect(block).toHaveClass("break-all");
  expect(screen.getByText("Copy puts your key into the command.")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: /Copy$/ })).toBeInTheDocument();
});

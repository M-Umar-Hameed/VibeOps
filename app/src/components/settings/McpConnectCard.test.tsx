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
    cursor: { path: "", snippet: {} },
    gemini: { path: "", snippet: {} },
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

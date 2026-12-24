import { expect, test, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";

const apiFetch = vi.fn();
vi.mock("../../api/client.js", () => ({ apiFetch: (...a: any[]) => apiFetch(...a) }));
vi.mock("../../settings.js", () => ({
  getSettings: async () => ({ baseUrl: "http://localhost:8787", apiKey: "owner-key" }),
  DEFAULT_BASE_URL: "http://localhost:41787",
  saveSettings: async () => {},
  detectLocalNode: async () => null,
}));
vi.mock("../../api/projects.js", () => ({ projects: { list: async () => [] } }));
vi.mock("./BrowserGrantsCard.js", () => ({ BrowserGrantsCard: () => null }));
vi.mock("./ActorsCard.js", () => ({ ActorsCard: () => null }));

import { LocalNodeTab } from "./LocalNodeTab.js";
import { queryClient } from "../../lib/queryClient.js";

beforeEach(() => {
  apiFetch.mockReset();
});

test("the extension button copies the member key from /mcp/extension-key, not the settings key", async () => {
  const writeText = vi.fn(async (_text: string) => {});
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  apiFetch.mockResolvedValue({ apiKey: "member-key" });

  render(<LocalNodeTab rejected={false} />);
  fireEvent.click(screen.getByRole("button", { name: /Copy key for the extension/ }));

  await waitFor(() => expect(writeText).toHaveBeenCalledWith("member-key"));
  expect(apiFetch).toHaveBeenCalledWith("/mcp/extension-key", {});
  expect(writeText).not.toHaveBeenCalledWith("owner-key");
});

// The banner about a refused key goes only when a query succeeds, so saving asks the failed ones again.
test("Save asks the failed queries again", async () => {
  const fn = vi.fn(async () => { if (fn.mock.calls.length === 1) throw new Error("refused"); return 1; });
  const { QueryObserver } = await import("@tanstack/react-query");
  const off = new QueryObserver(queryClient, { queryKey: ["failed-one"], queryFn: fn, retry: false }).subscribe(() => {});
  await waitFor(() => expect(queryClient.getQueryState(["failed-one"])?.status).toBe("error"));
  render(<LocalNodeTab rejected={true} />);
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(fn).toHaveBeenCalledTimes(2));
  off();
});

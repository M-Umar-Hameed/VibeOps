import { expect, test, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";

const apiFetch = vi.fn();
const projectsList = vi.fn();
vi.mock("../../api/client.js", () => ({ apiFetch: (...a: any[]) => apiFetch(...a) }));
vi.mock("../../settings.js", () => ({
  getSettings: async () => ({ baseUrl: "http://localhost:8787", apiKey: "owner-key" }),
  DEFAULT_BASE_URL: "http://localhost:41787",
  saveSettings: async () => {},
  detectLocalNode: async () => null,
}));
vi.mock("../../api/projects.js", () => ({ projects: { list: (...a: any[]) => projectsList(...a) } }));
vi.mock("./BrowserGrantsCard.js", () => ({ BrowserGrantsCard: () => null }));
vi.mock("./ActorsCard.js", () => ({ ActorsCard: () => null }));
vi.mock("./StorageSection.js", () => ({ StorageSection: () => null }));

import { LocalNodeTab } from "./LocalNodeTab.js";
import { queryClient } from "../../lib/queryClient.js";

beforeEach(() => {
  localStorage.clear();
  apiFetch.mockReset();
  projectsList.mockReset().mockResolvedValue([]);
  queryClient.removeQueries();
});

test("Need a key is shown only while the connection is not ok", async () => {
  projectsList.mockRejectedValue(new Error("down"));
  render(<LocalNodeTab rejected={false} />);
  expect(await screen.findByText("Not connected")).toBeInTheDocument();
  expect(screen.getByText("Need a key?")).toBeInTheDocument();
});

test("Need a key is hidden while the connection is ok", async () => {
  render(<LocalNodeTab rejected={false} />);
  expect(await screen.findByText("Connected")).toBeInTheDocument();
  expect(screen.queryByText("Need a key?")).toBeNull();
});

test("Copy of the key command says Copied for a moment", async () => {
  projectsList.mockRejectedValue(new Error("down"));
  const writeText = vi.fn(async (_text: string) => {});
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  render(<LocalNodeTab rejected={false} />);
  fireEvent.click(await screen.findByRole("button", { name: "Copy" }));
  expect(writeText).toHaveBeenCalledWith("npm run key");
  expect(await screen.findByRole("button", { name: "Copied" })).toBeInTheDocument();
  await waitFor(() => expect(screen.getByRole("button", { name: "Copy" })).toBeInTheDocument(), { timeout: 3000 });
});

test("a clipboard that refuses the key command says why", async () => {
  projectsList.mockRejectedValue(new Error("down"));
  const writeText = vi.fn(async () => { throw new Error("Clipboard is blocked"); });
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  render(<LocalNodeTab rejected={false} />);
  fireEvent.click(await screen.findByRole("button", { name: "Copy" }));
  expect(await screen.findByText("Clipboard is blocked")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Copy" })).toBeInTheDocument();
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

const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const HOUR = 3600_000;
const backup = (status: object) => apiFetch.mockImplementation(async (path: string) => (path === "/system/backup" ? status : {}));

test("the last export shows its age, with the file as its title", async () => {
  backup({ lastLocalExport: { at: ago(2 * HOUR), path: "D:/export.json" }, lastExportError: { at: ago(3 * HOUR), error: "old" } });
  render(<LocalNodeTab rejected={false} />);
  expect(await screen.findByText("2 hours ago")).toHaveAttribute("title", "D:/export.json");
  expect(apiFetch).toHaveBeenCalledWith("/system/backup", {});
});

test("no export yet is said", async () => {
  backup({ lastLocalExport: null });
  render(<LocalNodeTab rejected={false} />);
  expect(await screen.findByText("None yet")).toBeInTheDocument();
});

test("a failure newer than the last export is shown with its reason", async () => {
  backup({ lastLocalExport: { at: ago(48 * HOUR), path: "D:/export.json" }, lastExportError: { at: ago(HOUR), error: "disk full" } });
  render(<LocalNodeTab rejected={false} />);
  expect(await screen.findByText("Failed 1 hour ago: disk full")).toBeInTheDocument();
});

test("background notifications switch starts on and stores its value when toggled", async () => {
  backup({ lastLocalExport: null });
  render(<LocalNodeTab rejected={false} />);
  await screen.findByText("None yet");
  const toggle = screen.getByLabelText("Notifications when VibeOps is in the background") as HTMLInputElement;
  expect(toggle).toBeChecked();
  fireEvent.click(toggle);
  expect(toggle).not.toBeChecked();
  expect(localStorage.getItem("vibeops.notify")).toBe("false");
  fireEvent.click(toggle);
  expect(toggle).toBeChecked();
  expect(localStorage.getItem("vibeops.notify")).toBe("true");
});

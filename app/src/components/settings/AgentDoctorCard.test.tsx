import { expect, test, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { QueryClientProvider, QueryClient } from "@tanstack/react-query";

const apiFetch = vi.fn();
vi.mock("../../api/client.js", () => ({ apiFetch: (...a: any[]) => apiFetch(...a) }));

import { AgentDoctorCard } from "./AgentDoctorCard.js";
const wrap = (ui: any) => <QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>;

beforeEach(() => {
  apiFetch.mockReset();
});

test("lists agent health and lets the user re-run checks", async () => {
  apiFetch.mockImplementation((path: string) => {
    if (path === "/forge/doctor") return Promise.resolve([
      { name: "fable", binary: "claude", probe: { ok: true }, auth: { known: true, connected: true }, lastChecked: "2026-07-18T00:00:00.000Z" },
      { name: "mykimi", binary: "kimi", probe: { ok: true }, auth: { known: false, connected: null }, lastChecked: "2026-07-18T00:00:00.000Z" },
    ]);
    if (path === "/forge/doctor?fresh=true") return Promise.resolve([
      { name: "fable", binary: "claude", probe: { ok: false, error: "renamed" }, auth: { known: true, connected: true }, lastChecked: "2026-07-18T00:05:00.000Z" },
      { name: "mykimi", binary: "kimi", probe: { ok: true }, auth: { known: false, connected: null }, lastChecked: "2026-07-18T00:05:00.000Z" },
    ]);
    return Promise.resolve([]);
  });

  const { container } = render(wrap(<AgentDoctorCard />));
  
  expect(screen.getByText(/stores no passwords/i)).toBeInTheDocument();
  
  await waitFor(() => expect(screen.getByText("fable")).toBeInTheDocument());
  expect(screen.getAllByText(/claude/).length).toBeGreaterThan(0);
  expect(screen.getByText("mykimi")).toBeInTheDocument();
  
  // Expand claude
  const detailsSummaries = screen.getAllByText("How to connect");
  fireEvent.click(detailsSummaries[0]);
  
  expect(screen.getByText("claude login")).toBeInTheDocument();
  expect(screen.getByText("claude login").tagName).toBe("CODE");
  
  // Expand kimi
  fireEvent.click(detailsSummaries[1]);
  expect(screen.getByText(/Authenticate this CLI in your terminal the way its provider expects/i)).toBeInTheDocument();

  expect(container.textContent).not.toMatch(/sk-|ey[A-Za-z0-9_-]{10,}/);

  fireEvent.click(screen.getByRole("button", { name: /run checks/i }));
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/forge/doctor?fresh=true"));
  await waitFor(() => expect(screen.getByText("renamed")).toBeInTheDocument());
});

test("shows a red dot and register command for an unregistered mcp lane", async () => {
  apiFetch.mockImplementation((path: string) => {
    if (path === "/forge/doctor") return Promise.resolve([
      {
        name: "agy",
        binary: "agy",
        probe: { ok: true },
        auth: { known: false, connected: null },
        mcp: { registered: false, addCommand: 'agy mcp add --header "Authorization: Bearer <key>" vibeops http://127.0.0.1:8787/mcp' },
        lastChecked: "2026-07-18T00:00:00.000Z",
      },
    ]);
    return Promise.resolve([]);
  });

  const { container } = render(wrap(<AgentDoctorCard />));
  await waitFor(() => expect(screen.getByText("agy")).toBeInTheDocument());

  const dot = container.querySelector(".bg-red-500");
  expect(dot).toBeInTheDocument();

  expect(screen.getByText("MCP not registered")).toBeInTheDocument();

  const detailsSummary = screen.getByText("How to connect");
  fireEvent.click(detailsSummary);

  expect(screen.getByText(/agy mcp add/i)).toBeInTheDocument();
});

test("surfaces a doctor failure instead of claiming there are no agents", async () => {
  apiFetch.mockRejectedValue(new Error("relay config at C:/x/relay.json is not valid JSON"));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

  render(<QueryClientProvider client={client}><AgentDoctorCard /></QueryClientProvider>);

  await waitFor(() => expect(screen.getByText(/is not valid JSON/)).toBeInTheDocument());
  expect(screen.queryByText(/No agent program found on this computer/)).not.toBeInTheDocument(); // empty-list text reworded: no agent program, plus the model and key paths
});

test("Run checks re-detects first, and shows why when that fails", async () => {
  apiFetch.mockImplementation((path: string) =>
    path === "/forge/doctor" ? Promise.resolve([]) : Promise.reject(new Error("forbidden")));

  render(wrap(<AgentDoctorCard />));
  await waitFor(() => expect(screen.getByText(/No agent program found on this computer/)).toBeInTheDocument()); // empty-list text reworded: no agent program, plus the model and key paths

  const button = screen.getByRole("button", { name: /run checks/i });
  await waitFor(() => expect(button).not.toBeDisabled());
  fireEvent.click(button);

  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/relay/bootstrap", expect.objectContaining({ method: "POST" })));
  await waitFor(() => expect(screen.getByText("forbidden")).toBeInTheDocument());
});

test("a lane with a key and a local model do not ask for a sign-in", async () => {
  const row = { probe: { ok: true }, lastChecked: "2026-07-18T00:00:00.000Z" };
  apiFetch.mockImplementation((path: string) => Promise.resolve(path === "/forge/doctor" ? [
    { ...row, name: "openrouter", binary: "openrouter", needs: "key", auth: { known: true, connected: true } },
    { ...row, name: "kimi-api", binary: "kimi-api", needs: "key", auth: { known: true, connected: false } },
    { ...row, name: "my-model", binary: "claude", needs: "nothing", auth: { known: false, connected: null } },
  ] : []));

  render(wrap(<AgentDoctorCard />));

  expect(await screen.findByText("Key saved")).toBeInTheDocument();
  expect(screen.getByText("No key saved")).toBeInTheDocument();
  expect(screen.getByText("No sign-in needed")).toBeInTheDocument();
  expect(screen.getAllByText("How to connect")).toHaveLength(2);
  expect(screen.queryByText("claude login")).toBeNull();
});

test("Run checks says which agents it removed from relay.json", async () => {
  apiFetch.mockImplementation((path: string, opts?: any) => {
    if (path === "/relay/bootstrap" && opts?.method === "POST") return Promise.resolve({ config: {}, added: [], removed: ["codex", "kimi"] });
    return Promise.resolve([]);
  });

  render(wrap(<AgentDoctorCard />));
  const button = screen.getByRole("button", { name: /run checks/i });
  await waitFor(() => expect(button).not.toBeDisabled());
  fireEvent.click(button);

  await waitFor(() => expect(screen.getByText("Removed from relay.json (program not found on this machine): codex, kimi")).toBeInTheDocument());
});

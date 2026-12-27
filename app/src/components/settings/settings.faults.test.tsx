import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, within, fireEvent, waitFor, act } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { AuthError, ApiError } from "../../api/errors.js";

const mocks = vi.hoisted(() => ({
  apiFetch: vi.fn(),
  getSettings: vi.fn(),
  saveSettings: vi.fn(),
  detectLocalNode: vi.fn(),
  listProjects: vi.fn(),
  dialogAvailable: vi.fn(),
  pickFolder: vi.fn(),
  openRepoFolder: vi.fn(),
  setActiveProject: vi.fn(),
  refreshProjects: vi.fn(),
}));

vi.mock("../../api/client.js", () => ({ apiFetch: (...a: any[]) => mocks.apiFetch(...a) }));
vi.mock("../../settings.js", () => ({
  getSettings: () => mocks.getSettings(),
  saveSettings: (s: any) => mocks.saveSettings(s),
  detectLocalNode: () => mocks.detectLocalNode(),
  DEFAULT_BASE_URL: "http://localhost:41787",
}));
vi.mock("../../api/projects.js", () => ({
  projects: { list: () => mocks.listProjects(), create: vi.fn() },
}));
vi.mock("../../lib/native-dialog.js", () => ({
  dialogAvailable: () => mocks.dialogAvailable(),
  pickFolder: () => mocks.pickFolder(),
  openRepoFolder: (p: string) => mocks.openRepoFolder(p),
}));
vi.mock("../../context/project.js", () => ({
  useProject: () => ({
    projects: [{ id: "p1", key: "PRJ", name: "Alpha", createdAt: "", repoPath: "/repos/alpha" }],
    activeProjectId: null,
    setActiveProject: mocks.setActiveProject,
    refreshProjects: mocks.refreshProjects,
  }),
}));
vi.mock("@tanstack/react-router", () => ({
  Link: (p: any) => <a href={p.to}>{p.children}</a>,
  useLocation: () => ({ pathname: "/" }),
}));
vi.mock("./ActorsCard.js", () => ({ ActorsCard: () => null }));
vi.mock("./StorageSection.js", () => ({ StorageSection: () => null }));

import { AIUsageTab } from "./AIUsageTab.js";
import { LocalNodeTab } from "./LocalNodeTab.js";
import { BrowserGrantsCard } from "./BrowserGrantsCard.js";
import { ProjectVaultCard } from "./ProjectVaultCard.js";
import { Sidebar } from "../layout/Sidebar.js";
import { ProjectContextMenu } from "../layout/ProjectContextMenu.js";
import { queryClient as sharedQueryClient } from "../../lib/queryClient.js";

function wrap(ui: ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>);
}

beforeEach(() => {
  localStorage.clear();
  sharedQueryClient.removeQueries();
  mocks.apiFetch.mockReset().mockResolvedValue({});
  mocks.getSettings.mockReset().mockResolvedValue({ baseUrl: "http://localhost:41787", apiKey: "old" + "-k" });
  mocks.saveSettings.mockReset().mockResolvedValue(undefined);
  mocks.detectLocalNode.mockReset().mockResolvedValue(null);
  mocks.listProjects.mockReset().mockResolvedValue([]);
  mocks.dialogAvailable.mockReset().mockResolvedValue(true);
  mocks.pickFolder.mockReset().mockResolvedValue(null);
  mocks.openRepoFolder.mockReset().mockResolvedValue(undefined);
  mocks.setActiveProject.mockReset();
  mocks.refreshProjects.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("settings and usage faults", () => {
  it("sums agent session rows by running/passed/failed and hides the line when empty (finding 1)", async () => {
    mocks.apiFetch.mockImplementation(async (path: string) => {
      if (path === "/system/agents") return { sinceDays: 7, agents: [], counting: false };
      if (path === "/system/ai-usage") {
        return {
          overview: { totalTokens: 0, totalCost: 0 },
          usage: [],
          agents: [
            { agentName: "claude", status: "running", count: 1 },
            { agentName: "codex", status: "running", count: 1 },
            { agentName: "claude", status: "passed", count: 1 },
          ],
          perTicket: [],
        };
      }
      return {};
    });

    const { unmount } = wrap(<AIUsageTab />);
    expect(await screen.findByText("3 in 7 days, 2 running now, 1 passed, 0 failed")).toBeInTheDocument();
    expect(screen.queryByText(/handed to you/)).not.toBeInTheDocument();
    unmount();

    mocks.apiFetch.mockImplementation(async (path: string) => {
      if (path === "/system/agents") return { sinceDays: 7, agents: [], counting: false };
      if (path === "/system/ai-usage") return { overview: {}, usage: [], agents: [], perTicket: [] };
      return {};
    });

    wrap(<AIUsageTab />);
    await screen.findByText("No session logs of coding agents found on this computer");
    expect(screen.queryByText("Tokens observed (7d)")).not.toBeInTheDocument();
    expect(screen.queryByText(/in 7 days/)).not.toBeInTheDocument();
    expect(screen.queryByText(/No agent sessions recorded yet/)).not.toBeInTheDocument();
  });

  it("Find the local server saves the key it found (finding 2)", async () => {
    const oldKey = "old" + "-k";
    const foundKey = "found" + "-k";
    let saved = { baseUrl: "http://localhost:41787", apiKey: oldKey };
    mocks.getSettings.mockImplementation(async () => ({ ...saved }));
    mocks.saveSettings.mockImplementation(async (s) => { saved = { ...s }; });
    mocks.detectLocalNode.mockResolvedValue({ baseUrl: "http://127.0.0.1:41787", apiKey: foundKey });
    mocks.listProjects.mockImplementation(async () => {
      if (saved.apiKey !== foundKey) throw new AuthError("refused");
      return [];
    });

    wrap(<LocalNodeTab rejected={false} />);
    expect(await screen.findByText("Key refused")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Find the local server" }));

    await waitFor(() => expect(screen.getByText("Connected")).toBeInTheDocument());
    expect(mocks.saveSettings).toHaveBeenLastCalledWith({ baseUrl: "http://127.0.0.1:41787", apiKey: foundKey });
    expect(screen.queryByText("Key refused")).not.toBeInTheDocument();
  });

  it("shows Counting on the headline and reports failed agent log counts (finding 3)", async () => {
    mocks.apiFetch.mockImplementation(async (path: string) => {
      if (path === "/system/agents") {
        return {
          sinceDays: 7,
          counting: true,
          failed: ["claude"],
          agents: [
            { agent: "claude", connected: true, account: "a@example.com", authMode: "oauth", tokens: null },
          ],
        };
      }
      if (path === "/system/ai-usage") return { overview: {}, usage: [], agents: [], perTicket: [] };
      return {};
    });

    wrap(<AIUsageTab />);
    const headline = await screen.findByText("Tokens observed (7d)");
    expect(headline.nextSibling?.textContent).toBe("Counting");
    expect(screen.getByText("Could not read the logs of claude")).toBeInTheDocument();
  });

  it("marks estimated logged usage and labels the top-10 ticket list (finding 4)", async () => {
    mocks.apiFetch.mockImplementation(async (path: string) => {
      if (path === "/system/agents") return { sinceDays: 7, counting: false, agents: [] };
      if (path === "/system/ai-usage") {
        return {
          overview: {},
          usage: [
            { provider: "p1", model: "m-est", tokens: 1200, cost: 0, estimatedTokens: 1200 },
            { provider: "p1", model: "m-exact", tokens: 500, cost: 0, estimatedTokens: 0 },
          ],
          agents: [],
          perTicket: [{ ticketId: "t1", title: "Sample ticket", tokens: 1700, calls: 2 }],
        };
      }
      return {};
    });

    wrap(<AIUsageTab />);
    expect(await screen.findByText("By ticket (Top 10 by tokens)")).toBeInTheDocument();
    expect(screen.getByText("1.2K tokens (estimated)")).toBeInTheDocument();
    expect(screen.getByText("500 tokens")).toBeInTheDocument();
  });

  it("validates browser grant origins, normalizes slashes, and keeps input on error (finding 5)", async () => {
    mocks.apiFetch.mockImplementation(async (path: string, opts?: any) => {
      if (path === "/settings/browserGrants" && !opts) return { value: "[]" };
      if (path === "/settings/browserGrants" && opts?.method === "PATCH") {
        throw new Error("save refused");
      }
      return {};
    });

    wrap(<BrowserGrantsCard />);
    const input = await screen.findByLabelText("Origin") as HTMLInputElement;
    const allow = screen.getByRole("button", { name: "Allow" });

    fireEvent.change(input, { target: { value: "github.com" } });
    fireEvent.click(allow);

    expect(await screen.findByText("Enter a full address like https://github.com")).toBeInTheDocument();
    expect(input.value).toBe("github.com");
    expect(mocks.apiFetch.mock.calls.find(([p, o]) => p === "/settings/browserGrants" && o?.method === "PATCH")).toBeUndefined();

    fireEvent.change(input, { target: { value: "https://GitHub.com/" } });
    fireEvent.click(allow);

    await waitFor(() => expect(screen.getByText("save refused")).toBeInTheDocument());
    expect(input.value).toBe("https://GitHub.com/");
    const patch = mocks.apiFetch.mock.calls.find(([p, o]) => p === "/settings/browserGrants" && o?.method === "PATCH");
    expect(patch?.[1].body.value).toBe(JSON.stringify([{ origin: "https://github.com", mode: "act" }]));
  });

  it("shows indexing status, polls every 2s until vaultPath updates, disables Save, and shows error (finding 6)", async () => {
    let serverPath = "/old/vault";
    let rejectPut = false;
    let resolvePut!: () => void;
    let holdPut = false;

    mocks.apiFetch.mockImplementation((path: string, opts?: any) => {
      if (path === "/projects/p1/vault") {
        return Promise.resolve({ projectId: "p1", vaultPath: serverPath, isRunning: true, indexedCount: 1, lastSync: null, error: null });
      }
      if (path === "/projects/p1/settings/vault.path" && opts?.method === "PUT") {
        if (rejectPut) return Promise.reject(new Error("folder missing"));
        if (holdPut) return new Promise<void>((r) => { resolvePut = r; });
        return Promise.resolve({});
      }
      return Promise.resolve({});
    });

    wrap(<ProjectVaultCard projectId="p1" projectName="Alpha" />);
    expect(await screen.findByText("/old/vault")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    const input = screen.getByLabelText("Vault path");
    fireEvent.change(input, { target: { value: "/new/vault" } });

    holdPut = true;
    const saveBtn = screen.getByRole("button", { name: "Save" });
    fireEvent.click(saveBtn);
    await waitFor(() => expect(saveBtn).toBeDisabled());

    vi.useFakeTimers();
    await act(async () => { resolvePut(); });
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByText("Indexing the new folder...")).toBeInTheDocument();

    const pollsBefore = mocks.apiFetch.mock.calls.filter(([p]) => p === "/projects/p1/vault").length;
    serverPath = "/new/vault";
    await act(async () => { await vi.advanceTimersByTimeAsync(2100); });
    const pollsAfter = mocks.apiFetch.mock.calls.filter(([p]) => p === "/projects/p1/vault").length;
    expect(pollsAfter).toBeGreaterThan(pollsBefore);
    expect(screen.queryByText("Indexing the new folder...")).not.toBeInTheDocument();
    expect(screen.getByText("/new/vault")).toBeInTheDocument();
    vi.useRealTimers();

    rejectPut = true;
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByLabelText("Vault path"), { target: { value: "/bad/vault" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("folder missing")).toBeInTheDocument();
  });

  it("displays run counts from /relay/accounts as returned (finding 7)", async () => {
    mocks.apiFetch.mockImplementation(async (path: string) => {
      if (path === "/system/agents") return { sinceDays: 7, counting: false, agents: [] };
      if (path === "/system/ai-usage") return { overview: {}, usage: [], agents: [], perTicket: [] };
      if (path === "/relay/accounts") {
        return {
          runsActive: false,
          lanes: [{
            agent: "lane-a",
            kind: "codex",
            canCheckLogin: false,
            copiesClaudeSettings: false,
            recent: [],
            accounts: [{ id: "acct-1", label: "Main", configDir: "/a", priority: 1, state: { limitHits: 0 }, runs: 512, lastRunAt: null }],
          }],
        };
      }
      return {};
    });

    wrap(<AIUsageTab />);
    expect(await screen.findByText("512 runs, 0 limit hits")).toBeInTheDocument();
  });

  it("shows the error under Restart server when shutdown fails (finding 9)", async () => {
    mocks.apiFetch.mockImplementation(async (path: string, opts?: any) => {
      if (path === "/system/shutdown" && opts?.method === "POST") {
        throw new ApiError("shutdown unavailable", 503);
      }
      return {};
    });

    wrap(<Sidebar />);
    fireEvent.click(screen.getByRole("button", { name: /Restart server/ }));
    fireEvent.click(screen.getByRole("button", { name: "Restart" }));

    expect(await screen.findByText("shutdown unavailable")).toBeInTheDocument();
  });

  it("shows the error in the menu when Open repo folder fails (finding 9)", async () => {
    mocks.openRepoFolder.mockRejectedValue(new Error("cannot reveal folder"));

    wrap(
      <ProjectContextMenu
        project={{ id: "p1", key: "PRJ", name: "Alpha", createdAt: "", repoPath: "/repos/alpha" } as any}
        x={10}
        y={10}
        onClose={() => {}}
      />,
    );

    const menu = screen.getByRole("menu");
    fireEvent.click(within(menu).getByText("Open repo folder"));

    expect(await within(menu).findByText("cannot reveal folder")).toBeInTheDocument();
  });

  it("shows the error when pickFolder rejects in Sidebar Add project (finding 9)", async () => {
    mocks.pickFolder.mockRejectedValue(new Error("dialog failed"));

    wrap(<Sidebar />);
    fireEvent.click(screen.getByRole("button", { name: /Add project/ }));
    const browse = await screen.findByRole("button", { name: "Browse" });
    fireEvent.click(browse);

    expect(await screen.findByText("dialog failed")).toBeInTheDocument();
  });
});

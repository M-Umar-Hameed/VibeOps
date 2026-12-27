import { expect, test, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, act } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const apiFetch = vi.fn();
const nav = vi.fn();
vi.mock("../../api/client.js", () => ({ apiFetch: (...a: any[]) => apiFetch(...a) }));
vi.mock("@tanstack/react-router", () => ({
  Link: (p: any) => <a href={p.to}>{p.children}</a>,
  useNavigate: () => nav,
}));
vi.mock("../../context/project.js", () => ({
  useProject: () => ({ projects: [], activeProjectId: null, refreshProjects: vi.fn() }),
}));
vi.mock("../../lib/native-dialog.js", () => ({
  dialogAvailable: vi.fn(async () => false),
  pickFolder: vi.fn(),
}));
vi.mock("../../settings.js", () => ({
  DEFAULT_BASE_URL: "http://127.0.0.1:41787",
  getSettings: vi.fn(async () => ({ baseUrl: "http://127.0.0.1:41787", apiKey: "" })),
  saveSettings: vi.fn(async () => {}),
  detectLocalNode: vi.fn(async () => null),
}));
vi.mock("../../api/projects.js", () => ({
  projects: { list: vi.fn(async () => []) },
}));

import { McpConnectCard } from "./McpConnectCard.js";
import { MCPTab } from "./MCPTab.js";
import { AIModelsTab } from "./AIModelsTab.js";
import { ProjectsTab } from "./WorkspacesCard.js";
import { BrowserGrantsCard } from "./BrowserGrantsCard.js";
import { ConnectionsCard } from "./ConnectionsCard.js";
import { AgentDoctorCard } from "./AgentDoctorCard.js";
import { PluginsTab } from "./PluginsTab.js";
import { ImportFromFolder } from "../projects/ImportFromFolder.js";
import { TopBar } from "../layout/TopBar.js";
import { ConnectionBanner } from "../layout/ConnectionBanner.js";
import { SettingsScreen } from "../../routes/settings.js";
import { queryClient } from "../../lib/queryClient.js";
import { AuthError } from "../../api/errors.js";

const URL_MCP = "http://127.0.0.1:41787/mcp";
const PLACEHOLDER_CMD = `claude mcp add --transport http vibeops ${URL_MCP} --header "Authorization: Bearer <your key>"`;
const SECRET_PART_A = "mem-lane";
const SECRET_PART_B = "9f3a7c21";
const MEMBER_KEY = `${SECRET_PART_A}-${SECRET_PART_B}`;
const FULL_CMD = `claude mcp add --transport http vibeops ${URL_MCP} --header "Authorization: Bearer ${MEMBER_KEY}"`;

const wrap = (ui: React.ReactElement) => (
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    {ui}
  </QueryClientProvider>
);

beforeEach(() => {
  apiFetch.mockReset().mockImplementation(async (path: string) => {
    if (path === "/mcp/config") return { url: URL_MCP, claudeCode: { command: PLACEHOLDER_CMD } };
    if (path === "/mcp/command") return { command: FULL_CMD };
    if (path === "/projects") return [];
    if (path === "/jobs") return [];
    if (path === "/skills/installed") return [];
    if (path === "/skills/marketplaces") return [];
    if (path === "/skills/local") return [];
    if (path === "/chat/mcp-servers") return { servers: [] };
    if (path === "/forge/doctor") return [];
    if (path === "/settings/browserGrants") return { value: "[]" };
    if (path.startsWith("/settings/")) return { value: "" };
    return {};
  });
});

test("the member key is not in the page before and after Copy, and what is copied holds it", async () => {
  const writeText = vi.fn(async (_text: string) => {});
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });

  const { container } = render(wrap(<McpConnectCard />));
  const command = await screen.findByLabelText("Claude Code command");
  expect(command.textContent).toContain("Bearer <your key>");
  expect(container.textContent).not.toContain(MEMBER_KEY);
  expect(command.textContent).not.toContain(MEMBER_KEY);

  fireEvent.click(screen.getByRole("button", { name: /Copy/ }));
  await waitFor(() => expect(writeText).toHaveBeenCalledWith(FULL_CMD));
  expect(apiFetch).toHaveBeenCalledWith("/mcp/command", {});
  expect(await screen.findByRole("button", { name: /Copied/ })).toBeInTheDocument();
  expect(container.textContent).not.toContain(MEMBER_KEY);
  expect(command.textContent).not.toContain(MEMBER_KEY);
});

test("a failed copy shows an error and not Copied", async () => {
  const writeText = vi.fn(async () => { throw new Error("Clipboard blocked"); });
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });

  render(wrap(<McpConnectCard />));
  await screen.findByLabelText("Claude Code command");

  fireEvent.click(screen.getByRole("button", { name: /Copy/ }));
  expect(await screen.findByText("Clipboard blocked")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /Copied/ })).not.toBeInTheDocument();
});

test("the three cut lists say they are truncated", async () => {
  apiFetch.mockImplementation(async (path: string) => {
    if (path === "/projects/scan") {
      return {
        selfIsGit: false,
        truncated: true,
        entries: [{ name: "repo-0", path: "/root/repo-0", isGit: true, alreadyProject: false }],
      };
    }
    if (path === "/skills/installed") return [];
    if (path === "/skills/marketplaces") return [];
    if (path === "/skills/local") return [];
    if (path.startsWith("/skills/registry/search")) {
      return {
        skills: Array.from({ length: 25 }, (_, i) => ({
          name: `skill-${i}`, source: "owner/repo", url: "https://example.com", installs: 10, installed: false,
        })),
      };
    }
    if (path === "/search") {
      return {
        tickets: [{ id: "11111111-1", title: "Found ticket", status: "open" }],
        truncated: true,
      };
    }
    return {};
  });

  const { unmount } = render(wrap(<ImportFromFolder />));
  fireEvent.click(screen.getByText("Import from folder..."));
  fireEvent.change(screen.getByPlaceholderText("Folder path..."), { target: { value: "/root" } });
  fireEvent.click(screen.getByText("Scan"));
  expect(await screen.findByText("Showing the first 200 folders")).toBeInTheDocument();
  unmount();

  const { unmount: unmountPlugins } = render(wrap(<PluginsTab />));
  const skillInput = await screen.findByLabelText("Search skills");
  fireEvent.change(skillInput, { target: { value: "test" } });
  fireEvent.click(screen.getByRole("button", { name: "Search" }));
  expect(await screen.findByText("Showing the first 25")).toBeInTheDocument();
  unmountPlugins();

  render(wrap(<TopBar />));
  const searchInput = screen.getByRole("textbox", { name: "Search tickets" });
  searchInput.focus();
  fireEvent.change(searchInput, { target: { value: "t" } });
  expect(await screen.findByText("Showing the first 200")).toBeInTheDocument();
});

test("removed duplicate places are gone and AI models links to /usage", async () => {
  const { unmount } = render(wrap(<AIModelsTab />));
  await screen.findByRole("heading", { name: "AI models" });
  expect(screen.queryByRole("button", { name: "Token usage" })).not.toBeInTheDocument();
  const usageLink = screen.getByRole("link", { name: /Usage/ });
  expect(usageLink).toHaveAttribute("href", "/usage");
  unmount();

  render(wrap(<ProjectsTab />));
  await screen.findByRole("heading", { name: "Projects" });
  expect(screen.queryByText(/Import from folder/)).not.toBeInTheDocument();
});

test("settings tabs, cards and banner use the unified names", async () => {
  const { unmount: u1 } = render(wrap(<SettingsScreen />));
  expect(screen.getByRole("button", { name: /Connect an agent/ })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: /Local server/ })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /MCP servers/ })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /Local node/ })).not.toBeInTheDocument();
  u1();

  const { unmount: u2 } = render(wrap(<MCPTab />));
  expect(screen.getByRole("heading", { name: "Connect an agent" })).toBeInTheDocument();
  expect(screen.queryByText("MCP servers")).not.toBeInTheDocument();
  u2();

  const { unmount: u3 } = render(wrap(<BrowserGrantsCard />));
  expect(screen.getByRole("heading", { name: "Browser permissions" })).toBeInTheDocument();
  expect(screen.queryByText("Sites the browser agent may act on")).not.toBeInTheDocument();
  u3();

  const { unmount: u4 } = render(wrap(<ConnectionsCard />));
  expect(screen.getByRole("heading", { name: "External tools" })).toBeInTheDocument();
  expect(screen.queryByRole("heading", { name: "Connections" })).not.toBeInTheDocument();
  u4();

  const { unmount: u5 } = render(wrap(<AgentDoctorCard />));
  expect(await screen.findByText(/Local server, Actors/)).toBeInTheDocument();
  expect(screen.queryByText(/Local node/)).not.toBeInTheDocument();
  u5();

  render(<ConnectionBanner />);
  act(() => { queryClient.getQueryCache().config.onError?.(new AuthError("no"), {} as never); });
  expect(screen.getByRole("alert")).toHaveTextContent("Settings, Local server");
  act(() => { queryClient.getQueryCache().config.onSuccess?.(1, {} as never); });
});

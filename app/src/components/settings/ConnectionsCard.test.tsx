import { expect, test, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const apiFetch = vi.fn();
vi.mock("../../api/client.js", () => ({ apiFetch: (...a: any[]) => apiFetch(...a) }));

const useProjectMock = vi.fn();
vi.mock("../../context/project.js", () => ({ useProject: () => useProjectMock() }));

import { ConnectionsCard } from "./ConnectionsCard.js";

const wrap = (ui: any) => <QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>;

const serversData = () => ({
  servers: [
    {
      id: "s1",
      name: "docs",
      enabled: true,
      kind: "http",
      state: "connected",
      tools: 3,
      url: "https://docs.example/mcp",
      headerNames: ["Authorization"],
      envNames: [],
    },
    {
      id: "s2",
      name: "broken",
      enabled: true,
      kind: "stdio",
      state: "failed",
      reason: "connection refused",
      tools: 0,
      command: "my-mcp",
      args: ["--stdio"],
      headerNames: [],
      envNames: ["API_KEY"],
    },
    {
      id: "s3",
      name: "muted",
      enabled: false,
      kind: "http",
      state: "off",
      tools: 0,
      url: "https://muted.example/mcp",
      headerNames: [],
      envNames: [],
    },
  ],
});

const importData = () => ({
  candidates: [
    { source: "claude", name: "alpha", kind: "http", url: "https://alpha.example/mcp", headerNames: ["X-Key"], envNames: [] },
    { source: "project", name: "beta", kind: "stdio", command: "node", args: ["server.js"], headerNames: [], envNames: ["TOKEN"] },
  ],
});

beforeEach(() => {
  useProjectMock.mockReset().mockReturnValue({ projects: [], activeProjectId: null, setActiveProject: () => {}, refreshProjects: async () => {} });
  apiFetch.mockReset().mockImplementation((path: string, opts?: any) => {
    if (path === "/chat/mcp-servers" && !opts) return Promise.resolve(serversData());
    if (path === "/chat/mcp-servers" && opts?.method === "POST") return Promise.resolve({ server: { id: "s4", ...opts.body, state: "connected", tools: 1 } });
    if (path.startsWith("/chat/mcp-servers/import") && !opts) return Promise.resolve(importData());
    if (path === "/chat/mcp-servers/import" && opts?.method === "POST") return Promise.resolve({ added: [] });
    return Promise.resolve({ ok: true });
  });
});

test("lists servers with state, tool count, reason, and secret key names only", async () => {
  render(wrap(<ConnectionsCard />));
  await waitFor(() => screen.getByText("docs"));
  expect(screen.getByText("connected")).toBeInTheDocument();
  expect(screen.getByText("3 tools")).toBeInTheDocument();
  expect(screen.getByText("Headers: Authorization")).toBeInTheDocument();
  expect(screen.getByText("failed")).toBeInTheDocument();
  expect(screen.getByText("connection refused")).toBeInTheDocument();
  expect(screen.getByText("off")).toBeInTheDocument();
  expect(screen.getByText("Env: API_KEY")).toBeInTheDocument();
});

test("adds an HTTP server with header value and clears the secret field", async () => {
  const hdrVal = "Bearer " + "partA_partB";
  render(wrap(<ConnectionsCard />));
  await waitFor(() => screen.getByLabelText("Server name"));
  fireEvent.change(screen.getByLabelText("Server name"), { target: { value: "notes" } });
  fireEvent.change(screen.getByLabelText("Server URL"), { target: { value: "https://notes.example/mcp" } });
  fireEvent.change(screen.getByLabelText("Header name 1"), { target: { value: "Authorization" } });
  const valInput = screen.getByLabelText("Header value 1") as HTMLInputElement;
  expect(valInput.type).toBe("password");
  fireEvent.change(valInput, { target: { value: hdrVal } });
  fireEvent.click(screen.getByRole("button", { name: "Add server" }));
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/chat/mcp-servers", {
    method: "POST",
    body: { name: "notes", kind: "http", url: "https://notes.example/mcp", headers: { Authorization: hdrVal } },
  }));
  await waitFor(() => expect(valInput.value).toBe(""));
});

test("command mode previews the full command line before adding", async () => {
  render(wrap(<ConnectionsCard />));
  await waitFor(() => screen.getByRole("button", { name: "Command" }));
  fireEvent.click(screen.getByRole("button", { name: "Command" }));
  fireEvent.change(screen.getByLabelText("Server name"), { target: { value: "local" } });
  fireEvent.change(screen.getByLabelText("Server command"), { target: { value: "node" } });
  fireEvent.change(screen.getByLabelText("Server arguments"), { target: { value: "bin/srv.js --port 9" } });
  expect(screen.getByText("node bin/srv.js --port 9")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Add server" }));
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/chat/mcp-servers", {
    method: "POST",
    body: { name: "local", kind: "stdio", command: "node", args: ["bin/srv.js", "--port", "9"], env: undefined },
  }));
});

test("switches a server off and deletes after confirmation", async () => {
  render(wrap(<ConnectionsCard />));
  await waitFor(() => screen.getByLabelText("Turn off docs"));
  fireEvent.click(screen.getByLabelText("Turn off docs"));
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/chat/mcp-servers/s1", {
    method: "PATCH",
    body: { enabled: false },
  }));

  fireEvent.click(screen.getByLabelText("Delete broken"));
  fireEvent.click(screen.getByLabelText("Confirm delete broken"));
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/chat/mcp-servers/s2", {
    method: "DELETE",
    body: undefined,
  }));
});

test("import from Claude Code posts only selected candidates", async () => {
  render(wrap(<ConnectionsCard />));
  await waitFor(() => screen.getByRole("button", { name: /Import from Claude Code/ }));
  fireEvent.click(screen.getByRole("button", { name: /Import from Claude Code/ }));
  await waitFor(() => screen.getByText("alpha"));
  expect(apiFetch).toHaveBeenCalledWith("/chat/mcp-servers/import");
  expect(screen.getByRole("button", { name: "Add selected" })).toBeDisabled();
  fireEvent.click(screen.getByLabelText("Select beta from .mcp.json"));
  fireEvent.click(screen.getByRole("button", { name: "Add selected" }));
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/chat/mcp-servers/import", {
    method: "POST",
    body: { items: [{ source: "project", name: "beta" }] },
  }));
});

test("import sends the active project id in query and body", async () => {
  useProjectMock.mockReturnValue({
    projects: [{ id: "proj-1", name: "Demo" }],
    activeProjectId: "proj-1",
    setActiveProject: () => {},
    refreshProjects: async () => {},
  });
  render(wrap(<ConnectionsCard />));
  await waitFor(() => screen.getByRole("button", { name: /Import from Claude Code/ }));
  fireEvent.click(screen.getByRole("button", { name: /Import from Claude Code/ }));
  await waitFor(() => screen.getByText("beta"));
  expect(apiFetch).toHaveBeenCalledWith("/chat/mcp-servers/import?project=proj-1");
  expect(screen.queryByLabelText("Import project")).not.toBeInTheDocument();
  fireEvent.click(screen.getByLabelText("Select beta from .mcp.json"));
  fireEvent.click(screen.getByRole("button", { name: "Add selected" }));
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/chat/mcp-servers/import", {
    method: "POST",
    body: { items: [{ source: "project", name: "beta" }], projectId: "proj-1" },
  }));
});

test("without an active project, import offers a project select and sends the chosen id", async () => {
  useProjectMock.mockReturnValue({
    projects: [
      { id: "proj-a", name: "Alpha" },
      { id: "proj-b", name: "Beta" },
    ],
    activeProjectId: null,
    setActiveProject: () => {},
    refreshProjects: async () => {},
  });
  render(wrap(<ConnectionsCard />));
  await waitFor(() => screen.getByRole("button", { name: /Import from Claude Code/ }));
  fireEvent.click(screen.getByRole("button", { name: /Import from Claude Code/ }));
  const select = await screen.findByLabelText("Import project");
  fireEvent.change(select, { target: { value: "proj-b" } });
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/chat/mcp-servers/import?project=proj-b"));
  fireEvent.click(screen.getByLabelText("Select beta from .mcp.json"));
  fireEvent.click(screen.getByRole("button", { name: "Add selected" }));
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/chat/mcp-servers/import", {
    method: "POST",
    body: { items: [{ source: "project", name: "beta" }], projectId: "proj-b" },
  }));
});

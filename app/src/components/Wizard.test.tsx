import { expect, test, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { QueryClientProvider, QueryClient } from "@tanstack/react-query";

const get = vi.fn();
const post = vi.fn();
const patch = vi.fn();
const createProject = vi.fn();
const createTicket = vi.fn();
vi.mock("../lib/api.js", () => ({ api: { get: (...a: any[]) => get(...a), post: (...a: any[]) => post(...a), patch: (...a: any[]) => patch(...a) } }));
vi.mock("../api/projects.js", () => ({ projects: { create: (...a: any[]) => createProject(...a), list: async () => [{ id: "other" }] } }));
vi.mock("../api/tickets.js", () => ({ tickets: { create: (...a: any[]) => createTicket(...a) } }));
vi.mock("../lib/native-dialog.js", () => ({ dialogAvailable: async () => false, pickFolder: vi.fn() }));
vi.mock("../context/project.js", () => ({ useProject: () => ({ setActiveProject: vi.fn(), refreshProjects: async () => {} }) }));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn() }));

import { Wizard } from "./Wizard.js";

beforeEach(() => {
  get.mockReset().mockResolvedValue([{ name: "claude", binary: "claude", probe: { ok: true } }]);
  post.mockReset().mockResolvedValue({});
  patch.mockReset();
  createProject.mockReset().mockResolvedValue({ id: "new1" });
  createTicket.mockReset().mockResolvedValue({ id: "t1" });
});

const show = () => render(<QueryClientProvider client={new QueryClient()}><Wizard onComplete={() => {}} /></QueryClientProvider>);
async function toStep2() {
  show();
  fireEvent.change(screen.getByLabelText("Project name"), { target: { value: "My app" } });
  fireEvent.change(screen.getByLabelText("Project folder"), { target: { value: "/tmp/app" } });
  fireEvent.click(screen.getByRole("button", { name: "Create project" }));
  await screen.findByText(/Step 2 of 3/);
}

test("it is a modal dialog that Esc does not close", () => {
  show();
  const d = screen.getByRole("dialog");
  expect(d.tagName).toBe("DIALOG");
  expect(d).toHaveAttribute("open");
  expect(fireEvent.keyDown(screen.getByLabelText("Project name"), { key: "Escape" })).toBe(false);
  const cancel = new Event("cancel", { cancelable: true });
  d.dispatchEvent(cancel);
  expect(cancel.defaultPrevented).toBe(true);
});

test("one call makes the project, and the ticket goes into it", async () => {
  await toStep2();
  expect(createProject).toHaveBeenCalledWith({ name: "My app", repoPath: "/tmp/app" });
  expect(patch).not.toHaveBeenCalled();
  await screen.findByText("claude (claude)");
  fireEvent.click(screen.getByRole("button", { name: "Set up agents" }));
  fireEvent.click(await screen.findByRole("button", { name: "Start" }));
  await waitFor(() => expect(createTicket).toHaveBeenCalledWith(expect.objectContaining({ projectId: "new1" })));
});

test("no agent found is said, and the wizard goes on", async () => {
  get.mockResolvedValue([{ name: "claude", binary: "claude", probe: { ok: false } }]);
  await toStep2();
  expect(await screen.findByText(/No agent found on this computer\. Install Claude Code, Codex, Gemini or Antigravity and sign in there\. You can do this later:/)).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Settings, AI models" })).toHaveAttribute("href", "/settings?tab=ai");
  expect(screen.queryByText("claude (claude)")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Continue without agents" }));
  await waitFor(() => expect(post).toHaveBeenCalledWith("/relay/bootstrap"));
});

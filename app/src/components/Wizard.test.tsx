import { expect, test, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { QueryClientProvider, QueryClient } from "@tanstack/react-query";

const get = vi.fn();
const post = vi.fn();
const patch = vi.fn();
const createProject = vi.fn();
const createTicket = vi.fn();
const navigate = vi.fn();
const onComplete = vi.fn();
vi.mock("../lib/api.js", () => ({ api: { get: (...a: any[]) => get(...a), post: (...a: any[]) => post(...a), patch: (...a: any[]) => patch(...a) } }));
vi.mock("../api/projects.js", () => ({ projects: { create: (...a: any[]) => createProject(...a), list: async () => [{ id: "other" }] } }));
vi.mock("../api/tickets.js", () => ({ tickets: { create: (...a: any[]) => createTicket(...a) } }));
vi.mock("../lib/native-dialog.js", () => ({ dialogAvailable: async () => false, pickFolder: vi.fn() }));
vi.mock("../context/project.js", () => ({ useProject: () => ({ setActiveProject: vi.fn(), refreshProjects: async () => {} }) }));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => navigate }));

import { BTN } from "../lib/ui.js";
import { Wizard } from "./Wizard.js";
import { LocalModelsCard } from "./settings/LocalModelsCard.js";

beforeEach(() => {
  get.mockReset().mockResolvedValue([{ name: "claude", binary: "claude", probe: { ok: true } }]);
  post.mockReset().mockResolvedValue({});
  patch.mockReset();
  createProject.mockReset().mockResolvedValue({ id: "new1" });
  createTicket.mockReset().mockResolvedValue({ id: "t1" });
  navigate.mockReset();
  onComplete.mockReset();
  window.history.replaceState({}, "", "/");
});

const show = () => render(<QueryClientProvider client={new QueryClient()}><Wizard onComplete={onComplete} /></QueryClientProvider>);
async function toStep2() {
  fireEvent.change(screen.getByLabelText("Project name"), { target: { value: "My app" } });
  fireEvent.change(screen.getByLabelText("Project folder"), { target: { value: "/tmp/app" } });
  fireEvent.click(screen.getByRole("button", { name: "Create project" }));
  await screen.findByText(/Step 2 of 2/);
}
const doctorCalls = () => get.mock.calls.filter((c) => c[0] === "/forge/doctor?fresh=true").length;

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

test("step 1 shows the text when Git is missing, and nothing when it is there", () => {
  const text = "Git is not installed on this computer. Install it from https://git-scm.com, then restart VibeOps.";
  const view = render(<QueryClientProvider client={new QueryClient()}><Wizard onComplete={onComplete} gitMissing={text} /></QueryClientProvider>);
  expect(screen.getByRole("alert")).toHaveTextContent(text);
  expect(screen.getByRole("link", { name: "https://git-scm.com" })).toHaveAttribute("href", "https://git-scm.com");
  expect(screen.getByLabelText("Project name")).toHaveFocus();
  view.unmount();
  show();
  expect(screen.queryByRole("alert")).toBeNull();
});

test("the first start has two steps, and no ticket is asked for", async () => {
  show();
  expect(screen.getByText("Step 1 of 2: name your first project")).toBeInTheDocument();
  await toStep2();
  expect(createProject).toHaveBeenCalledWith({ name: "My app", repoPath: "/tmp/app" });
  expect(patch).not.toHaveBeenCalled();
  expect(screen.queryByLabelText("Title")).toBeNull();
  expect(screen.queryByText(/Step 3/)).toBeNull();
});

test("Open the chat sets up the lanes, ends the dialog, opens the chat and makes no ticket", async () => {
  show();
  await toStep2();
  await screen.findByText("claude (claude)");
  fireEvent.click(screen.getByRole("button", { name: "Open the chat" }));
  await waitFor(() => expect(navigate).toHaveBeenCalledWith({ to: "/chat" }));
  expect(post).toHaveBeenCalledWith("/relay/bootstrap");
  expect(onComplete).toHaveBeenCalledTimes(1);
  expect(createTicket).not.toHaveBeenCalled();
});

test("with no program the three ways can be pressed, and the last button says that it can wait", async () => {
  get.mockResolvedValue([{ name: "claude", binary: "claude", probe: { ok: false } }]);
  show();
  await toStep2();
  expect(await screen.findByText("A program with your own subscription: Claude Code, Codex, Gemini or Antigravity. Install it and sign in there.")).toBeInTheDocument();
  expect(screen.getByText("A model on this computer: Ollama, LM Studio or a model file.")).toBeInTheDocument();
  expect(screen.getByText("An API key, for example from OpenRouter")).toBeInTheDocument();
  expect(screen.queryByText("claude (claude)")).toBeNull();
  for (const el of [screen.getByRole("button", { name: "Look again" }), screen.getByRole("link", { name: "Local models" }), screen.getByRole("link", { name: "API keys" })]) {
    expect(el).toHaveClass(...BTN.split(" "));
  }
  expect(screen.getByRole("button", { name: "Do this later" })).toHaveClass(...BTN.split(" "));
  expect(screen.queryByRole("button", { name: "Open the chat" })).toBeNull();

  // The next answer of the doctor is held back, so the press is seen.
  let answer!: (v: unknown) => void;
  get.mockImplementation((path: string) => path === "/forge/doctor?fresh=true"
    ? new Promise((r) => { answer = r; })
    : Promise.resolve({ servers: [] }));
  const before = doctorCalls();
  fireEvent.click(screen.getByRole("button", { name: "Look again" }));
  await waitFor(() => expect(doctorCalls()).toBe(before + 1));
  const looking = await screen.findByRole("button", { name: "Looking..." });
  expect(looking).toBeDisabled();
  answer([{ name: "claude", binary: "claude", probe: { ok: false } }]);
  expect(await screen.findByRole("button", { name: "Look again" })).toBeEnabled();
});

test("step 1 says what a missing folder costs, and the empty name explains the button", () => {
  show();
  expect(screen.getByText("Without a folder the agents have no files to work on.")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Create project" })).toHaveAttribute("title", "Enter a name first");
  fireEvent.change(screen.getByLabelText("Project name"), { target: { value: "My app" } });
  expect(screen.getByRole("button", { name: "Create project" })).not.toHaveAttribute("title");
});

test("Do this later does what Open the chat does", async () => {
  get.mockResolvedValue([{ name: "claude", binary: "claude", probe: { ok: false } }]);
  show();
  await toStep2();
  fireEvent.click(await screen.findByRole("button", { name: "Do this later" }));
  await waitFor(() => expect(navigate).toHaveBeenCalledWith({ to: "/chat" }));
  expect(onComplete).toHaveBeenCalledTimes(1);
});

test.each([
  ["Local models", "/settings?tab=ai#local-models"],
  ["API keys", "/settings?tab=ai#api-keys"],
])("the %s link ends the dialog and opens its card", async (name, address) => {
  get.mockResolvedValue([{ name: "claude", binary: "claude", probe: { ok: false } }]);
  const view = show();
  await toStep2();
  const link = await screen.findByRole("link", { name });
  expect(link).toHaveAttribute("href", address);
  fireEvent.click(link);
  expect(onComplete).toHaveBeenCalledTimes(1);
  expect(window.location.pathname + window.location.search + window.location.hash).toBe(address);
  view.unmount();
});

test("with a program found, Open the chat is there and no way list is shown", async () => {
  show();
  await toStep2();
  expect(await screen.findByText("claude (claude)")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Open the chat" })).toBeInTheDocument();
  expect(screen.queryByRole("link", { name: "Local models" })).toBeNull();
});

test("with no program and a model server found, the line names it and links to its card", async () => {
  get.mockImplementation((path: string) =>
    Promise.resolve(
      path === "/relay/agents/local/found"
        ? { servers: [{ program: "Ollama", baseUrl: "http://127.0.0.1:11434/v1", models: [{ id: "a" }, { id: "b" }, { id: "c" }] }] }
        : [{ name: "claude", binary: "claude", probe: { ok: false } }],
    ),
  );
  const view = show();
  await toStep2();
  expect(await screen.findByText(/A model on this computer: Ollama runs here with 3 models\./)).toBeInTheDocument();
  const link = screen.getByRole("link", { name: "Use one" });
  expect(link).toHaveAttribute("href", "/settings?tab=ai#local-models");
  expect(screen.queryByRole("link", { name: "Local models" })).toBeNull();
  view.unmount();
});

test("with no program and a model server found without models, the line is the usual one", async () => {
  get.mockImplementation((path: string) =>
    Promise.resolve(
      path === "/relay/agents/local/found"
        ? { servers: [{ program: "Ollama", baseUrl: "http://127.0.0.1:11434/v1", models: [] }] }
        : [{ name: "claude", binary: "claude", probe: { ok: false } }],
    ),
  );
  const view = show();
  await toStep2();
  expect(await screen.findByRole("link", { name: "Local models" })).toHaveAttribute("href", "/settings?tab=ai#local-models");
  expect(screen.queryByRole("link", { name: "Use one" })).toBeNull();
  view.unmount();
});

// Both ask the same address under one cache name: the card must show what the dialog found.
test("the local models card shows the server the dialog has already found", async () => {
  get.mockImplementation((path: string) =>
    Promise.resolve(
      path === "/relay/agents/local/found"
        ? { servers: [{ program: "Ollama", baseUrl: "http://127.0.0.1:11434/v1", models: [] }] }
        : [],
    ),
  );
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: 60_000 } } });
  const view = render(<QueryClientProvider client={client}><Wizard onComplete={onComplete} /></QueryClientProvider>);
  await toStep2();
  await waitFor(() => expect(client.getQueryData(["local", "found"])).toBeTruthy());
  view.unmount();

  render(<QueryClientProvider client={client}><LocalModelsCard /></QueryClientProvider>);
  expect(await screen.findByText(/Ollama runs here and has no model yet\./)).toBeInTheDocument();
  expect(get.mock.calls.filter((c) => c[0] === "/relay/agents/local/found")).toHaveLength(1);
});

import { useState } from "react";
import { beforeEach, expect, test, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const apiFetch = vi.fn();
const notesSave = vi.fn();
const notesList = vi.fn();
const knowledgeMap = vi.fn();
const createProject = vi.fn();

vi.mock("../api/client.js", () => ({ apiFetch: (...a: any[]) => apiFetch(...a) }));
vi.mock("../api/notes.js", () => ({
  notes: {
    list: (...a: any[]) => notesList(...a),
    save: (...a: any[]) => notesSave(...a),
    update: vi.fn(),
    remove: vi.fn(),
  },
}));
vi.mock("../api/knowledge.js", () => ({
  knowledge: {
    search: vi.fn(async () => []),
    getSource: vi.fn(async () => ({ text: "" })),
    map: (...a: any[]) => knowledgeMap(...a),
    points: vi.fn(async () => ({ points: [], total: 0 })),
    entry: vi.fn(async () => null),
    content: async () => ({ pieces: [], next: null }),
    brainPage: {
      head: async () => ({ name: "Alpha", documents: 0, newLast30: 0, lastUsed: null }),
      decisions: async () => ({ total: 0, domains: [], items: [] }),
      topics: async () => ({ tooLittle: true, count: 0 }),
      use: async () => ({ since: null, top: [], neverCount: 0, never: [] }),
      gaps: async () => ({ logText: false, count: 0, last: null }),
      growth: async () => ({ weeks: [], busiest: null }),
      connections: async () => ({ items: [] }),
      origin: async () => ({ kinds: [], sources: [] }),
      setLogText: async () => ({ logQueryText: true }),
    },
  },
}));
vi.mock("../api/projects.js", () => ({
  projects: {
    list: async () => [
      { id: "p2", name: "Beta" },
      { id: "p1", name: "Alpha" },
    ],
    create: (...a: any[]) => createProject(...a),
  },
}));
vi.mock("../api/tickets.js", () => ({
  tickets: {
    list: async () => [],
    search: async () => [],
    create: vi.fn(async () => ({ id: "t1" })),
  },
}));
vi.mock("../api/actors.js", () => ({ actors: { list: async () => [] } }));
vi.mock("../lib/native-dialog.js", () => ({ dialogAvailable: async () => false, pickFolder: vi.fn() }));
vi.mock("../settings.js", () => ({
  DEFAULT_BASE_URL: "http://localhost:41787",
  getSettings: vi.fn(async () => ({ baseUrl: "", apiKey: "" })),
  saveSettings: vi.fn(async () => {}),
  detectLocalNode: vi.fn(async () => null),
}));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, ...rest }: any) => <a {...rest}>{children}</a>,
  useNavigate: () => vi.fn(),
  useLocation: () => ({ pathname: "/" }),
  useRouter: () => undefined,
}));

const mockProjects = [
  { id: "p2", name: "Beta", key: "beta", repoPath: null },
  { id: "p1", name: "Alpha", key: "alpha", repoPath: null },
];
vi.mock("../context/project.js", () => ({
  useProject: () => ({
    projects: mockProjects,
    activeProjectId: "p1",
    setActiveProject: vi.fn(),
    refreshProjects: async () => {},
  }),
}));

import { AgentDoctorCard } from "../components/settings/AgentDoctorCard.js";
import { PipelineSettingsPane } from "./forge/PipelineSettingsPane.js";
import { Wizard } from "../components/Wizard.js";
import { SettingsScreen } from "./settings.js";
import { PlatformIntegrationCard } from "../components/settings/PlatformIntegrationCard.js";
import { PromptComposer } from "./forge/PromptComposer.js";
import { AIModelsTab } from "../components/settings/AIModelsTab.js";
import { ListScreen } from "./list.js";
import { KnowledgeScreen } from "./knowledge.js";
import { ChatScreen } from "./chat.js";

function wrap(ui: React.ReactElement) {
  return (
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      {ui}
    </QueryClientProvider>
  );
}

beforeEach(() => {
  apiFetch.mockReset().mockImplementation(async (path: string) => {
    if (path === "/forge/doctor" || path === "/forge/doctor?fresh=true") return [];
    if (path === "/chat/models" || path === "/chat/skills") return [];
    if (path.startsWith("/chat/sessions")) return { sessions: [], more: false };
    if (path === "/system/status") {
      return {
        db: "ok",
        embedder: "local-search",
        partsLeft: 2,
        watcher: { status: "running", indexed: 3 },
        activeRuns: 1,
      };
    }
    if (path === "/system/metrics") return { uptimeMs: 60_000 };
    if (path.startsWith("/settings/")) return { value: "" };
    return [];
  });
  notesSave.mockReset().mockResolvedValue({ id: "n1" });
  notesList.mockReset().mockResolvedValue([]);
  knowledgeMap.mockReset().mockResolvedValue({ brains: [], links: [], empty: 0 });
  createProject.mockReset().mockResolvedValue({ id: "new1" });
  window.history.replaceState({}, "", "/");
});

test("1. an agent that is not signed in shows the neutral dot and the words Not signed in", async () => {
  const signedOut = {
    name: "helper",
    binary: "helper",
    probe: { ok: true },
    auth: { known: true, connected: false },
    lastChecked: "2026-01-01T00:00:00.000Z",
  };
  apiFetch.mockImplementation(async (path: string) => {
    if (path === "/forge/doctor" || path === "/forge/doctor?fresh=true") return [signedOut];
    return [];
  });

  const doctorView = render(wrap(<AgentDoctorCard />));
  const doctorName = await within(doctorView.container).findByText("helper");
  expect(within(doctorView.container).getByText("Not signed in")).toBeInTheDocument();
  const doctorDot = doctorName.parentElement!.querySelector(".rounded-full")!;
  expect(doctorDot.className).not.toContain("bg-green-500");
  expect(doctorDot.className).toContain("bg-white/20");
  doctorView.unmount();

  const forgeView = render(
    wrap(
      <PipelineSettingsPane
        agents={[{ name: "helper", roles: ["plan", "work", "review"] }]}
        skills={[]}
        doctorStatuses={{ helper: signedOut }}
        tickets={[]}
        planAgent="auto::"
        setPlanAgent={() => {}}
        workAgent="auto::"
        setWorkAgent={() => {}}
        reviewAgent="auto::"
        setReviewAgent={() => {}}
        extraPrompt=""
        onExtraPromptChange={() => {}}
        activeRunId={null}
        isSubmitting={false}
        interruptedRun={false}
        runStage=""
        runStatus=""
        runError=""
        onRun={() => {}}
        onStop={() => {}}
        onResume={() => {}}
      />,
    ),
  );
  const forgeChip = within(forgeView.container).getAllByText("helper").find((el) => el.querySelector(".rounded-full"))!;
  const forgeDot = forgeChip.querySelector(".rounded-full")!;
  expect(forgeDot.className).not.toContain("bg-green-500");
  expect(forgeDot.className).toContain("bg-white/20");
  forgeView.unmount();

  const wizardView = render(wrap(<Wizard onComplete={() => {}} />));
  fireEvent.change(screen.getByLabelText("Project name"), { target: { value: "Demo" } });
  fireEvent.click(screen.getByRole("button", { name: "Create project" }));
  const wizardAgent = await screen.findByText("helper (helper)");
  const wizardDot = wizardAgent.parentElement!.querySelector(".rounded-full")!;
  expect(wizardDot.className).not.toContain("bg-green-500");
  expect(wizardDot.className).toContain("bg-white/20");
  wizardView.unmount();
});

test("2. with no agent set up, Forge and Chat show the empty line with a link to AI models", async () => {
  const forgeView = render(
    wrap(
      <PipelineSettingsPane
        agents={[]}
        skills={[]}
        doctorStatuses={{}}
        tickets={[]}
        planAgent="auto::"
        setPlanAgent={() => {}}
        workAgent="auto::"
        setWorkAgent={() => {}}
        reviewAgent="auto::"
        setReviewAgent={() => {}}
        extraPrompt=""
        onExtraPromptChange={() => {}}
        activeRunId={null}
        isSubmitting={false}
        interruptedRun={false}
        runStage=""
        runStatus=""
        runError=""
        onRun={() => {}}
        onStop={() => {}}
        onResume={() => {}}
      />,
    ),
  );
  expect(within(forgeView.container).getByText(/No agent is set up yet\./)).toBeInTheDocument();
  expect(within(forgeView.container).getByRole("link", { name: "Set one up" })).toHaveAttribute("href", "/settings?tab=ai");
  expect(within(forgeView.container).queryByRole("combobox")).toBeNull();
  expect(within(forgeView.container).getByRole("button", { name: "Run pipeline" })).toBeDisabled();
  forgeView.unmount();

  render(wrap(<ChatScreen />));
  expect(await screen.findByText(/No agent is set up yet\./)).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Set one up" })).toHaveAttribute("href", "/settings?tab=ai");
});

test("3. Settings opens on AI models and the wizard links directly to it", async () => {
  const settingsView = render(wrap(<SettingsScreen />));
  expect(screen.getByRole("button", { name: /AI models/ })).toHaveAttribute("aria-pressed", "true");
  expect(await screen.findByRole("heading", { name: "Agent logins" })).toBeInTheDocument();
  settingsView.unmount();

  render(wrap(<Wizard onComplete={() => {}} />));
  fireEvent.change(screen.getByLabelText("Project name"), { target: { value: "Demo" } });
  fireEvent.click(screen.getByRole("button", { name: "Create project" }));
  // The wizard's step 2 names the card of local models; the link ends the wizard and opens that card (the address names it).
  const link = await screen.findByRole("link", { name: "Local models" });
  expect(link).toHaveAttribute("href", "/settings?tab=ai#local-models");
  fireEvent.click(link);
  expect(window.location.pathname + window.location.search + window.location.hash).toBe("/settings?tab=ai#local-models");
});

test("4. integration card shows Saved, lets Cancel leave edit mode, and removes saved values", async () => {
  const stored = ["demo", "val"].join("-");
  apiFetch.mockImplementation(async (path: string, opts?: any) => {
    if (path === "/settings/svc.token" && !opts) return { value: stored };
    if (path === "/settings/svc.token" && opts?.method === "PATCH") return { value: opts.body.value };
    return { value: "" };
  });

  render(
    wrap(
      <PlatformIntegrationCard
        id="svc"
        title="Service"
        subtitle="Connect service"
        fields={[{ key: "svc.token", label: "Token" }]}
      />,
    ),
  );

  expect(await screen.findByText("Saved")).toBeInTheDocument();
  expect(screen.queryByText("Connected")).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Configure" }));
  fireEvent.change(screen.getByLabelText("Token"), { target: { value: "changed" } });
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(await screen.findByText("Saved")).toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: "Remove" }));
  const confirmGroup = screen.getByRole("group", { name: /Remove/i });
  fireEvent.click(within(confirmGroup).getByRole("button", { name: "Remove" }));
  await waitFor(() =>
    expect(apiFetch).toHaveBeenCalledWith("/settings/svc.token", { method: "PATCH", body: { value: "" } }),
  );
});

test("5. operator prompt skill menu supports arrows, Enter and Escape", async () => {
  function Harness() {
    const [text, setText] = useState("");
    return <PromptComposer extraPrompt={text} onExtraPromptChange={setText} skills={[{ name: "alpha" }, { name: "beta" }]} />;
  }
  render(<Harness />);
  const box = screen.getByRole("textbox", { name: "Operator prompt" });
  fireEvent.change(box, { target: { value: "/", selectionStart: 1 } });

  const listbox = await screen.findByRole("listbox", { name: "Skills" });
  expect(within(listbox).getAllByRole("option")).toHaveLength(2);

  fireEvent.keyDown(box, { key: "ArrowDown" });
  fireEvent.keyDown(box, { key: "Enter" });
  expect(box).toHaveValue("/beta ");

  fireEvent.change(box, { target: { value: "/", selectionStart: 1 } });
  expect(await screen.findByRole("listbox", { name: "Skills" })).toBeInTheDocument();
  fireEvent.keyDown(box, { key: "Escape" });
  expect(screen.queryByRole("listbox")).toBeNull();
});

test("6. plain words replace jargon across AI models, board status and knowledge map", async () => {
  const aiView = render(wrap(<AIModelsTab />));
  expect(await screen.findByText(/unless you choose Run anyway/)).toBeInTheDocument();
  expect(screen.getByText(/they make the smallest change that works/)).toBeInTheDocument();
  expect(screen.getByText(/write to each other in short sentences/)).toBeInTheDocument();
  expect(screen.queryByText(/ponytail code discipline/i)).toBeNull();
  expect(screen.queryByText(/style clauses/i)).toBeNull();
  expect(screen.queryByText(/force overrides via API/i)).toBeNull();
  aiView.unmount();

  const listView = render(wrap(<ListScreen />));
  expect(await screen.findByText("Search model")).toBeInTheDocument();
  expect(screen.getByText("Folder watch")).toBeInTheDocument();
  expect(screen.getByText(/3 files read/)).toBeInTheDocument();
  expect(screen.getByText("2 parts still to be read")).toBeInTheDocument();
  expect(screen.getByText("1 run is active")).toBeInTheDocument();
  expect(screen.queryByText("Embedder")).toBeNull();
  expect(screen.queryByText("Watcher")).toBeNull();
  expect(screen.queryByText(/parts left to convert/)).toBeNull();
  expect(screen.queryByText(/active runs/)).toBeNull();
  listView.unmount();

  render(wrap(<KnowledgeScreen />));
  fireEvent.click(screen.getByRole("button", { name: "Map" }));
  expect(await screen.findByText("Each project has a brain: everything VibeOps knows about it.")).toBeInTheDocument();
});

test("7. knowledge page has one note form that chooses Everywhere or a project by name", async () => {
  render(wrap(<KnowledgeScreen />));
  expect(screen.queryByRole("button", { name: "Write a note" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Save note" })).toBeNull();
  expect(screen.queryByPlaceholderText(/Enter .* ID/i)).toBeNull();

  const belongs = screen.getByLabelText<HTMLSelectElement>("Belongs to");
  expect(Array.from(belongs.options, (o) => o.text)).toEqual(["Everywhere", "Alpha", "Beta"]);
  expect(Array.from(belongs.options, (o) => o.value)).not.toContain("ticket");

  fireEvent.change(belongs, { target: { value: "p1" } });
  fireEvent.change(screen.getByPlaceholderText("Note"), { target: { value: "Project note" } });
  fireEvent.click(screen.getByRole("button", { name: "Add note" }));

  await waitFor(() =>
    expect(notesSave).toHaveBeenCalledWith({ body: "Project note", scope: "project", refId: "p1", title: undefined }),
  );
});

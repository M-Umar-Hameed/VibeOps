import { expect, test, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { QueryClientProvider, QueryClient } from "@tanstack/react-query";

const apiFetch = vi.fn();
vi.mock("../../api/client.js", () => ({ apiFetch: (...a: any[]) => apiFetch(...a) }));

import { AgentsConfigCard } from "./AgentsConfigCard.js";
import { getKnownModelsForAgent } from "../../lib/knownModels.js";
const wrap = (ui: any) => <QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>;

beforeEach(() => {
  apiFetch.mockReset().mockImplementation((path: string, opts?: any) => {
    if (path === "/forge/agents" && !opts) {
      return Promise.resolve([{ name: "fake", roles: ["plan", "work", "review"], models: [{ name: "smart", tier: "expensive", quality: 5 }] }]);
    }
    if (path.startsWith("/settings/forge.defaultModel.") && opts?.method === "PATCH") {
      return Promise.resolve({ value: opts.body.value });
    }
    if (path === "/settings/forge.defaultModel.work" && !opts) return Promise.resolve({ value: "fake:smart" });
    return Promise.resolve({ value: "" });
  });
});

test("renders a default-model select per role with Auto and agent:model options", async () => {
  render(wrap(<AgentsConfigCard />));
  await waitFor(() => screen.getByLabelText("Default model for plan"));
  for (const role of ["plan", "work", "review"]) {
    expect(screen.getByLabelText(`Default model for ${role}`)).toBeInTheDocument();
  }
  await waitFor(() => expect(document.querySelector('option[value="fake:smart"]')).not.toBeNull());
  const work = screen.getByLabelText("Default model for work") as HTMLSelectElement;
  await waitFor(() => expect(work.value).toBe("fake:smart"));
});

test("changing a role default persists via PATCH", async () => {
  render(wrap(<AgentsConfigCard />));
  await waitFor(() => screen.getByLabelText("Default model for plan"));
  await waitFor(() => expect(document.querySelector('option[value="fake:smart"]')).not.toBeNull());
  fireEvent.change(screen.getByLabelText("Default model for plan"), { target: { value: "fake:smart" } });
  await waitFor(() =>
    expect(apiFetch).toHaveBeenCalledWith("/settings/forge.defaultModel.plan", { method: "PATCH", body: { value: "fake:smart" } }),
  );
});

test("a key (http) agent shows the plan, work and review role checkboxes and the cost note", async () => {
  // The own loop runs work on a key lane too, so the work box is offered and the cost is said.
  apiFetch.mockReset().mockImplementation((path: string, opts?: any) => {
    if (path === "/forge/agents" && !opts) {
      return Promise.resolve([{ name: "openrouter", type: "http", roles: [], models: [] }]);
    }
    if (path === "/relay/agents/openrouter/catalog" && !opts) {
      return Promise.resolve({ models: [] });
    }
    return Promise.resolve({ value: "" });
  });
  render(wrap(<AgentsConfigCard />));
  await waitFor(() => screen.getByText("openrouter"));
  expect(screen.getAllByRole("checkbox")).toHaveLength(3);
  expect(screen.getByRole("checkbox", { name: "plan" })).toBeInTheDocument();
  expect(screen.getByRole("checkbox", { name: "work" })).toBeInTheDocument();
  expect(screen.getByRole("checkbox", { name: "review" })).toBeInTheDocument();
  expect(screen.getByText("Work with this lane costs money at the provider.")).toBeInTheDocument();
});

test("saving a key agent with work ticked PATCHes roles: ['work']", async () => {
  const patchCalls: any[] = [];
  apiFetch.mockReset().mockImplementation((path: string, opts?: any) => {
    if (path === "/forge/agents" && !opts) {
      return Promise.resolve([{ name: "openrouter", type: "http", roles: [], models: [] }]);
    }
    if (path === "/relay/agents/openrouter/catalog" && !opts) {
      return Promise.resolve({ models: [{ id: "a/b", tools: true, vision: false }] });
    }
    if (path === "/relay/agents/openrouter" && opts?.method === "PATCH") {
      patchCalls.push(opts.body);
      return Promise.resolve({ name: "openrouter", roles: opts.body.roles, models: opts.body.models });
    }
    return Promise.resolve({ value: "" });
  });
  render(wrap(<AgentsConfigCard />));
  await waitFor(() => screen.getByText("openrouter"));
  fireEvent.change(await screen.findByLabelText("Add model from dropdown for openrouter"), { target: { value: "a/b" } });
  fireEvent.click(screen.getByRole("checkbox", { name: "work" }));
  fireEvent.click(screen.getByText("Save"));
  await waitFor(() => expect(patchCalls).toHaveLength(1));
  expect(patchCalls[0].roles).toEqual(["work"]);
});

test("saving a key agent with plan ticked PATCHes roles: ['plan'] and its models", async () => {
  const patchCalls: any[] = [];
  apiFetch.mockReset().mockImplementation((path: string, opts?: any) => {
    if (path === "/forge/agents" && !opts) {
      return Promise.resolve([{ name: "openrouter", type: "http", roles: [], models: [] }]);
    }
    if (path === "/relay/agents/openrouter/catalog" && !opts) {
      return Promise.resolve({ models: [{ id: "a/b", tools: false, vision: false }] });
    }
    if (path === "/relay/agents/openrouter" && opts?.method === "PATCH") {
      patchCalls.push(opts.body);
      return Promise.resolve({ name: "openrouter", roles: opts.body.roles, models: opts.body.models });
    }
    return Promise.resolve({ value: "" });
  });
  render(wrap(<AgentsConfigCard />));
  await waitFor(() => screen.getByText("openrouter"));
  const add = await screen.findByLabelText("Add model from dropdown for openrouter");
  fireEvent.change(add, { target: { value: "a/b" } });
  fireEvent.click(screen.getAllByRole("checkbox")[0]); // "plan"
  fireEvent.click(screen.getByText("Save"));
  await waitFor(() => expect(patchCalls).toHaveLength(1));
  expect(patchCalls[0]).toEqual({
    roles: ["plan"],
    models: [{ name: "a/b", tier: "cheap", quality: 3 }],
  });
});

test("a key agent offers catalog ids in the add-model dropdown", async () => {
  apiFetch.mockReset().mockImplementation((path: string, opts?: any) => {
    if (path === "/forge/agents" && !opts) {
      return Promise.resolve([{ name: "openrouter", type: "http", roles: [], models: [] }]);
    }
    if (path === "/relay/agents/openrouter/catalog" && !opts) {
      return Promise.resolve({ models: [{ id: "a/b", tools: false, vision: false }, { id: "c/d", tools: true, vision: false }] });
    }
    return Promise.resolve({ value: "" });
  });
  render(wrap(<AgentsConfigCard />));
  const add = await screen.findByLabelText("Add model from dropdown for openrouter");
  expect(add.querySelector("option[value='a/b']")).not.toBeNull();
  expect(add.querySelector("option[value='c/d']")).not.toBeNull();
});

test("a cli agent still renders roles and Save stays disabled until one is picked", async () => {
  apiFetch.mockReset().mockImplementation((path: string, opts?: any) => {
    if (path === "/forge/agents" && !opts) {
      return Promise.resolve([{ name: "fake", roles: [], models: [] }]);
    }
    return Promise.resolve({ value: "" });
  });
  render(wrap(<AgentsConfigCard />));
  await waitFor(() => screen.getByText("fake"));
  const checkboxes = screen.getAllByRole("checkbox");
  expect(checkboxes).toHaveLength(3);
  expect((screen.getByText("Save") as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(checkboxes[0]);
  await waitFor(() => expect((screen.getByText("Save") as HTMLButtonElement).disabled).toBe(false));
});

test("an sdk lane shows all three roles, locked to work", async () => {
  apiFetch.mockReset().mockImplementation((path: string, opts?: any) => {
    if (path === "/forge/agents" && !opts) {
      return Promise.resolve([{ name: "claude-sdk", roles: ["work"], models: [], type: "sdk" }]);
    }
    return Promise.resolve({ value: "" });
  });

  render(wrap(<AgentsConfigCard />));

  await waitFor(() => expect(screen.getByRole("heading", { name: "claude-sdk" })).toBeInTheDocument());
  const work = screen.getByRole("checkbox", { name: "work" }) as HTMLInputElement;
  const plan = screen.getByRole("checkbox", { name: "plan" }) as HTMLInputElement;
  const review = screen.getByRole("checkbox", { name: "review" }) as HTMLInputElement;
  expect(work.checked).toBe(true);
  expect(plan.checked).toBe(false);
  expect(review.checked).toBe(false);
  for (const c of [work, plan, review]) {
    expect(c.disabled).toBe(true);
    expect(c.title).toBe("The SDK lane runs the work stage only");
  }
});

test("a failed save says why instead of silently reverting", async () => {
  apiFetch.mockReset().mockImplementation((path: string, opts?: any) => {
    if (path === "/forge/agents" && !opts) {
      return Promise.resolve([{ name: "fake", roles: ["plan"], models: [] }]);
    }
    if (opts?.method === "PATCH" && path.startsWith("/relay/agents/")) {
      return Promise.reject(new Error("model name required"));
    }
    return Promise.resolve({ value: "" });
  });

  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  render(<QueryClientProvider client={client}><AgentsConfigCard /></QueryClientProvider>);

  await waitFor(() => expect(screen.getByRole("heading", { name: "fake" })).toBeInTheDocument());
  fireEvent.click(screen.getByRole("checkbox", { name: "work" }));
  fireEvent.click(screen.getByRole("button", { name: "Save" }));

  await waitFor(() => expect(screen.getByText("model name required")).toBeInTheDocument());
});

test("a broken relay.json shows the reason instead of \"no agents found\"", async () => {
  apiFetch.mockReset().mockRejectedValue(new Error('agent "claude-sdk" of type sdk can only have the "work" role'));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

  render(<QueryClientProvider client={client}><AgentsConfigCard /></QueryClientProvider>);

  await waitFor(() => expect(screen.getByText(/can only have the "work" role/)).toBeInTheDocument());
  expect(screen.queryByText(/No agents found/)).not.toBeInTheDocument();
});

test("a cli agent picks models only from a dropdown of known models and auto-fills tier", async () => {
  apiFetch.mockReset().mockImplementation((path: string, opts?: any) => {
    if (path === "/forge/agents" && !opts) {
      return Promise.resolve([{ name: "claude", roles: ["plan", "work"], models: [] }]);
    }
    return Promise.resolve({ value: "" });
  });
  render(wrap(<AgentsConfigCard />));
  await waitFor(() => expect(screen.getByRole("heading", { name: "claude" })).toBeInTheDocument());
  expect(screen.queryByRole("textbox")).toBeNull();
  const cheap = getKnownModelsForAgent("claude").find((m) => m.tier === "cheap")!.id;
  fireEvent.change(screen.getByLabelText("Add model from dropdown for claude"), { target: { value: cheap } });
  const row = screen.getByLabelText("Model 1 for claude") as HTMLSelectElement;
  expect(row.value).toBe(cheap);
  const tierSelect = screen.getAllByRole("combobox").find(s => (s as HTMLSelectElement).value === "cheap");
  expect(tierSelect).toBeDefined();
});

test("a saved model missing from the known list stays selected instead of blanking", async () => {
  apiFetch.mockReset().mockImplementation((path: string, opts?: any) => {
    if (path === "/forge/agents" && !opts) {
      return Promise.resolve([{ name: "claude", roles: ["plan"], models: [{ name: "Claude 5 Plus", tier: "expensive", quality: 5 }] }]);
    }
    return Promise.resolve({ value: "" });
  });
  render(wrap(<AgentsConfigCard />));
  const row = await screen.findByLabelText("Model 1 for claude") as HTMLSelectElement;
  expect(row.value).toBe("Claude 5 Plus");
});

test("an sdk lane with corrupted roles in agent state only saves work role", async () => {
  const patchCalls: any[] = [];
  apiFetch.mockReset().mockImplementation((path: string, opts?: any) => {
    if (path === "/forge/agents" && !opts) {
      return Promise.resolve([{ name: "claude-sdk", type: "sdk", roles: ["work", "plan", "review"], models: [] }]);
    }
    if (path === "/relay/agents/claude-sdk" && opts?.method === "PATCH") {
      patchCalls.push(opts.body);
      return Promise.resolve({ name: "claude-sdk", roles: opts.body.roles, models: opts.body.models });
    }
    return Promise.resolve({ value: "" });
  });
  render(wrap(<AgentsConfigCard />));
  await waitFor(() => expect(screen.getByRole("heading", { name: "claude-sdk" })).toBeInTheDocument());

  fireEvent.change(screen.getByLabelText("Add model from dropdown for claude-sdk"), { target: { value: getKnownModelsForAgent("claude-sdk").find((m) => m.tier === "cheap")!.id } });
  fireEvent.click(screen.getByText("Save"));

  await waitFor(() => expect(patchCalls).toHaveLength(1));
  expect(patchCalls[0].roles).toEqual(["work"]);
});

test("auto-repair button calls /relay/bootstrap when error is displayed", async () => {
  let bootstrapCalled = false;
  apiFetch.mockReset().mockImplementation((path: string, opts?: any) => {
    if (path === "/forge/agents" && !opts) {
      return Promise.reject(new Error('agent "claude-sdk" of type sdk can only have the "work" role'));
    }
    if (path === "/relay/bootstrap" && opts?.method === "POST") {
      bootstrapCalled = true;
      return Promise.resolve({ config: {}, added: [] });
    }
    return Promise.resolve({ value: "" });
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><AgentsConfigCard /></QueryClientProvider>);

  await waitFor(() => expect(screen.getByText(/can only have the "work" role/)).toBeInTheDocument());
  const repairBtn = screen.getByText("Repair config");
  expect(repairBtn).toBeInTheDocument();
  fireEvent.click(repairBtn);
  await waitFor(() => expect(bootstrapCalled).toBe(true));
});

test("the per-agent Save button sits in a sticky header with the agent name", async () => {
  render(wrap(<AgentsConfigCard />));
  const save = await screen.findByRole("button", { name: "Save" });
  const bar = save.closest(".sticky");
  expect(bar).not.toBeNull();
  expect(bar?.textContent).toContain("fake");
});

test("role default effort select PATCHes model#level, keeps/drops on model change, disables without levels, and shows error", async () => {
  let workVal = "fake:model-a#high";
  apiFetch.mockReset().mockImplementation((path: string, opts?: any) => {
    if (path === "/forge/agents" && !opts) {
      return Promise.resolve([{
        name: "fake",
        roles: ["plan", "work", "review"],
        models: [
          { name: "model-a", tier: "expensive", quality: 5, efforts: ["low", "high"] },
          { name: "model-b", tier: "cheap", quality: 3, efforts: ["low", "high"] },
          { name: "model-c", tier: "free", quality: 2, efforts: ["low"] },
          { name: "model-plain", tier: "free", quality: 1, efforts: [] },
        ],
      }]);
    }
    if (path === "/settings/forge.defaultModel.work" && !opts) return Promise.resolve({ value: workVal });
    if (path === "/settings/forge.defaultModel.plan" && !opts) return Promise.resolve({ value: "" });
    if (path === "/settings/forge.defaultModel.work" && opts?.method === "PATCH") {
      if (opts.body.value === "fake:model-b#high") return Promise.reject(new Error('fake / model-b has no effort level "high"'));
      workVal = opts.body.value;
      return Promise.resolve({ value: workVal });
    }
    if (path.startsWith("/settings/forge.defaultModel.") && opts?.method === "PATCH") {
      return Promise.resolve({ value: opts.body.value });
    }
    return Promise.resolve({ value: "" });
  });
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  render(<QueryClientProvider client={client}><AgentsConfigCard /></QueryClientProvider>);

  await waitFor(() => expect((screen.getByLabelText("Default model for work") as HTMLSelectElement).value).toBe("fake:model-a"));
  expect((screen.getByLabelText("Effort for work") as HTMLSelectElement).value).toBe("high");
  expect(screen.queryByLabelText("Effort for plan")).toBeNull();

  // Keep level when changing to model-b (server rejects to test error surface).
  fireEvent.change(screen.getByLabelText("Default model for work"), { target: { value: "fake:model-b" } });
  await waitFor(() =>
    expect(apiFetch).toHaveBeenCalledWith("/settings/forge.defaultModel.work", { method: "PATCH", body: { value: "fake:model-b#high" } }),
  );
  expect(await screen.findByRole("alert")).toHaveTextContent('has no effort level "high"');

  // Drop level when changing to model-c.
  fireEvent.change(screen.getByLabelText("Default model for work"), { target: { value: "fake:model-c" } });
  await waitFor(() =>
    expect(apiFetch).toHaveBeenCalledWith("/settings/forge.defaultModel.work", { method: "PATCH", body: { value: "fake:model-c" } }),
  );

  // Choosing Low saves model#low.
  await waitFor(() => expect((screen.getByLabelText("Default model for work") as HTMLSelectElement).value).toBe("fake:model-c"));
  fireEvent.change(screen.getByLabelText("Effort for work"), { target: { value: "low" } });
  await waitFor(() =>
    expect(apiFetch).toHaveBeenCalledWith("/settings/forge.defaultModel.work", { method: "PATCH", body: { value: "fake:model-c#low" } }),
  );

  // Switching to model-plain disables effort select.
  fireEvent.change(screen.getByLabelText("Default model for work"), { target: { value: "fake:model-plain" } });
  await waitFor(() => expect(screen.queryByLabelText("Effort for work")).toBeNull());
});

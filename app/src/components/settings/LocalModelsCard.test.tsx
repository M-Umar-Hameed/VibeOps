import { expect, test, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { QueryClientProvider, QueryClient } from "@tanstack/react-query";

const apiFetch = vi.fn();
vi.mock("../../api/client.js", () => ({ apiFetch: (...a: any[]) => apiFetch(...a) }));

import { LocalModelsCard } from "./LocalModelsCard.js";

const wrap = (ui: any) => (
  <QueryClientProvider client={new QueryClient({ defaultOptions: { mutations: { retry: false } } })}>
    {ui}
  </QueryClientProvider>
);

beforeEach(() => {
  apiFetch.mockReset().mockImplementation((path: string, opts?: any) => {
    if (path === "/forge/agents" && !opts) {
      return Promise.resolve([]);
    }
    return Promise.resolve({ value: "" });
  });
});

test("only local: true lanes render; non-local is hidden; empty or non-array shows no list", async () => {
  apiFetch.mockReset().mockImplementation((path: string, opts?: any) => {
    if (path === "/forge/agents" && !opts) {
      return Promise.resolve([
        { name: "claude", roles: ["plan", "work"], models: [{ name: "sonnet", tier: "expensive", quality: 5 }] },
        { name: "local-qwen", roles: ["work"], models: [{ name: "qwen2.5-coder", tier: "free", quality: 1 }], local: true, baseUrl: "http://127.0.0.1:8080/v1" },
      ]);
    }
    return Promise.resolve({ value: "" });
  });

  render(wrap(<LocalModelsCard />));
  await waitFor(() => expect(screen.getByText("local-qwen")).toBeInTheDocument());
  expect(screen.queryByText("claude")).toBeNull();

  apiFetch.mockReset().mockImplementation((path: string, opts?: any) => {
    if (path === "/forge/agents" && !opts) {
      return Promise.resolve({ error: "bad" });
    }
    return Promise.resolve({ value: "" });
  });
  // "None" is gone: with no lane the list has no place on the card at all.
  const second = render(wrap(<LocalModelsCard />));
  await waitFor(() => expect(apiFetch.mock.calls.some(([p]) => p === "/forge/agents")).toBe(true));
  expect(within(second.container).queryByText("None")).toBeNull();
  expect(within(second.container).queryByText("Your models")).toBeNull();
});

test("the models already added stand first under Your models, above the forms", async () => {
  apiFetch.mockReset().mockImplementation((path: string, opts?: any) => {
    if (path === "/forge/agents" && !opts) {
      return Promise.resolve([
        { name: "local-qwen", roles: ["work"], models: [{ name: "qwen2.5-coder", tier: "free", quality: 1 }], local: true, baseUrl: "http://127.0.0.1:8080/v1" },
      ]);
    }
    return Promise.resolve({ value: "" });
  });

  render(wrap(<LocalModelsCard />));
  const heading = await screen.findByText("Your models");
  expect(heading.tagName).toBe("H4");
  expect(screen.getByText("local-qwen")).toBeInTheDocument();
  expect(heading.compareDocumentPosition(screen.getByText("Another server")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

test("lane shows model, URL, and latest stored check steps with pass/fail, detail, and ms", async () => {
  const stored = JSON.stringify({
    ok: false,
    at: "2026-12-08T01:00:00.000Z",
    steps: [
      { name: "server", ok: true, detail: "found qwen2.5-coder", ms: 42 },
      { name: "speed", ok: false, detail: "4.2 tok/s < 10", ms: 3100 },
    ],
  });
  apiFetch.mockReset().mockImplementation((path: string, opts?: any) => {
    if (path === "/forge/agents" && !opts) {
      return Promise.resolve([
        { name: "local-qwen", roles: ["work"], models: [{ name: "qwen2.5-coder", tier: "free", quality: 1 }], local: true, baseUrl: "http://127.0.0.1:8080/v1" },
      ]);
    }
    if (path === "/settings/forge.localCheck.local-qwen" && !opts) {
      return Promise.resolve({ value: stored });
    }
    return Promise.resolve({ value: "" });
  });

  render(wrap(<LocalModelsCard />));
  await waitFor(() => expect(screen.getByText("found qwen2.5-coder")).toBeInTheDocument());
  expect(screen.getByText("qwen2.5-coder")).toBeInTheDocument();
  expect(screen.getByText("http://127.0.0.1:8080/v1")).toBeInTheDocument();
  expect(screen.getByText("server")).toBeInTheDocument();
  expect(screen.getByText("speed")).toBeInTheDocument();
  expect(screen.getByText("4.2 tok/s < 10")).toBeInTheDocument();
  expect(screen.getByText("42 ms")).toBeInTheDocument();
  expect(screen.getByText("3100 ms")).toBeInTheDocument();
  expect(screen.getAllByText("Pass").length).toBeGreaterThanOrEqual(1);
  expect(screen.getAllByText("Fail").length).toBeGreaterThanOrEqual(1);
});

test("without a stored check the row says Not checked yet", async () => {
  apiFetch.mockReset().mockImplementation((path: string, opts?: any) => {
    if (path === "/forge/agents" && !opts) {
      return Promise.resolve([
        { name: "local-qwen", roles: ["work"], models: [{ name: "qwen2.5-coder", tier: "free", quality: 1 }], local: true, baseUrl: "http://127.0.0.1:8080/v1" },
      ]);
    }
    return Promise.resolve({ value: "" });
  });

  render(wrap(<LocalModelsCard />));
  await waitFor(() => expect(screen.getByText("Not checked yet")).toBeInTheDocument());
});

test("URL input has placeholder http://127.0.0.1:8080/v1", () => {
  render(wrap(<LocalModelsCard />));
  const urlInput = screen.getByLabelText("Server URL") as HTMLInputElement;
  expect(urlInput.placeholder).toBe("http://127.0.0.1:8080/v1");
});

test("submit with blank context size creates lane and immediately calls check", async () => {
  apiFetch.mockReset().mockImplementation((path: string, opts?: any) => {
    if (path === "/forge/agents" && !opts) return Promise.resolve([]);
    if (path === "/relay/agents/local" && opts?.method === "POST") {
      return Promise.resolve({ name: "local-a", baseUrl: "http://127.0.0.1:8080/v1", model: "qwen" });
    }
    if (path === "/relay/agents/local/local-a/check" && opts?.method === "POST") {
      return Promise.resolve({ ok: true, steps: [] });
    }
    return Promise.resolve({ value: "" });
  });

  render(wrap(<LocalModelsCard />));
  const serverForm = within(screen.getByRole("group", { name: "Add server" }));
  fireEvent.change(serverForm.getByLabelText("Name in VibeOps"), { target: { value: "local-a" } });
  fireEvent.change(serverForm.getByLabelText("Server URL"), { target: { value: "http://127.0.0.1:8080/v1" } });
  fireEvent.change(serverForm.getByLabelText("Model name"), { target: { value: "qwen" } });
  fireEvent.click(serverForm.getByRole("button", { name: "Add and check" }));

  await waitFor(() =>
    expect(apiFetch).toHaveBeenCalledWith("/relay/agents/local", {
      method: "POST",
      body: { name: "local-a", baseUrl: "http://127.0.0.1:8080/v1", model: "qwen" },
    }),
  );
  await waitFor(() =>
    expect(apiFetch).toHaveBeenCalledWith("/relay/agents/local/local-a/check", {
      method: "POST",
      body: undefined,
    }),
  );
});

test("filled context size sends contextTokens as a number", async () => {
  apiFetch.mockReset().mockImplementation((path: string, opts?: any) => {
    if (path === "/forge/agents" && !opts) return Promise.resolve([]);
    if (path === "/relay/agents/local" && opts?.method === "POST") {
      return Promise.resolve({ name: "local-a", baseUrl: "http://127.0.0.1:8080/v1", model: "qwen" });
    }
    if (path === "/relay/agents/local/local-a/check" && opts?.method === "POST") {
      return Promise.resolve({ ok: true, steps: [] });
    }
    return Promise.resolve({ value: "" });
  });

  render(wrap(<LocalModelsCard />));
  const serverForm = within(screen.getByRole("group", { name: "Add server" }));
  fireEvent.change(serverForm.getByLabelText("Name in VibeOps"), { target: { value: "local-a" } });
  fireEvent.change(serverForm.getByLabelText("Server URL"), { target: { value: "http://127.0.0.1:8080/v1" } });
  fireEvent.change(serverForm.getByLabelText("Model name"), { target: { value: "qwen" } });
  fireEvent.change(serverForm.getByLabelText("Context size (optional)"), { target: { value: "32768" } });
  fireEvent.click(serverForm.getByRole("button", { name: "Add and check" }));

  await waitFor(() =>
    expect(apiFetch).toHaveBeenCalledWith("/relay/agents/local", {
      method: "POST",
      body: { name: "local-a", baseUrl: "http://127.0.0.1:8080/v1", model: "qwen", contextTokens: 32768 },
    }),
  );
});

test("create rejection shows error inline, keeps form values, and never calls check", async () => {
  apiFetch.mockReset().mockImplementation((path: string, opts?: any) => {
    if (path === "/forge/agents" && !opts) return Promise.resolve([]);
    if (path === "/relay/agents/local" && opts?.method === "POST") {
      return Promise.reject(new Error('agent "x" already exists'));
    }
    return Promise.resolve({ value: "" });
  });

  render(wrap(<LocalModelsCard />));
  const serverForm = within(screen.getByRole("group", { name: "Add server" }));
  const nameInput = serverForm.getByLabelText("Name in VibeOps") as HTMLInputElement;
  const urlInput = serverForm.getByLabelText("Server URL") as HTMLInputElement;
  const modelInput = serverForm.getByLabelText("Model name") as HTMLInputElement;
  fireEvent.change(nameInput, { target: { value: "x" } });
  fireEvent.change(urlInput, { target: { value: "http://127.0.0.1:8080/v1" } });
  fireEvent.change(modelInput, { target: { value: "qwen" } });
  fireEvent.click(serverForm.getByRole("button", { name: "Add and check" }));

  await waitFor(() => expect(screen.getByText('agent "x" already exists')).toBeInTheDocument());
  expect(nameInput.value).toBe("x");
  expect(urlInput.value).toBe("http://127.0.0.1:8080/v1");
  expect(modelInput.value).toBe("qwen");
  expect(apiFetch).not.toHaveBeenCalledWith("/relay/agents/local/x/check", expect.anything());
});

test("while check is pending, progress text shows and check button is disabled; after resolve, progress goes away", async () => {
  let resolveCheck!: (v: any) => void;
  apiFetch.mockReset().mockImplementation((path: string, opts?: any) => {
    if (path === "/forge/agents" && !opts) {
      return Promise.resolve([
        { name: "local-a", roles: ["work"], models: [{ name: "qwen", tier: "free", quality: 1 }], local: true, baseUrl: "http://127.0.0.1:8080/v1" },
      ]);
    }
    if (path === "/relay/agents/local/local-a/check" && opts?.method === "POST") {
      return new Promise((r) => {
        resolveCheck = r;
      });
    }
    return Promise.resolve({ value: "" });
  });

  render(wrap(<LocalModelsCard />));
  const checkBtn = await screen.findByRole("button", { name: "Check again local-a" }) as HTMLButtonElement;
  fireEvent.click(checkBtn);

  await waitFor(() =>
    expect(screen.getByText(/Checking server, speed, tool call and an edit task/)).toBeInTheDocument(),
  );
  expect(checkBtn.disabled).toBe(true);

  resolveCheck({ ok: true, steps: [] });
  await waitFor(() =>
    expect(screen.queryByText(/Checking server, speed, tool call and an edit task/)).toBeNull(),
  );
  expect(checkBtn.disabled).toBe(false);
});

test("Check again posts to the exact check path", async () => {
  apiFetch.mockReset().mockImplementation((path: string, opts?: any) => {
    if (path === "/forge/agents" && !opts) {
      return Promise.resolve([
        { name: "local-a", roles: ["work"], models: [{ name: "qwen", tier: "free", quality: 1 }], local: true, baseUrl: "http://127.0.0.1:8080/v1" },
      ]);
    }
    if (path === "/relay/agents/local/local-a/check" && opts?.method === "POST") {
      return Promise.resolve({ ok: true, steps: [] });
    }
    return Promise.resolve({ value: "" });
  });

  render(wrap(<LocalModelsCard />));
  const checkBtn = await screen.findByRole("button", { name: "Check again local-a" });
  fireEvent.click(checkBtn);

  await waitFor(() =>
    expect(apiFetch).toHaveBeenCalledWith("/relay/agents/local/local-a/check", {
      method: "POST",
      body: undefined,
    }),
  );
});

test("Remove requires confirmation; Cancel hides it; Confirm remove sends DELETE; rejection shows error", async () => {
  apiFetch.mockReset().mockImplementation((path: string, opts?: any) => {
    if (path === "/forge/agents" && !opts) {
      return Promise.resolve([
        { name: "local-a", roles: ["work"], models: [{ name: "qwen", tier: "free", quality: 1 }], local: true, baseUrl: "http://127.0.0.1:8080/v1" },
      ]);
    }
    if (path === "/relay/agents/local/local-a" && opts?.method === "DELETE") {
      return Promise.reject(new Error("cannot remove"));
    }
    return Promise.resolve({ value: "" });
  });

  render(wrap(<LocalModelsCard />));
  const removeBtn = await screen.findByRole("button", { name: "Remove local-a" });
  fireEvent.click(removeBtn);

  expect(screen.getByRole("button", { name: "Confirm remove" })).toBeInTheDocument();
  expect(apiFetch).not.toHaveBeenCalledWith("/relay/agents/local/local-a", expect.objectContaining({ method: "DELETE" }));

  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(screen.queryByRole("button", { name: "Confirm remove" })).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Remove local-a" }));
  fireEvent.click(screen.getByRole("button", { name: "Confirm remove" }));

  await waitFor(() =>
    expect(apiFetch).toHaveBeenCalledWith("/relay/agents/local/local-a", {
      method: "DELETE",
      body: undefined,
    }),
  );
  await waitFor(() => expect(screen.getByText("cannot remove")).toBeInTheDocument());
});

test("renders task step with label edit task", async () => {
  apiFetch.mockReset().mockImplementation((path: string) => {
    if (path === "/forge/agents") {
      return Promise.resolve([
        { name: "local-a", roles: ["work"], models: [{ name: "qwen", tier: "free", quality: 1 }], local: true, baseUrl: "http://127.0.0.1:8080/v1" },
      ]);
    }
    if (path === "/settings/forge.localCheck.local-a") {
      return Promise.resolve({
        value: JSON.stringify({
          ok: true,
          at: "2026-12-08T00:00:00.000Z",
          steps: [
            { name: "server", ok: true, detail: "ok", ms: 10 },
            { name: "speed", ok: true, detail: "25.0 tok/s", ms: 20 },
            { name: "tools", ok: true, detail: 'Read("package.json")', ms: 30 },
            { name: "task", ok: true, detail: "fixed; turns 3; 2s", ms: 2000 },
          ],
        }),
      });
    }
    return Promise.resolve({ value: "" });
  });

  render(wrap(<LocalModelsCard />));
  expect(await screen.findByText("edit task")).toBeInTheDocument();
  expect(screen.getByText("fixed; turns 3; 2s")).toBeInTheDocument();
});

const Q4_LANE = {
  name: "q4",
  roles: ["work"],
  models: [{ name: "q4", tier: "free", quality: 1 }],
  local: true,
  baseUrl: "http://127.0.0.1:8090/v1",
};

const Q4_SETTING = JSON.stringify({ modelPath: "F:/m.gguf", idleMinutes: 15 });

function mockEngine({
  engine = { lane: "q4", status: "off", since: 0, reason: null, inFlight: 0, blocked: null, gpuMiB: null },
  setting = { value: Q4_SETTING },
  agents = [Q4_LANE],
  post,
}: {
  engine?: Record<string, unknown>;
  setting?: { value: string };
  agents?: unknown[];
  post?: (path: string, body: unknown) => Promise<unknown>;
} = {}) {
  apiFetch.mockReset().mockImplementation((path: string, opts?: any) => {
    if (opts?.method === "POST" && post) return post(path, opts.body);
    if (path === "/forge/agents" && !opts) return Promise.resolve(agents);
    if (path === "/local-engine" && !opts) return Promise.resolve(engine);
    if (path === "/settings/local-engine.q4" && !opts) return Promise.resolve(setting);
    if (path === "/settings/forge.localCheck.q4" && !opts) return Promise.resolve({ value: "" });
    return Promise.resolve({ value: "" });
  });
}

test("prefills the lane name from the model file name", () => {
  mockEngine({ agents: [] });
  render(wrap(<LocalModelsCard />));
  const form = within(screen.getByRole("group", { name: "Add model file" }));
  fireEvent.change(form.getByLabelText("Model file (.gguf path)"), {
    target: { value: "F:\\m\\Qwen4-35B-A3B.Q3_K.gguf" },
  });
  expect((form.getByLabelText("Name in VibeOps") as HTMLInputElement).value).toBe("qwen4-35b-a3b-q3_k");
});

test("shows Loading with elapsed time while loading", async () => {
  mockEngine({
    engine: { lane: "q4", status: "loading", since: Date.now() - 42000, reason: null, inFlight: 0, blocked: null, gpuMiB: null },
  });
  render(wrap(<LocalModelsCard />));
  expect(await screen.findByText("Loading 0:42")).toBeInTheDocument();
});

test("shows the crash reason when off", async () => {
  mockEngine({
    engine: { lane: "q4", status: "off", since: 0, reason: "crashed: CUDA error", inFlight: 0, blocked: null, gpuMiB: null },
  });
  render(wrap(<LocalModelsCard />));
  expect(await screen.findByText("Off: crashed (CUDA error)")).toBeInTheDocument();
});

test("says after a stop by hand that Start is needed", async () => {
  mockEngine({
    engine: { lane: "q4", status: "off", since: 0, reason: "stopped by the user", inFlight: 0, blocked: "q4", gpuMiB: null },
  });
  render(wrap(<LocalModelsCard />));
  expect(await screen.findByText("Off: stopped by hand. Press Start to use it again")).toBeInTheDocument();
});

test("shows Ready with GPU memory and idle unload text", async () => {
  mockEngine({
    engine: { lane: "q4", status: "ready", since: 0, reason: null, inFlight: 0, blocked: null, gpuMiB: 12186 },
  });
  render(wrap(<LocalModelsCard />));
  expect(await screen.findByText("Ready (GPU 11.9 GB)")).toBeInTheDocument();
  expect(screen.getByText("unloads after 15 min idle")).toBeInTheDocument();
});

test("shows Busy with GPU memory", async () => {
  mockEngine({
    engine: { lane: "q4", status: "busy", since: 0, reason: null, inFlight: 1, blocked: null, gpuMiB: 12186 },
  });
  render(wrap(<LocalModelsCard />));
  expect(await screen.findByText("Busy (GPU 11.9 GB)")).toBeInTheDocument();
});

test("shows Off when engine current lane is a different lane", async () => {
  mockEngine({
    engine: { lane: "other", status: "ready", since: 0, reason: null, inFlight: 0, blocked: null, gpuMiB: 12186 },
  });
  render(wrap(<LocalModelsCard />));
  expect(await screen.findByText("Off")).toBeInTheDocument();
  expect(screen.queryByText(/Ready/)).toBeNull();
});

test("asks before stopping a model that runs are using", async () => {
  mockEngine({
    post: (path, body) => {
      if (path === "/local-engine/q4/stop" && !(body as any)?.force) {
        return Promise.reject(Object.assign(new Error(""), { body: { activeRuns: ["a", "b"] } }));
      }
      return Promise.resolve({ stoppedRuns: ["a", "b"] });
    },
  });
  render(wrap(<LocalModelsCard />));
  fireEvent.click(await screen.findByRole("button", { name: "Stop q4" }));
  await waitFor(() =>
    expect(apiFetch).toHaveBeenCalledWith("/local-engine/q4/stop", { method: "POST", body: {} }),
  );
  expect(await screen.findByText("2 runs use this model. Stop them?")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Stop runs and model" }));
  await waitFor(() =>
    expect(apiFetch).toHaveBeenCalledWith("/local-engine/q4/stop", { method: "POST", body: { force: true } }),
  );
});

test("Cancel hides stop confirm", async () => {
  mockEngine({
    post: () => Promise.reject(Object.assign(new Error(""), { body: { activeRuns: ["a", "b"] } })),
  });
  render(wrap(<LocalModelsCard />));
  fireEvent.click(await screen.findByRole("button", { name: "Stop q4" }));
  expect(await screen.findByText("2 runs use this model. Stop them?")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(screen.queryByText("2 runs use this model. Stop them?")).toBeNull();
});

test("offers to resume runs after Start", async () => {
  mockEngine({
    post: (path) => {
      if (path === "/local-engine/q4/start") return Promise.resolve({ resumeTickets: ["t1", "t2"] });
      return Promise.resolve({ ok: true });
    },
  });
  render(wrap(<LocalModelsCard />));
  fireEvent.click(await screen.findByRole("button", { name: "Start q4" }));
  const resumeBtn = await screen.findByRole("button", { name: "Resume 2 runs that stopped with the model" });
  fireEvent.click(resumeBtn);
  await waitFor(() => {
    expect(apiFetch).toHaveBeenCalledWith("/forge/tickets/t1/resume", { method: "POST", body: undefined });
    expect(apiFetch).toHaveBeenCalledWith("/forge/tickets/t2/resume", { method: "POST", body: undefined });
  });
  await waitFor(() =>
    expect(screen.queryByRole("button", { name: "Resume 2 runs that stopped with the model" })).toBeNull(),
  );
});

test("non-engine lane shows no Start or Stop buttons", async () => {
  mockEngine({ setting: { value: "" } });
  render(wrap(<LocalModelsCard />));
  expect(await screen.findByRole("button", { name: "Check again q4" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Remove q4" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Start q4" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Stop q4" })).toBeNull();
});

test("add model file submits path, name, and idleMinutes", async () => {
  mockEngine({
    agents: [],
    post: (path) => {
      if (path === "/local-engine/lanes") return Promise.resolve({ name: "q4" });
      return Promise.resolve({ ok: true, steps: [] });
    },
  });
  render(wrap(<LocalModelsCard />));
  const form = within(screen.getByRole("group", { name: "Add model file" }));
  fireEvent.change(form.getByLabelText("Model file (.gguf path)"), { target: { value: "F:\\m\\q4.gguf" } });
  fireEvent.change(form.getByLabelText("Name in VibeOps"), { target: { value: "q4" } });
  fireEvent.click(form.getByRole("button", { name: "Add model file" }));
  await waitFor(() =>
    expect(apiFetch).toHaveBeenCalledWith("/local-engine/lanes", {
      method: "POST",
      body: { path: "F:\\m\\q4.gguf", name: "q4", idleMinutes: 15 },
    }),
  );
});

test("add model file sends the program when it is filled in", async () => {
  mockEngine({
    agents: [],
    post: (path) => {
      if (path === "/local-engine/lanes") return Promise.resolve({ name: "q4" });
      return Promise.resolve({ ok: true, steps: [] });
    },
  });
  render(wrap(<LocalModelsCard />));
  const form = within(screen.getByRole("group", { name: "Add model file" }));
  fireEvent.change(form.getByLabelText("Model file (.gguf path)"), { target: { value: "F:\\m\\q4.gguf" } });
  fireEvent.change(form.getByLabelText("Name in VibeOps"), { target: { value: "q4" } });
  fireEvent.change(form.getByLabelText("Engine program (llama-server path)"), {
    target: { value: "  F:\\llama.cpp\\llama-server.exe  " },
  });
  fireEvent.click(form.getByRole("button", { name: "Add model file" }));
  await waitFor(() =>
    expect(apiFetch).toHaveBeenCalledWith("/local-engine/lanes", {
      method: "POST",
      body: { path: "F:\\m\\q4.gguf", name: "q4", idleMinutes: 15, program: "F:\\llama.cpp\\llama-server.exe" },
    }),
  );
  await waitFor(() =>
    expect((form.getByLabelText("Engine program (llama-server path)") as HTMLInputElement).value).toBe(""),
  );
});

test("without a built-in engine the program is required and the download link is shown", async () => {
  mockEngine({
    agents: [],
    engine: { lane: null, status: "off", since: 0, reason: null, inFlight: 0, blocked: null, gpuMiB: null, builtIn: false },
  });
  render(wrap(<LocalModelsCard />));
  const form = within(screen.getByRole("group", { name: "Add model file" }));
  fireEvent.change(form.getByLabelText("Model file (.gguf path)"), { target: { value: "F:\\m\\q4.gguf" } });
  fireEvent.change(form.getByLabelText("Name in VibeOps"), { target: { value: "q4" } });
  const link = await form.findByRole("link", { name: "llama.cpp downloads" });
  expect(link).toHaveAttribute("href", "https://github.com/ggml-org/llama.cpp/releases");
  const button = form.getByRole("button", { name: "Add model file" });
  expect(button).toBeDisabled();
  expect(button).toHaveAttribute("title", "Enter the path of llama-server");
  fireEvent.change(form.getByLabelText("Engine program (llama-server path)"), {
    target: { value: "F:\\llama.cpp\\llama-server.exe" },
  });
  expect(button).toBeEnabled();
});

test("add model file shows server error inline under the form", async () => {
  mockEngine({
    agents: [],
    post: () => Promise.reject(new Error("path must be an existing .gguf file")),
  });
  render(wrap(<LocalModelsCard />));
  const form = within(screen.getByRole("group", { name: "Add model file" }));
  fireEvent.change(form.getByLabelText("Model file (.gguf path)"), { target: { value: "F:\\m\\bad.bin" } });
  fireEvent.change(form.getByLabelText("Name in VibeOps"), { target: { value: "bad" } });
  fireEvent.click(form.getByRole("button", { name: "Add model file" }));
  expect(await form.findByText("path must be an existing .gguf file")).toBeInTheDocument();
});

const OLLAMA_URL = "http://127.0.0.1:11434/v1";
const ollamaWith = (models: unknown[]) => ({ program: "Ollama", baseUrl: OLLAMA_URL, models });

function mockFound(servers: unknown[], agents: unknown[] = []) {
  apiFetch.mockReset().mockImplementation((path: string, opts?: any) => {
    if (path === "/forge/agents" && !opts) return Promise.resolve(agents);
    if (path === "/relay/agents/local/found" && !opts) return Promise.resolve({ servers });
    if (path === "/relay/agents/local" && opts?.method === "POST") return Promise.resolve({ name: opts.body.name });
    if (path.endsWith("/check") && opts?.method === "POST") return Promise.resolve({ ok: true, steps: [] });
    return Promise.resolve({ value: "" });
  });
}

const foundCalls = () => apiFetch.mock.calls.filter((c) => c[0] === "/relay/agents/local/found").length;

test("found servers show the program, the address and an Add button for each model", async () => {
  mockFound([ollamaWith([{ id: "qwen2.5-coder:7b", context: 4096 }, { id: "llama3.1" }])]);
  render(wrap(<LocalModelsCard />));
  expect(await screen.findByText("Found on this computer")).toBeInTheDocument();
  expect(screen.getByText("Ollama")).toBeInTheDocument();
  expect(screen.getByText(OLLAMA_URL)).toBeInTheDocument();
  expect(screen.getByText("qwen2.5-coder:7b")).toBeInTheDocument();
  expect(screen.getByText("llama3.1")).toBeInTheDocument();
  expect(screen.getAllByRole("button", { name: "Add" })).toHaveLength(2);
});

test("Add makes a lane named after the model and starts its check", async () => {
  mockFound([ollamaWith([{ id: "qwen2.5-coder:7b" }])]);
  render(wrap(<LocalModelsCard />));
  fireEvent.click(await screen.findByRole("button", { name: "Add" }));
  await waitFor(() =>
    expect(apiFetch).toHaveBeenCalledWith("/relay/agents/local", {
      method: "POST",
      body: { name: "local-qwen2-5-coder-7b", baseUrl: OLLAMA_URL, model: "qwen2.5-coder:7b" },
    }),
  );
  await waitFor(() =>
    expect(apiFetch).toHaveBeenCalledWith("/relay/agents/local/local-qwen2-5-coder-7b/check", {
      method: "POST",
      body: undefined,
    }),
  );
});

test("Add takes a number behind the lane name when the name is taken", async () => {
  mockFound(
    [ollamaWith([{ id: "qwen2.5-coder:7b" }])],
    [{ name: "local-qwen2-5-coder-7b", roles: ["work"], models: [], local: true, baseUrl: OLLAMA_URL }],
  );
  render(wrap(<LocalModelsCard />));
  fireEvent.click(await screen.findByRole("button", { name: "Add" }));
  await waitFor(() =>
    expect(apiFetch).toHaveBeenCalledWith("/relay/agents/local", {
      method: "POST",
      body: { name: "local-qwen2-5-coder-7b-2", baseUrl: OLLAMA_URL, model: "qwen2.5-coder:7b" },
    }),
  );
});

test("a model that a lane already uses says in use as, without Add", async () => {
  mockFound([ollamaWith([{ id: "qwen2.5-coder:7b", lane: "local-qwen" }])]);
  render(wrap(<LocalModelsCard />));
  expect(await screen.findByText("in use as local-qwen")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Add" })).toBeNull();
});

test("a server without a model says so", async () => {
  mockFound([ollamaWith([])]);
  render(wrap(<LocalModelsCard />));
  expect(await screen.findByText('Ollama runs here and has no model yet. Load one there, then press "Look again".')).toBeInTheDocument();
});

test("with nothing found one line says what to start, and Look again asks again", async () => {
  mockFound([]);
  render(wrap(<LocalModelsCard />));
  expect(await screen.findByText("No Ollama or LM Studio runs right now. Start it and look again.")).toBeInTheDocument();
  const before = foundCalls();
  fireEvent.click(screen.getByRole("button", { name: "Look again" }));
  await waitFor(() => expect(foundCalls()).toBe(before + 1));
});

test("the two forms have titles", async () => {
  mockFound([]);
  render(wrap(<LocalModelsCard />));
  expect(await screen.findByText("Another server")).toBeInTheDocument();
  expect(screen.getByText("A model file that VibeOps starts")).toBeInTheDocument();
});

const LOOP_LANE = {
  name: "old-local",
  roles: ["work"],
  models: [{ name: "qwen", tier: "free", quality: 1 }],
  local: true,
  baseUrl: "http://127.0.0.1:8080/v1",
};
const USE_OWN = "Use VibeOps' own loop for old-local";

function mockLoop(loop: "own" | "program", patchError?: string) {
  apiFetch.mockReset().mockImplementation((path: string, opts?: any) => {
    if (path === "/forge/agents" && !opts) return Promise.resolve([{ ...LOOP_LANE, loop }]);
    if (path === "/relay/agents/old-local" && opts?.method === "PATCH") {
      return patchError ? Promise.reject(new Error(patchError)) : Promise.resolve({ name: "old-local", roles: ["work"], models: LOOP_LANE.models, loop: "own" });
    }
    if (path === "/relay/agents/local/old-local/check" && opts?.method === "POST") return Promise.resolve({ ok: true, steps: [] });
    return Promise.resolve({ value: "" });
  });
}

test("a lane on the Claude program shows the line and the button; a lane on own shows nothing", async () => {
  mockLoop("program");
  const { unmount } = render(wrap(<LocalModelsCard />));
  expect(await screen.findByText("Works through the Claude program.")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: USE_OWN })).toBeInTheDocument();
  unmount();

  mockLoop("own");
  render(wrap(<LocalModelsCard />));
  expect(await screen.findByRole("button", { name: "Check again old-local" })).toBeInTheDocument();
  expect(screen.queryByText("Works through the Claude program.")).toBeNull();
  expect(screen.queryByRole("button", { name: USE_OWN })).toBeNull();
});

test("the button sends the PATCH with own, asks the lanes again, then starts the check", async () => {
  mockLoop("program");
  render(wrap(<LocalModelsCard />));
  fireEvent.click(await screen.findByRole("button", { name: USE_OWN }));

  await waitFor(() =>
    expect(apiFetch).toHaveBeenCalledWith("/relay/agents/old-local", { method: "PATCH", body: { loop: "own" } }),
  );
  await waitFor(() =>
    expect(apiFetch).toHaveBeenCalledWith("/relay/agents/local/old-local/check", { method: "POST", body: undefined }),
  );
  const paths = apiFetch.mock.calls.map((c) => c[0]);
  expect(paths.indexOf("/relay/agents/local/old-local/check")).toBeGreaterThan(paths.indexOf("/relay/agents/old-local"));
  expect(paths.lastIndexOf("/forge/agents")).toBeGreaterThan(paths.indexOf("/relay/agents/old-local"));
});

test("an error of the PATCH shows under the line and no check starts", async () => {
  mockLoop("program", "only a local lane can change its loop");
  render(wrap(<LocalModelsCard />));
  fireEvent.click(await screen.findByRole("button", { name: USE_OWN }));
  expect(await screen.findByText("only a local lane can change its loop")).toBeInTheDocument();
  expect(apiFetch).not.toHaveBeenCalledWith("/relay/agents/local/old-local/check", expect.anything());
});

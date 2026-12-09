import { expect, test, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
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

test("only local: true lanes render; non-local is hidden; empty or non-array shows None", async () => {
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
  render(wrap(<LocalModelsCard />));
  await waitFor(() => expect(screen.getByText("None")).toBeInTheDocument());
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
  expect(screen.getAllByText("pass").length).toBeGreaterThanOrEqual(1);
  expect(screen.getAllByText("fail").length).toBeGreaterThanOrEqual(1);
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
  fireEvent.change(screen.getByLabelText("Lane name"), { target: { value: "local-a" } });
  fireEvent.change(screen.getByLabelText("Server URL"), { target: { value: "http://127.0.0.1:8080/v1" } });
  fireEvent.change(screen.getByLabelText("Model name"), { target: { value: "qwen" } });
  fireEvent.click(screen.getByRole("button", { name: "Add and check" }));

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
  fireEvent.change(screen.getByLabelText("Lane name"), { target: { value: "local-a" } });
  fireEvent.change(screen.getByLabelText("Server URL"), { target: { value: "http://127.0.0.1:8080/v1" } });
  fireEvent.change(screen.getByLabelText("Model name"), { target: { value: "qwen" } });
  fireEvent.change(screen.getByLabelText("Context size (optional)"), { target: { value: "32768" } });
  fireEvent.click(screen.getByRole("button", { name: "Add and check" }));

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
  const nameInput = screen.getByLabelText("Lane name") as HTMLInputElement;
  const urlInput = screen.getByLabelText("Server URL") as HTMLInputElement;
  const modelInput = screen.getByLabelText("Model name") as HTMLInputElement;
  fireEvent.change(nameInput, { target: { value: "x" } });
  fireEvent.change(urlInput, { target: { value: "http://127.0.0.1:8080/v1" } });
  fireEvent.change(modelInput, { target: { value: "qwen" } });
  fireEvent.click(screen.getByRole("button", { name: "Add and check" }));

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

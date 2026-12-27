import { expect, test, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { QueryClientProvider, QueryClient } from "@tanstack/react-query";

const apiFetch = vi.fn();
vi.mock("../../api/client.js", () => ({ apiFetch: (...a: any[]) => apiFetch(...a) }));
vi.mock("@tanstack/react-router", () => ({ Link: (p: any) => <a href={p.to}>{p.children}</a> }));

import { AIModelsTab } from "./AIModelsTab.js";
const wrap = (ui: any) => <QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>;

beforeEach(() => {
  apiFetch.mockReset().mockImplementation((path: string, opts?: any) => {
    if (path === "/settings/ai.routing_strategy" && !opts) return Promise.resolve({ value: "cost" });
    if (path === "/settings/ai.routing_strategy" && opts?.method === "PATCH") return Promise.resolve({ value: opts.body.value });
    if (path === "/settings/agents.commProfile" && !opts) return Promise.resolve({ value: "off" });
    if (path === "/settings/agents.commProfile" && opts?.method === "PATCH") return Promise.resolve({ value: opts.body.value });
    return Promise.resolve({ value: "" });
  });
});

test("selecting Maximum Intelligence persists the routing strategy via PATCH", async () => {
  render(wrap(<AIModelsTab />));
  await waitFor(() => expect(screen.getByText("Maximum intelligence")).toBeInTheDocument());
  fireEvent.click(screen.getByText("Maximum intelligence"));
  await waitFor(() =>
    expect(apiFetch).toHaveBeenCalledWith("/settings/ai.routing_strategy", { method: "PATCH", body: { value: "max" } }),
  );
});

test("switching the comm profile to Off persists via PATCH", async () => {
  render(wrap(<AIModelsTab />));
  await waitFor(() => expect(screen.getAllByRole("combobox").length).toBeGreaterThan(0));
  // Multiple selects exist now (voyage model + comm profile); pick the comm one.
  const commSelect = screen.getAllByRole("combobox").find((el) => el.querySelector('option[value="auto"]'))!;
  fireEvent.change(commSelect, { target: { value: "off" } });
  await waitFor(() =>
    expect(apiFetch).toHaveBeenCalledWith("/settings/agents.commProfile", { method: "PATCH", body: { value: "off" } }),
  );
});

test("voyage dropdown offers only the Voyage 4 models, voyage-4-large by default", async () => {
  render(wrap(<AIModelsTab />));
  const select = await screen.findByLabelText<HTMLSelectElement>("Model");
  expect(Array.from(select.options, (o) => o.value)).toEqual(["voyage-4-large", "voyage-4", "voyage-4-lite"]);
  expect(select.value).toBe("voyage-4-large");
});

test.each([["voyage-3", "voyage-4-large"], ["voyage-4-lite", "voyage-4-lite"]])("a stored %s shows as %s", async (stored, shown) => {
  apiFetch.mockImplementation((path: string) => Promise.resolve({ value: path === "/settings/voyage.model" ? stored : "" }));
  render(wrap(<AIModelsTab />));
  await waitFor(() => expect(apiFetch.mock.calls.map((c) => c[0])).toContain("/settings/voyage.model"));
  await waitFor(() => expect(screen.getByLabelText<HTMLSelectElement>("Model").value).toBe(shown));
});

test("Voyage texts say what is sent and what stays on this computer", async () => {
  render(wrap(<AIModelsTab />));
  expect(await screen.findByText(/the text of notes, documents, indexed sessions and chats is sent to Voyage/)).toBeInTheDocument();
  expect(screen.getByText(/without it, everything is embedded on this computer/i)).toBeInTheDocument();
  expect(screen.getByText(/search questions never leave this computer/i)).toBeInTheDocument();
});

test("providers section explains passthrough keys and distinguishes Voyage", async () => {
  render(wrap(<AIModelsTab />));
  await waitFor(() => expect(screen.getByText("Optional provider API keys")).toBeInTheDocument());
  expect(screen.getByText(/No other program gets the key, and this page never shows it again/i)).toBeInTheDocument();
  expect(screen.getByText("Embeddings (used by VibeOps)")).toBeInTheDocument();
  expect(screen.getByText(/VibeOps itself uses this key/i)).toBeInTheDocument();
});

test("Local Node / Ollama passthrough control is removed", async () => {
  render(wrap(<AIModelsTab />));
  await waitFor(() => expect(screen.getByText("Anthropic")).toBeInTheDocument());
  expect(screen.queryByText("Local Node")).toBeNull();
  // The found-servers line names Ollama now; only the removed passthrough control must stay gone.
  expect(screen.queryByText(/Ollama passthrough/i)).toBeNull();
});

test("concurrent run cap renders fetched value and patches on change", async () => {
  apiFetch.mockReset().mockImplementation((path: string, opts?: any) => {
    if (path === "/settings/forge.maxActiveRuns" && !opts) return Promise.resolve({ value: "5" });
    if (path === "/settings/forge.maxActiveRuns" && opts?.method === "PATCH") return Promise.resolve({ value: opts.body.value });
    if (path === "/settings/ai.routing_strategy") return Promise.resolve({ value: "cost" });
    if (path === "/settings/agents.commProfile") return Promise.resolve({ value: "off" });
    return Promise.resolve({ value: "" });
  });

  render(wrap(<AIModelsTab />));
  const input = await screen.findByTestId("maxActiveRuns");
  await waitFor(() => expect(input).toHaveValue(5));

  fireEvent.change(input, { target: { value: "2" } });
  fireEvent.blur(input);
  await waitFor(() =>
    expect(apiFetch).toHaveBeenCalledWith("/settings/forge.maxActiveRuns", { method: "PATCH", body: { value: "2" } }),
  );
});

test("rounds after a refusal renders the fetched value, patches on change and shows its sentence", async () => {
  apiFetch.mockReset().mockImplementation((path: string, opts?: any) => {
    if (path === "/settings/forge.secondRounds" && !opts) return Promise.resolve({ value: "1" });
    if (path === "/settings/forge.secondRounds" && opts?.method === "PATCH") return Promise.resolve({ value: opts.body.value });
    if (path === "/settings/ai.routing_strategy") return Promise.resolve({ value: "cost" });
    if (path === "/settings/agents.commProfile") return Promise.resolve({ value: "off" });
    return Promise.resolve({ value: "" });
  });

  render(wrap(<AIModelsTab />));
  const input = await screen.findByTestId("secondRounds");
  await waitFor(() => expect(input).toHaveValue(1));
  expect(screen.getByText("Rounds after a refusal")).toBeInTheDocument();
  expect(screen.getByText("How often the Forge sends refused work back by itself before it asks you. Empty means 1, 0 switches it off.")).toBeInTheDocument();

  fireEvent.change(input, { target: { value: "2" } });
  fireEvent.blur(input);
  await waitFor(() =>
    expect(apiFetch).toHaveBeenCalledWith("/settings/forge.secondRounds", { method: "PATCH", body: { value: "2" } }),
  );
});

test("council context budget renders fetched value and patches on change", async () => {
  apiFetch.mockReset().mockImplementation((path: string, opts?: any) => {
    if (path === "/settings/council.contextTokenBudget" && !opts) return Promise.resolve({ value: "unlimited" });
    if (path === "/settings/council.contextTokenBudget" && opts?.method === "PATCH") return Promise.resolve({ value: opts.body.value });
    if (path === "/settings/ai.routing_strategy") return Promise.resolve({ value: "cost" });
    if (path === "/settings/agents.commProfile") return Promise.resolve({ value: "off" });
    return Promise.resolve({ value: "" });
  });

  render(wrap(<AIModelsTab />));
  const input = await screen.findByLabelText("Council codebase context budget");
  await waitFor(() => expect(input).toHaveValue("unlimited"));

  fireEvent.change(input, { target: { value: "0" } });
  fireEvent.blur(input);
  await waitFor(() =>
    expect(apiFetch).toHaveBeenCalledWith("/settings/council.contextTokenBudget", { method: "PATCH", body: { value: "0" } }),
  );
});

test("Local models heading renders", async () => {
  render(wrap(<AIModelsTab />));
  expect(await screen.findByRole("heading", { name: /Local models/ })).toBeInTheDocument();
});

test("a cap typed digit by digit is saved once, as typed, when the field loses focus", async () => {
  render(wrap(<AIModelsTab />));
  const input = await screen.findByTestId("maxActiveRuns");
  for (const v of ["1", "12"]) fireEvent.change(input, { target: { value: v } });
  expect(apiFetch).not.toHaveBeenCalledWith("/settings/forge.maxActiveRuns", expect.objectContaining({ method: "PATCH" }));
  expect(input).toHaveValue(12);
  fireEvent.blur(input);
  await waitFor(() =>
    expect(apiFetch).toHaveBeenCalledWith("/settings/forge.maxActiveRuns", { method: "PATCH", body: { value: "12" } }),
  );
  expect(apiFetch.mock.calls.filter(([p, o]) => p === "/settings/forge.maxActiveRuns" && o?.method === "PATCH")).toHaveLength(1);
});

test("a provider key that fails to save shows the server error next to the field", async () => {
  apiFetch.mockImplementation((path: string, opts?: any) => {
    if (path === "/settings/anthropic.api_key" && opts?.method === "PATCH") return Promise.reject(new Error("value exceeds 100000 characters"));
    return Promise.resolve({ value: "" });
  });
  render(wrap(<AIModelsTab />));
  const card = (await screen.findByText("Anthropic")).closest(".card") as HTMLElement;
  fireEvent.change(card.querySelector("input")!, { target: { value: "sk-test" } });
  fireEvent.click(within(card).getByText("Save"));
  expect(await within(card).findByText("value exceeds 100000 characters")).toBeInTheDocument();
});

test("every AI settings control that fails to save shows the server error", async () => {
  apiFetch.mockImplementation((path: string, opts?: any) => {
    if (opts?.method === "PATCH") return Promise.reject(new Error(`rejected ${path}`));
    return Promise.resolve({ value: "" });
  });
  render(wrap(<AIModelsTab />));
  await screen.findByText("Maximum intelligence");
  fireEvent.click(screen.getByText("Maximum intelligence"));
  const selects = screen.getAllByRole("combobox");
  fireEvent.change(selects.find((el) => el.querySelector('option[value="auto"]'))!, { target: { value: "off" } });
  fireEvent.change(selects.find((el) => el.querySelector('option[value="voyage-4"]'))!, { target: { value: "voyage-4" } });
  fireEvent.click(screen.getByLabelText(/Self-improving prompts/));
  fireEvent.click(screen.getByLabelText(/Use a lesson by itself after two tickets/));
  for (const input of [screen.getByPlaceholderText("e.g. 500000"), screen.getByPlaceholderText("e.g. 2000000"), screen.getByTestId("maxActiveRuns"), screen.getByTestId("councilContextTokenBudget")]) {
    fireEvent.change(input, { target: { value: "7" } });
    fireEvent.blur(input);
  }
  for (const key of ["ai.routing_strategy", "agents.commProfile", "voyage.model", "prompts.selfImprove", "forge.lessons.auto", "ai.budget.perTicketTokens", "ai.budget.perDayTokens", "forge.maxActiveRuns", "council.contextTokenBudget"]) {
    expect(await screen.findByText(`rejected /settings/${key}`)).toBeInTheDocument();
  }
});

test("self-improving prompts shows updated copy and auto-lesson switch defaults on", async () => {
  render(wrap(<AIModelsTab />));
  expect(await screen.findByText("After refused work a model proposes one lesson. You decide on the Forge page which ones the planner gets.")).toBeInTheDocument();
  expect(screen.queryByText(/prompt-lessons-proposals/)).toBeNull();
  const box = screen.getByLabelText("Use a lesson by itself after two tickets") as HTMLInputElement;
  expect(box.checked).toBe(true);
  fireEvent.click(box);
  await waitFor(() =>
    expect(apiFetch).toHaveBeenCalledWith("/settings/forge.lessons.auto", { method: "PATCH", body: { value: "false" } }),
  );
});

test("chat.read.program field saves on blur and shows a server error", async () => {
  apiFetch.mockReset().mockImplementation((path: string, opts?: any) => {
    if (path === "/settings/chat.read.program" && opts?.method === "PATCH") return Promise.resolve({ ok: true });
    return Promise.resolve({ value: "" });
  });
  const { unmount } = render(wrap(<AIModelsTab />));
  const input = await screen.findByLabelText("Program for pages that need JavaScript (optional)");
  fireEvent.change(input, { target: { value: "/path/to/obscura" } });
  fireEvent.blur(input);
  await waitFor(() =>
    expect(apiFetch).toHaveBeenCalledWith("/settings/chat.read.program", { method: "PATCH", body: { value: "/path/to/obscura" } }),
  );
  unmount();

  apiFetch.mockReset().mockImplementation((path: string, opts?: any) => {
    if (path === "/settings/chat.read.program" && opts?.method === "PATCH") {
      return Promise.reject(new Error("chat.read.program must be the full path of an existing file named obscura or obscura.exe; empty switches it off"));
    }
    return Promise.resolve({ value: "" });
  });
  render(wrap(<AIModelsTab />));
  const errInput = await screen.findByLabelText("Program for pages that need JavaScript (optional)");
  fireEvent.change(errInput, { target: { value: "relative/obscura" } });
  fireEvent.blur(errInput);
  expect(
    await screen.findByText("chat.read.program must be the full path of an existing file named obscura or obscura.exe; empty switches it off"),
  ).toBeInTheDocument();
});

import { expect, test, vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { QueryClientProvider, QueryClient } from "@tanstack/react-query";

// LocalNodeTab now embeds BrowserGrantsCard, which uses react-query.
const withClient = (ui: React.ReactElement) => (
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{ui}</QueryClientProvider>
);

vi.mock("../lib/api.js", () => ({ api: { get: vi.fn(async () => []), post: vi.fn(async () => ({})), patch: vi.fn(async () => ({})), del: vi.fn(async () => ({})) } }));
vi.mock("../api/projects.js", () => ({ projects: { list: vi.fn(async () => []) } }));
vi.mock("../settings.js", () => ({ DEFAULT_BASE_URL: "http://localhost:41787", getSettings: vi.fn(async () => ({ baseUrl: "", apiKey: "" })), saveSettings: vi.fn(async () => {}), detectLocalNode: vi.fn(async () => null) }));
vi.mock("../context/project.js", () => ({ useProject: () => ({ projects: [], activeProjectId: null }) }));
vi.mock("@tanstack/react-router", () => ({ Link: (p: any) => <a href={p.to}>{p.children}</a> }));

// Every input, select and textarea must have a name: aria-label or a label element with text.
function unnamedControls(root: ParentNode) {
  return Array.from(root.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>("input:not([type=hidden]):not([type=file]), select, textarea"))
    .filter((el) => !el.getAttribute("aria-label") && !Array.from(el.labels ?? []).some((l) => l.textContent?.trim()))
    .map((el) => el.outerHTML);
}

// SettingsScreen is now tabbed; the connection UI lives in LocalNodeTab, which
// defaults to the "integrations" tab when rendered via SettingsScreen. Render
// LocalNodeTab directly to test the connection-test path.
import { LocalNodeTab } from "../components/settings/LocalNodeTab.js";
import { saveSettings } from "../settings.js";

test("Test connection shows Connected on success", async () => {
  render(withClient(<LocalNodeTab rejected={false} />));
  fireEvent.click(screen.getByText("Test connection"));
  await waitFor(() => expect(screen.getByText("Connected")).toBeInTheDocument());
});

test("Save shows a pending then saved state", async () => {
  let resolve!: () => void;
  (saveSettings as any).mockImplementationOnce(() => new Promise<void>((r) => { resolve = r; }));
  render(withClient(<LocalNodeTab rejected={false} />));
  fireEvent.click(screen.getByText("Save"));
  expect(await screen.findByText("Saving...")).toBeInTheDocument();
  resolve();
  await waitFor(() => expect(screen.getByText("Saved")).toBeInTheDocument());
});

test("Test connection disables its button while probing", async () => {
  (saveSettings as any).mockImplementationOnce(() => new Promise<void>(() => {})); // test() awaits saveSettings first, so it stays in-flight
  render(withClient(<LocalNodeTab rejected={false} />));
  fireEvent.click(screen.getByText("Test connection"));
  await waitFor(() => expect(screen.getByText("Test connection").closest("button")).toBeDisabled());
});

import { AIModelsTab } from "../components/settings/AIModelsTab.js";
import { api } from "../lib/api.js";

test("rendering AI Models tab issues GET and PATCH for council.contextTokenBudget", async () => {
  (api.get as any).mockImplementation(async (path: string) => {
    if (path === "/settings/council.contextTokenBudget") return { value: "unlimited" };
    return { value: "" };
  });

  render(withClient(<AIModelsTab />));
  const input = await screen.findByLabelText("Council codebase context budget");
  await waitFor(() => expect(input).toHaveValue("unlimited"));
  expect(api.get).toHaveBeenCalledWith("/settings/council.contextTokenBudget");

  fireEvent.change(input, { target: { value: "0" } });
  fireEvent.blur(input);
  await waitFor(() =>
    expect(api.patch).toHaveBeenCalledWith("/settings/council.contextTokenBudget", { value: "0" }),
  );
});

test("AI Models: every form control has an accessible name", async () => {
  const { container } = render(withClient(<AIModelsTab />));
  await screen.findByLabelText("Council codebase context budget");
  expect(unnamedControls(container)).toEqual([]);
});

import { IntegrationsTab } from "../components/settings/IntegrationsTab.js";

test("Integrations: every form control has an accessible name", async () => {
  const { container } = render(withClient(<IntegrationsTab />));
  await screen.findByRole("heading", { name: "Integrations" });
  expect(unnamedControls(container)).toEqual([]);
});

test("Local Node: every form control has an accessible name", () => {
  const { container } = render(withClient(<LocalNodeTab rejected={false} />));
  expect(unnamedControls(container)).toEqual([]);
});

test("the settings page loads no external image", async () => {
  const { container } = render(withClient(<IntegrationsTab />));
  await screen.findByRole("heading", { name: "Integrations" });
  const external = Array.from(container.querySelectorAll("img")).filter((img) => /^https?:/.test(img.getAttribute("src") ?? ""));
  expect(external.map((img) => img.outerHTML)).toEqual([]);
});

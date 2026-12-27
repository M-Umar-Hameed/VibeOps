import { expect, test, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import { QueryClientProvider, QueryClient } from "@tanstack/react-query";

vi.mock("../lib/api.js", () => ({ api: { get: vi.fn(async () => []), post: vi.fn(async () => ({})), patch: vi.fn(async () => ({})), del: vi.fn(async () => ({})) } }));
vi.mock("../api/projects.js", () => ({ projects: { list: vi.fn(async () => []) } }));
vi.mock("../settings.js", () => ({ DEFAULT_BASE_URL: "http://localhost:41787", getSettings: vi.fn(async () => ({ baseUrl: "", apiKey: "" })), saveSettings: vi.fn(async () => {}), detectLocalNode: vi.fn(async () => null) }));
vi.mock("../context/project.js", () => ({ useProject: () => ({ projects: [], activeProjectId: null }) }));
vi.mock("@tanstack/react-router", () => ({ Link: (p: any) => <a href={p.to}>{p.children}</a> }));

import { SettingsScreen } from "./settings.js";

// jsdom has no scrollIntoView; record which element was asked to scroll.
const scrolled: string[] = [];
beforeEach(() => {
  scrolled.length = 0;
  Element.prototype.scrollIntoView = vi.fn(function (this: Element) { scrolled.push(this.id); });
});

const wrap = (ui: any) => <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{ui}</QueryClientProvider>;

test("the address names a card, and the page scrolls to it", async () => {
  window.history.replaceState({}, "", "/settings?tab=ai#local-models");
  render(wrap(<SettingsScreen />));
  await screen.findByRole("heading", { name: "Local models" });
  expect(scrolled).toContain("local-models");
});

test("the provider keys card is scrolled to from its address", async () => {
  window.history.replaceState({}, "", "/settings?tab=ai#api-keys");
  render(wrap(<SettingsScreen />));
  await screen.findByRole("heading", { name: "Optional provider API keys" });
  expect(scrolled).toContain("api-keys");
});

test("a card that is put on the page later is scrolled to as well", async () => {
  window.history.replaceState({}, "", "/settings?tab=ai#late-card");
  render(wrap(<SettingsScreen />));
  const late = document.createElement("div");
  late.id = "late-card";
  document.body.appendChild(late);
  await waitFor(() => expect(scrolled).toContain("late-card"));
  late.remove();
});

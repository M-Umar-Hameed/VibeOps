import { expect, test } from "vitest";
import { readFileSync } from "node:fs";

// The 280px app sidebar is always shown, so viewport breakpoints overstate the
// room these panes have at the 900px window minimum. Their grids follow the
// pane width (container queries) instead.
const containerSized = [
  "src/components/settings/IntegrationsTab.tsx",
  "src/components/settings/AIModelsTab.tsx",
  "src/components/settings/AIUsageTab.tsx",
  "src/components/settings/LocalNodeTab.tsx",
  "src/routes/forge/PipelineSettingsPane.tsx",
];

test("pane grids switch columns on their container width, not the viewport", () => {
  for (const f of containerSized) {
    expect(readFileSync(f, "utf8"), f).not.toMatch(/\b(sm|md|lg):grid-cols-/);
  }
  expect(readFileSync("src/routes/settings.tsx", "utf8")).toMatch(/@container/);
  expect(readFileSync("src/routes/usage.tsx", "utf8")).toMatch(/@container/);
  expect(readFileSync("src/routes/forge/PipelineSettingsPane.tsx", "utf8")).toMatch(/@container/);
});

test("the settings menu stays on top until the window is wide enough for a side column", () => {
  expect(readFileSync("src/routes/settings.tsx", "utf8")).not.toMatch(/\bmd:flex-row\b/);
});

test("the settings menu wraps instead of hiding tabs behind a scrollbar-less strip", () => {
  expect(readFileSync("src/routes/settings.tsx", "utf8")).toMatch(/flex flex-wrap gap-2 xl:block/);
});

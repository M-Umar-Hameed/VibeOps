import { expect, test } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { SandboxDiffViewer } from "./SandboxDiffViewer.js";
import { parseUnifiedDiff } from "../../lib/diff-parse.js";

const oneFileDiff = [
  "diff --git a/src/a.ts b/src/a.ts",
  "index 1111111..2222222 100644",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -1,2 +1,2 @@",
  " keep",
  "-old",
  "+new",
].join("\n");

const twoFileDiff = [
  oneFileDiff,
  "diff --git a/src/b.ts b/src/b.ts",
  "index 3333333..4444444 100644",
  "--- a/src/b.ts",
  "+++ b/src/b.ts",
  "@@ -1,1 +1,1 @@",
  "-x",
  "+y",
].join("\n");

test("unified view colours additions and deletions and mutes headers", () => {
  render(
    <SandboxDiffViewer
      diff={oneFileDiff}
      diffParsed={parseUnifiedDiff(oneFileDiff).files}
      onError={() => {}}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Unified" }));

  const add = screen.getByText("+new");
  expect(add.className).toContain("bg-green-500/10");
  expect(add.className).toContain("text-green-300");

  const del = screen.getByText("-old");
  expect(del.className).toContain("bg-red-500/10");
  expect(del.className).toContain("text-red-300");

  const ctx = screen.getByText("keep");
  expect(ctx.className).toContain("text-on-surface");

  for (const h of [
    "diff --git a/src/a.ts b/src/a.ts",
    "index 1111111..2222222 100644",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -1,2 +1,2 @@",
  ]) {
    const el = screen.getByText(h);
    expect(el.className).toContain("text-on-surface-variant");
    expect(el.className).not.toContain("bg-green-500/10");
    expect(el.className).not.toContain("bg-red-500/10");
  }
});

test("side-by-side hides the file list for one file and shows it for two files", () => {
  const { rerender } = render(
    <SandboxDiffViewer
      diff={oneFileDiff}
      diffParsed={parseUnifiedDiff(oneFileDiff).files}
      onError={() => {}}
    />,
  );
  expect(screen.queryByRole("button", { name: /a\.ts/ })).toBeNull();

  rerender(
    <SandboxDiffViewer
      diff={twoFileDiff}
      diffParsed={parseUnifiedDiff(twoFileDiff).files}
      onError={() => {}}
    />,
  );
  expect(screen.getByRole("button", { name: /a\.ts/ })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: /b\.ts/ })).toBeInTheDocument();
});

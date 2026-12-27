import { expect, test } from "vitest";
import { render, screen } from "@testing-library/react";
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

test("each line is one row with its own colour and sign", () => {
  render(
    <SandboxDiffViewer
      diffParsed={parseUnifiedDiff(oneFileDiff).files}
      onError={() => {}}
    />,
  );

  const add = screen.getByText("new").parentElement!;
  expect(add.className).toContain("flex");
  expect(add.className).toContain("bg-green-500/10");
  expect(add).toHaveTextContent("+");

  const del = screen.getByText("old").parentElement!;
  expect(del.className).toContain("bg-red-500/10");
  expect(del).toHaveTextContent("-");

  const ctx = screen.getByText("keep").parentElement!;
  expect(ctx.className).not.toContain("bg-green-500/10");
  expect(ctx.className).not.toContain("bg-red-500/10");
  expect(screen.queryByRole("button", { name: "Unified" })).toBeNull();
});

test("the bar with Changes and Explain is there only with a ticketId", () => {
  const files = parseUnifiedDiff(oneFileDiff).files;
  const { rerender } = render(<SandboxDiffViewer diffParsed={files} onError={() => {}} />);
  expect(screen.queryByRole("button", { name: "Changes" })).toBeNull();

  rerender(<SandboxDiffViewer ticketId="t1" diffParsed={files} onError={() => {}} />);
  expect(screen.getByRole("button", { name: "Changes" })).toHaveAttribute("aria-pressed", "true");
  expect(screen.getByRole("button", { name: "Explain" })).toHaveAttribute("aria-pressed", "false");
});

test("the list of files shows only for more than one file", () => {
  const { rerender } = render(
    <SandboxDiffViewer
      diffParsed={parseUnifiedDiff(oneFileDiff).files}
      onError={() => {}}
    />,
  );
  expect(screen.queryByRole("button", { name: /a\.ts/ })).toBeNull();

  rerender(
    <SandboxDiffViewer
      diffParsed={parseUnifiedDiff(twoFileDiff).files}
      onError={() => {}}
    />,
  );
  expect(screen.getByRole("button", { name: /a\.ts/ })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: /b\.ts/ })).toBeInTheDocument();
});

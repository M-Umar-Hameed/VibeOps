import { describe, expect, test } from "vitest";
import { render, screen } from "@testing-library/react";
import { Steps, stepSummary, stepWords } from "./Steps.js";
import type { Step } from "../../api/chat.js";

const mk = (name: string, input: object = {}, state: Step["state"] = "ok", summary = ""): Step => ({
  id: 1,
  name,
  input,
  state,
  summary,
});

describe("stepWords", () => {
  test.each([
    ["read_file", { path: "src/a.ts" }, "Read src/a.ts", "Reading src/a.ts"],
    ["Read", { file_path: "src/a.ts" }, "Read src/a.ts", "Reading src/a.ts"],
    ["list_files", {}, "Listed files", "Listing files"],
    ["search", { pattern: "foo" }, "Searched files for foo", "Searching files for foo"],
    ["Grep", { pattern: "foo" }, "Searched files for foo", "Searching files for foo"],
    ["edit_file", { path: "src/a.ts" }, "Changed src/a.ts", "Changing src/a.ts"],
    ["Edit", { file_path: "src/a.ts" }, "Changed src/a.ts", "Changing src/a.ts"],
    ["write_file", { path: "src/a.ts" }, "Wrote src/a.ts", "Writing src/a.ts"],
    ["Write", { file_path: "src/a.ts" }, "Wrote src/a.ts", "Writing src/a.ts"],
    ["run", { command: "npm test" }, "Ran npm test", "Running npm test"],
    ["Bash", { command: "npm test" }, "Ran npm test", "Running npm test"],
    ["PowerShell", { command: "npm test" }, "Ran npm test", "Running npm test"],
    ["todo", {}, "Updated the step list", "Updating the step list"],
    ["TodoWrite", {}, "Updated the step list", "Updating the step list"],
    ["Task", { prompt: "check tests" }, "Helper: check tests", "Helper: check tests"],
    ["helper", { task: "check tests" }, "Helper: check tests", "Helper: check tests"],
    ["web_search", { query: "vitest" }, "Searched the web for vitest", "Searching the web for vitest"],
    ["web_read", { url: "https://example.com/docs/page" }, "Read example.com", "Reading example.com"],
    ["skill_read", { name: "deploy" }, "Read the skill deploy", "Reading the skill deploy"],
    ["thinking", {}, "Thought", "Thinking"],
    ["summary", {}, "Summarised older messages", "Summarising older messages"],
    ["run_command", { CommandLine: "git status" }, "Ran git status", "Running git status"],
    ["command_execution", { command: "git status" }, "Ran git status", "Running git status"],
    ["write_file", { Path: "src/b.ts" }, "Wrote src/b.ts", "Writing src/b.ts"],
    ["write_to_file", { TargetFile: "src/b.ts" }, "Wrote src/b.ts", "Writing src/b.ts"],
    ["replace_file_content", { TargetFile: "src/b.ts" }, "Changed src/b.ts", "Changing src/b.ts"],
    ["multi_replace_file_content", { TargetFile: "src/b.ts" }, "Changed src/b.ts", "Changing src/b.ts"],
    ["view_file", { AbsolutePath: "src/b.ts" }, "Read src/b.ts", "Reading src/b.ts"],
    ["list_dir", {}, "Listed files", "Listing files"],
    ["grep_search", { Query: "bar" }, "Searched files for bar", "Searching files for bar"],
    ["find_by_name", { Pattern: "*.ts" }, "Listed files *.ts", "Listing files *.ts"],
    ["file_change", { changes: [{ path: "src/a.ts", kind: "update" }, { path: "src/b.ts", kind: "add" }] }, "Changed src/a.ts, src/b.ts", "Changing src/a.ts, src/b.ts"],
  ])("%s done and running words", (name, input, done, running) => {
    expect(stepWords(mk(name, input, "ok"))).toBe(done);
    expect(stepWords(mk(name, input, "running"))).toBe(running);
  });

  test("makes copy paths relative and leaves own-loop relative paths alone", () => {
    expect(stepWords(mk("Read", { file_path: "/tmp/sbx/chat/sess-1/src/a.ts" }), "sess-1")).toBe("Read src/a.ts");
    expect(stepWords(mk("Edit", { file_path: "C:\\sbx\\chat\\sess-1\\src\\a.ts" }), "sess-1")).toBe("Changed src/a.ts");
    expect(stepWords(mk("read_file", { path: "src/a.ts" }), "sess-1")).toBe("Read src/a.ts");
  });

  test("puts commands on one line cut at 80 chars and helper task at 60 chars", () => {
    const longCmd = `echo\n  ${"a".repeat(100)}`;
    expect(stepWords(mk("run", { command: longCmd }, "running"))).toBe(`Running ${`echo ${"a".repeat(100)}`.slice(0, 80)}`);
    const longTask = "t".repeat(80);
    expect(stepWords(mk("helper", { task: longTask }))).toBe(`Helper: ${"t".repeat(60)}`);
    expect(stepWords(mk("Task", { description: "desc task" }))).toBe("Helper: desc task");
  });
});

describe("stepSummary", () => {
  test("keeps only what stepWords does not say", () => {
    expect(stepSummary(mk("edit_file", { path: "src/a.ts" }, "ok", "src/a.ts +3 -1"))).toBe("+3 -1");
    expect(stepSummary(mk("Write", { file_path: "src/a.ts" }, "ok", "src/a.ts +10 -0"))).toBe("+10 -0");
    expect(stepSummary(mk("edit_file", { path: "src/a.ts" }, "failed", "file not found"))).toBe("file not found");
    expect(stepSummary(mk("run", { command: "npm test" }, "failed", "npm test exit 1"))).toBe("exit 1");
    expect(stepSummary(mk("Bash", { command: "npm test" }, "ok", "npm test exit 0"))).toBe("exit 0");
    expect(stepSummary(mk("run_command", { CommandLine: "git status" }, "ok", "git status exit 0"))).toBe("exit 0");
    expect(stepSummary(mk("command_execution", { command: "git status" }, "ok", "git status exit 0"))).toBe("exit 0");
    expect(stepSummary(mk("write_to_file", { TargetFile: "src/a.ts" }, "ok", "src/a.ts +4 -0"))).toBe("+4 -0");
    expect(stepSummary(mk("replace_file_content", { TargetFile: "src/a.ts" }, "ok", "src/a.ts +2 -1"))).toBe("+2 -1");
    expect(stepSummary(mk("multi_replace_file_content", { TargetFile: "src/a.ts" }, "ok", "src/a.ts +5 -2"))).toBe("+5 -2");
    expect(stepSummary(mk("thinking", {}, "ok", "some text"))).toBe("");
    expect(stepSummary(mk("summary", {}, "ok", "some text"))).toBe("");
    expect(stepSummary(mk("Grep", { pattern: "foo" }, "ok", "3 hits"))).toBe("3 hits");
  });
});

test("live Steps shows comma directly after words with no space before it", () => {
  render(
    <Steps
      live
      steps={[
        { id: 1, name: "Read", input: { file_path: "src/a.ts" }, state: "ok", summary: "" },
        { id: 2, name: "Read", input: { file_path: "src/b.ts" }, state: "ok", summary: "" },
        { id: 3, name: "Read", input: { file_path: "src/c.ts" }, state: "ok", summary: "" },
        { id: 4, name: "run", input: { command: "npm test" }, state: "running", summary: "" },
      ]}
    />,
  );
  expect(screen.getByRole("button", { name: "Running npm test, 4 steps" })).toBeInTheDocument();
});

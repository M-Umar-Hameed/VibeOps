import { describe, it, expect } from "vitest";
import { parsePlanSteps, formatStepPlanSlice } from "../src/forge/plan-steps.js";
import { plannedFiles } from "../src/forge/gate.js";

describe("parsePlanSteps", () => {
  it("parses explicit Step N headings and attributes files from trailing Files footer", () => {
    const plan = [
      "### Step 1: Add parser module",
      "Create `src/a.ts` with `parse()` and add tests in `tests/a.test.ts`.",
      "",
      "### Step 2: Wire caller",
      "Update `src/b.ts` to invoke `parse()`.",
      "",
      "Acceptance Criteria:",
      "- Everything passes",
      "",
      "Skills: tdd",
      "Files: src/a.ts, tests/a.test.ts, src/b.ts",
    ].join("\n");

    const steps = parsePlanSteps(plan);
    expect(steps).toHaveLength(2);

    expect(steps[0]).toEqual({
      index: 1,
      title: "Add parser module",
      body: "Create `src/a.ts` with `parse()` and add tests in `tests/a.test.ts`.",
      files: ["src/a.ts", "tests/a.test.ts"],
    });

    expect(steps[1]).toEqual({
      index: 2,
      title: "Wire caller",
      body: "Update `src/b.ts` to invoke `parse()`.",
      files: ["src/b.ts"],
    });
  });

  it("handles plain Step N: headers with bold markdown and strips trailing Skills/Files lines", () => {
    const plan = [
      "**Step 1: First change**",
      "Modify `src/one.ts`.",
      "",
      "Step 2: Second change",
      "Modify `src/two.ts`.",
      "Skills: coding",
      "Files: src/one.ts, src/two.ts",
    ].join("\n");

    const steps = parsePlanSteps(plan);
    expect(steps).toHaveLength(2);
    expect(steps[0].title).toBe("First change");
    expect(steps[0].files).toEqual(["src/one.ts"]);
    expect(steps[1].title).toBe("Second change");
    expect(steps[1].body).toBe("Modify `src/two.ts`.");
    expect(steps[1].files).toEqual(["src/two.ts"]);
  });

  it("falls back to top-level numbered steps while ignoring code fences, indented sub-bullets, and non-step sections", () => {
    const plan = [
      "## Overview",
      "1. Context item one",
      "2. Context item two",
      "",
      "## Implementation",
      "1. Create `src/parser.ts` with step parsing.",
      "  1. Handle edge cases",
      "  2. Trim blank lines",
      "```ts",
      "1. fake step inside backtick fence",
      "2. another fake step",
      "```",
      "2. Update `src/runner.ts` to execute steps.",
      "~~~md",
      "3. fake step inside tilde fence",
      "~~~",
      "",
      "## Acceptance Criteria",
      "1. Unit tests pass",
      "2. Typecheck passes",
      "",
      "## Verification",
      "1. Run test lane",
      "",
      "## Testing",
      "1. Vitest",
      "",
      "## Notes",
      "1. Keep it minimal",
      "",
      "## Risks",
      "1. Regex mismatch",
      "",
      "Files: src/parser.ts, src/runner.ts",
    ].join("\n");

    const steps = parsePlanSteps(plan);
    expect(steps).toHaveLength(2);
    expect(steps[0].index).toBe(1);
    expect(steps[0].title).toBe("Create `src/parser.ts` with step parsing.");
    expect(steps[0].body).toContain("Handle edge cases");
    expect(steps[0].body).toContain("fake step inside backtick fence");
    expect(steps[0].files).toEqual(["src/parser.ts"]);

    expect(steps[1].index).toBe(2);
    expect(steps[1].title).toBe("Update `src/runner.ts` to execute steps.");
    expect(steps[1].body).not.toContain("Acceptance Criteria");
    expect(steps[1].body).not.toContain("Unit tests pass");
    expect(steps[1].files).toEqual(["src/runner.ts"]);
  });

  it("returns empty array for empty input, prose without steps, or single-step plans", () => {
    expect(parsePlanSteps("")).toEqual([]);
    expect(parsePlanSteps("   \n\n  ")).toEqual([]);
    expect(parsePlanSteps("Just edit `src/a.ts` and run tests.")).toEqual([]);
    expect(
      parsePlanSteps("### Step 1: Only one step\nEdit `src/a.ts`.\nFiles: src/a.ts"),
    ).toEqual([]);
    expect(parsePlanSteps("1. Only one numbered item\n   Details")).toEqual([]);
  });

  it("rejects non-consecutive numbered lists starting after 1 or with gaps", () => {
    expect(parsePlanSteps("2. Start at two\n3. Then three")).toEqual([]);
    expect(parsePlanSteps("1. First\n3. Skipped two")).toEqual([]);
  });

  it("yields empty files array for a step with no named files", () => {
    const plan = [
      "### Step 1: Edit module",
      "Update `src/a.ts`.",
      "",
      "### Step 2: Run tests",
      "Execute the unit test suite and confirm green.",
      "",
      "Files: src/a.ts",
    ].join("\n");

    const steps = parsePlanSteps(plan);
    expect(steps).toHaveLength(2);
    expect(steps[0].files).toEqual(["src/a.ts"]);
    expect(steps[1].files).toEqual([]);
  });

  it("strips bold/inline non-step sections and arbitrary headings outside fences on Step N and numbered plans", () => {
    const stepPlan = [
      "### Step 1: Implement feature",
      "Edit `src/feature.ts`.",
      "```md",
      "## Summary",
      "keep fenced heading",
      "```",
      "",
      "### Step 2: Add tests",
      "Edit `tests/feature.test.ts`.",
      "",
      "**Acceptance Criteria:**",
      "- All green",
      "",
      "**Acceptance Criteria**:",
      "- Colon outside bold",
      "",
      "Verification: Run tests for src/other.ts.",
      "## Summary",
      "Done.",
      "##### Notes",
      "Extra notes.",
      "",
      "Files: src/feature.ts, tests/feature.test.ts, src/other.ts",
    ].join("\n");

    const explicitSteps = parsePlanSteps(stepPlan);
    expect(explicitSteps).toHaveLength(2);
    expect(explicitSteps[0].body).toContain("## Summary");
    expect(explicitSteps[0].body).toContain("keep fenced heading");
    expect(explicitSteps[1].body).toBe("Edit `tests/feature.test.ts`.");
    expect(explicitSteps[1].files).toEqual(["tests/feature.test.ts"]);

    const numberedPlan = [
      "1. First update `src/feature.ts`.",
      "2. Next update `tests/feature.test.ts`.",
      "**Acceptance Criteria:**",
      "- Should be stripped",
      "Verification: Run tests for src/other.ts.",
      "## Verification Steps",
      "- Run vitest",
      "## Summary",
      "Summary prose",
      "",
      "Files: src/feature.ts, tests/feature.test.ts, src/other.ts",
    ].join("\n");

    const numberedSteps = parsePlanSteps(numberedPlan);
    expect(numberedSteps).toHaveLength(2);
    expect(numberedSteps[1].body).toBe("Next update `tests/feature.test.ts`.");
    expect(numberedSteps[1].files).toEqual(["tests/feature.test.ts"]);
  });

  it("does not cross-attribute files sharing a basename across steps", () => {
    const plan = [
      "### Step 1: Update server entry",
      "Modify `src/server/index.ts` to register the route.",
      "",
      "### Step 2: Update client entry",
      "Modify `src/client/index.ts` to call the route.",
      "",
      "Files: src/server/index.ts, src/client/index.ts",
    ].join("\n");

    const steps = parsePlanSteps(plan);
    expect(steps).toHaveLength(2);
    expect(steps[0].files).toEqual(["src/server/index.ts"]);
    expect(steps[1].files).toEqual(["src/client/index.ts"]);
  });

  it("supports bold/titleless Step headings and ignores plain prose Step lines", () => {
    const boldHeadingPlan = [
      "### **Step 1: Add schema**",
      "Edit `src/schema.ts`.",
      "",
      "### Step 2",
      "Edit `src/client.ts`.",
      "",
      "Files: src/schema.ts, src/client.ts",
    ].join("\n");

    const boldSteps = parsePlanSteps(boldHeadingPlan);
    expect(boldSteps).toHaveLength(2);
    expect(boldSteps[0]).toMatchObject({ index: 1, title: "Add schema", files: ["src/schema.ts"] });
    expect(boldSteps[1]).toMatchObject({ index: 2, title: "", body: "Edit `src/client.ts`.", files: ["src/client.ts"] });

    const boldInlinePlan = [
      "**Step 1** First task",
      "Edit `src/a.ts`.",
      "",
      "**Step 2** Second task",
      "Edit `src/b.ts`.",
      "",
      "Files: src/a.ts, src/b.ts",
    ].join("\n");

    const inlineSteps = parsePlanSteps(boldInlinePlan);
    expect(inlineSteps).toHaveLength(2);
    expect(inlineSteps[0].title).toBe("First task");
    expect(inlineSteps[1].title).toBe("Second task");

    const proseWithNumberedPlan = [
      "1. Implement `src/one.ts`.",
      "Step 1 runs quickly once wired.",
      "2. Implement `src/two.ts`.",
      "Step 2 finishes without extra setup.",
      "",
      "Files: src/one.ts, src/two.ts",
    ].join("\n");

    const numbered = parsePlanSteps(proseWithNumberedPlan);
    expect(numbered).toHaveLength(2);
    expect(numbered[0].title).toBe("Implement `src/one.ts`.");
    expect(numbered[0].body).toContain("Step 1 runs quickly once wired.");
    expect(numbered[1].title).toBe("Implement `src/two.ts`.");
    expect(numbered[1].body).toContain("Step 2 finishes without extra setup.");
  });

  it("ignores tab-indented sub-bullets, re-indexes sequentially, and honors explicit Files: none", () => {
    const tabbedPlan = [
      "1. Edit `src/a.ts`.",
      "\t1. Sub-task one",
      "\t2. Sub-task two",
      "2. Edit `src/b.ts`.",
      "",
      "Files: src/a.ts, src/b.ts",
    ].join("\n");

    const tabbedSteps = parsePlanSteps(tabbedPlan);
    expect(tabbedSteps).toHaveLength(2);
    expect(tabbedSteps[0].body).toContain("\t1. Sub-task one");
    expect(tabbedSteps[0].body).toContain("\t2. Sub-task two");
    expect(tabbedSteps[1].title).toBe("Edit `src/b.ts`.");

    const gappedWithEmpty = [
      "### Step 1",
      "",
      "### Step 2: First non-empty",
      "Run checks against `src/a.ts`.",
      "",
      "### Step 5: Second non-empty",
      "Verify `src/b.ts` output.",
      "",
      "Files: none",
    ].join("\n");

    const reindexed = parsePlanSteps(gappedWithEmpty);
    expect(reindexed).toHaveLength(2);
    expect(reindexed[0].index).toBe(1);
    expect(reindexed[0].title).toBe("First non-empty");
    expect(reindexed[0].files).toEqual([]);
    expect(reindexed[1].index).toBe(2);
    expect(reindexed[1].title).toBe("Second non-empty");
    expect(reindexed[1].files).toEqual([]);
  });
});

describe("formatStepPlanSlice", () => {
  it("formats a focused step slice with prior progress and trailing Files line", () => {
    const slice = formatStepPlanSlice(
      {
        index: 2,
        title: "Wire runner",
        body: "Update `src/runner.ts` to call `parsePlanSteps`.",
        files: ["src/runner.ts", "tests/runner.test.ts"],
      },
      3,
      ["Step 1: Add parser"],
      ["src/plan-steps.ts"],
    );

    expect(slice).toContain("CURRENT TASK: Step 2 of 3 ONLY (Wire runner)");
    expect(slice).toMatch(/NOT.*later steps/i);
    expect(slice).toMatch(/revert/i);
    expect(slice).toContain("Step 1: Add parser");
    expect(slice).toContain("src/plan-steps.ts");
    expect(slice).toContain("Update `src/runner.ts` to call `parsePlanSteps`.");
    expect(slice.trimEnd().endsWith("Files: src/runner.ts, tests/runner.test.ts")).toBe(true);
    expect(plannedFiles(slice)).toEqual(["src/runner.ts", "tests/runner.test.ts"]);
  });

  it("emits Files: none when step has no files", () => {
    const slice = formatStepPlanSlice(
      {
        index: 3,
        title: "Run tests",
        body: "Run the full test suite.",
        files: [],
      },
      3,
      ["Step 1: Add parser", "Step 2: Wire runner"],
      ["src/plan-steps.ts", "src/runner.ts"],
    );

    expect(slice).toContain("CURRENT TASK: Step 3 of 3 ONLY (Run tests)");
    expect(slice.trimEnd().endsWith("Files: none")).toBe(true);
    expect(plannedFiles(slice)).toEqual([]);
  });
});

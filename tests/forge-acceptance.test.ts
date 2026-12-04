import { describe, expect, it } from "vitest";
import {
  acceptanceCommand,
  checkAcceptance,
  parseAcceptanceTest,
  passedFromReport,
} from "../src/forge/acceptance.js";

describe("parseAcceptanceTest", () => {
  it("parses a valid path::name line", () => {
    expect(parseAcceptanceTest("1. do it\nACCEPTANCE-TEST: tests/a.test.ts::does the thing")).toEqual({
      kind: "test",
      path: "tests/a.test.ts",
      name: "does the thing",
    });
  });

  it("handles bold, backticks, leading ./, and last-line-wins", () => {
    const plan = [
      "ACCEPTANCE-TEST: tests/old.test.ts::old test",
      "**ACCEPTANCE-TEST:** `./tests/new.test.ts::new test`*",
    ].join("\n");
    expect(parseAcceptanceTest(plan)).toEqual({
      kind: "test",
      path: "tests/new.test.ts",
      name: "new test",
    });
  });

  it("parses none (<reason>)", () => {
    expect(parseAcceptanceTest("ACCEPTANCE-TEST: none (doc only)")).toEqual({
      kind: "none",
      reason: "doc only",
    });
  });

  it("returns missing when no ACCEPTANCE-TEST line is present", () => {
    expect(parseAcceptanceTest("1. do it\nFiles: src/a.ts")).toEqual({ kind: "missing" });
  });

  it("returns invalid for bare none, traversal/absolute paths, or disallowed name chars", () => {
    expect(parseAcceptanceTest("ACCEPTANCE-TEST: none").kind).toBe("invalid");
    expect(parseAcceptanceTest("ACCEPTANCE-TEST: none ()").kind).toBe("invalid");
    expect(parseAcceptanceTest("ACCEPTANCE-TEST: ../x.test.ts::t").kind).toBe("invalid");
    expect(parseAcceptanceTest("ACCEPTANCE-TEST: /abs/x.test.ts::t").kind).toBe("invalid");
    expect(parseAcceptanceTest('ACCEPTANCE-TEST: tests/a.test.ts::has "quote"').kind).toBe("invalid");
    expect(parseAcceptanceTest("ACCEPTANCE-TEST: tests/a.test.ts::has;semi").kind).toBe("invalid");
  });

  it("acceptanceCommand quotes path and name", () => {
    const cmd = acceptanceCommand({ path: "tests/a.test.ts", name: "does the thing" });
    expect(cmd).toContain('"tests/a.test.ts"');
    expect(cmd).toContain('"does the thing"');
    expect(cmd).toContain("--reporter=json");
  });
});

describe("checkAcceptance", () => {
  const spec = { path: "tests/a.test.ts", name: "does the thing" };

  it("rejects when base passes (code 0)", async () => {
    const calls: string[] = [];
    const res = await checkAcceptance(spec, async (where) => {
      calls.push(where);
      return { command: "vitest", code: 0, tail: "", timedOut: false };
    });
    expect(calls).toEqual(["base", "branch"]);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toContain("passes on the base commit");
  });

  it("rejects when base fails and branch fails", async () => {
    const calls: string[] = [];
    const res = await checkAcceptance(spec, async (where) => {
      calls.push(where);
      return { command: "vitest", code: 1, tail: "fail", timedOut: false };
    });
    expect(calls).toEqual(["base", "branch"]);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toContain("fails on the work branch");
  });

  it("passes when base fails (1) and branch passes (0)", async () => {
    const calls: string[] = [];
    const res = await checkAcceptance(spec, async (where) => {
      calls.push(where);
      return {
        command: "vitest",
        code: where === "base" ? 1 : 0,
        tail: "",
        timedOut: false,
      };
    });
    expect(calls).toEqual(["base", "branch"]);
    expect(res.ok).toBe(true);
    expect(res.text).toContain("base: exit 1");
    expect(res.text).toContain("branch: exit 0");
  });
});

describe("passedFromReport", () => {
  it("requires numPassedTests >= 1 and numFailedTests === 0", () => {
    expect(passedFromReport(JSON.stringify({ numPassedTests: 1, numFailedTests: 0 }))).toBe(true);
    expect(passedFromReport(JSON.stringify({ numPassedTests: 0, numFailedTests: 0 }))).toBe(false);
    expect(passedFromReport(JSON.stringify({ numPassedTests: 1, numFailedTests: 1 }))).toBe(false);
    expect(passedFromReport("not json")).toBe(false);
  });
});

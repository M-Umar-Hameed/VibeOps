import { describe, expect, it, vi } from "vitest";
import {
  acceptanceCommand,
  checkAcceptance,
  failedFromReport,
  parseAcceptanceTest,
  passedFromReport,
  withBaseSource,
} from "../src/forge/acceptance.js";
import * as sandbox from "../src/forge/sandbox.js";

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

  it("acceptanceCommand uses test-lane.mjs and quotes path and name", () => {
    const cmd = acceptanceCommand({ path: "tests/a.test.ts", name: "does the thing" });
    expect(cmd).toContain("node scripts/test-lane.mjs");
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

  it("rejects when base fails without a genuine test failure", async () => {
    const res = await checkAcceptance(spec, async (where) => ({
      command: "vitest",
      code: where === "base" ? 1 : 0,
      tail: where === "base" ? "[forge: acceptance test did not record a test failure]" : "",
      timedOut: false,
    }));
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toContain("not a genuine test failure");
  });
});

describe("failedFromReport", () => {
  it("requires numFailedTests >= 1", () => {
    expect(failedFromReport(JSON.stringify({ numFailedTests: 1 }))).toBe(true);
    expect(failedFromReport(JSON.stringify({ numFailedTests: 0 }))).toBe(false);
    expect(failedFromReport("not json")).toBe(false);
  });
});

describe("withBaseSource", () => {
  it("restores HEAD even when fn throws or sandboxDeletePaths throws", async () => {
    vi.spyOn(sandbox, "sandboxDiffNameStatus").mockResolvedValue([
      { status: "M", path: "src/a.ts" },
      { status: "A", path: "src/b.ts" },
    ]);
    vi.spyOn(sandbox, "sandboxBaseCommit").mockResolvedValue("base-sha");
    const checkoutSpy = vi.spyOn(sandbox, "sandboxCheckout").mockResolvedValue(undefined);
    vi.spyOn(sandbox, "sandboxDeletePaths").mockRejectedValueOnce(new Error("delete failed"));

    await expect(withBaseSource("/tmp/w", "t-1", async () => "ok")).rejects.toThrow("delete failed");
    expect(checkoutSpy).toHaveBeenCalledWith("t-1", "HEAD", ["src/a.ts", "src/b.ts"]);
    vi.restoreAllMocks();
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

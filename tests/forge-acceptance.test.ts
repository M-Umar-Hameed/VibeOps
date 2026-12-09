import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  acceptanceCommand,
  checkAcceptance,
  parseAcceptanceTest,
  passedFromReport,
  runAcceptanceTest,
  withBaseSource,
} from "../src/forge/acceptance.js";
import * as checks from "../src/forge/checks.js";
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

  it("acceptanceCommand uses npx vitest run and quotes path and name", () => {
    const cmd = acceptanceCommand({ path: "tests/a.test.ts", name: "does the thing" });
    expect(cmd).toContain("npx vitest run");
    expect(cmd).toContain('"tests/a.test.ts"');
    expect(cmd).toContain('"does the thing"');
    expect(cmd).toContain("--reporter=json");
  });

  it("acceptanceCommand escapes regex metacharacters in the test name", () => {
    const cmd = acceptanceCommand({ path: "tests/a.test.ts", name: "handles foo (bar)" });
    expect(cmd).toContain("handles foo \\(bar\\)");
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

  it("throws on infrastructure exit codes other than 0 or 1", async () => {
    await expect(
      checkAcceptance(spec, async () => ({
        command: "vitest",
        code: 2,
        tail: "boom",
        timedOut: false,
      })),
    ).rejects.toThrow("exited with code 2");
  });
});

describe("runAcceptanceTest", () => {
  const spec = { path: "tests/a.test.ts", name: "does the thing" };

  it("throws on infrastructure exit code or missing JSON report", async () => {
    const dir = mkdtempSync(join(tmpdir(), "forge-acc-"));
    try {
      vi.spyOn(checks, "runChecks").mockResolvedValueOnce([
        { command: "vitest", code: 2, tail: "err", timedOut: false },
      ]);
      await expect(runAcceptanceTest(dir, spec)).rejects.toThrow("exited with code 2");

      vi.spyOn(checks, "runChecks").mockResolvedValueOnce([
        { command: "vitest", code: 1, tail: "err", timedOut: false },
      ]);
      await expect(runAcceptanceTest(dir, spec)).rejects.toThrow("report file missing");
    } finally {
      vi.restoreAllMocks();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("withBaseSource", () => {
  it("restores HEAD when sandboxDeletePaths throws", async () => {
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

  it("restores HEAD when fn throws", async () => {
    vi.spyOn(sandbox, "sandboxDiffNameStatus").mockResolvedValue([
      { status: "M", path: "src/a.ts" },
    ]);
    vi.spyOn(sandbox, "sandboxBaseCommit").mockResolvedValue("base-sha");
    const checkoutSpy = vi.spyOn(sandbox, "sandboxCheckout").mockResolvedValue(undefined);

    await expect(
      withBaseSource("/tmp/w", "t-1", async () => {
        throw new Error("fn failed");
      }),
    ).rejects.toThrow("fn failed");
    expect(checkoutSpy).toHaveBeenNthCalledWith(1, "t-1", "base-sha", ["src/a.ts"]);
    expect(checkoutSpy).toHaveBeenNthCalledWith(2, "t-1", "HEAD", ["src/a.ts"]);
    vi.restoreAllMocks();
  });

  it("checks out base then restores HEAD when only M files exist", async () => {
    const order: string[] = [];
    vi.spyOn(sandbox, "sandboxDiffNameStatus").mockResolvedValue([
      { status: "M", path: "src/a.ts" },
    ]);
    vi.spyOn(sandbox, "sandboxBaseCommit").mockResolvedValue("base-sha");
    vi.spyOn(sandbox, "sandboxCheckout").mockImplementation(async (_id, ref) => {
      order.push(`checkout:${ref}`);
    });
    const deleteSpy = vi.spyOn(sandbox, "sandboxDeletePaths").mockResolvedValue(undefined);

    await withBaseSource("/tmp/w", "t-1", async () => {
      order.push("fn");
      return "ok";
    });
    expect(deleteSpy).not.toHaveBeenCalled();
    expect(order).toEqual(["checkout:base-sha", "fn", "checkout:HEAD"]);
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

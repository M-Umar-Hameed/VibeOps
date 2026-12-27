import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AcceptanceReportMissing,
  acceptanceCommand,
  acceptanceCommandNode,
  acceptanceTarget,
  checkAcceptance,
  writtenByWorker,
  extraTestPaths,
  failingTests,
  failureDetailFromReport,
  failureDetailFromTap,
  healBaseSource,
  parseAcceptanceTest,
  passedFromReport,
  passedFromTap,
  resolveAcceptanceRunner,
  runAcceptanceTest,
  titleInFile,
  withBaseSource,
  withTicketAcceptance,
} from "../src/forge/acceptance.js";
import * as checks from "../src/forge/checks.js";
import * as sandbox from "../src/forge/sandbox.js";

describe("titleInFile", () => {
  it("leaves out the planner's remark only when the bare title stands in the file", () => {
    const root = mkdtempSync(join(tmpdir(), "acc-title-"));
    writeFileSync(join(root, "a.test.ts"), 'it("cache is not a leak", () => {});\nit("sum (rounded)", () => {});\n');
    const of = (name: string) => titleInFile(root, { path: "a.test.ts", name });
    expect(of("cache is not a leak")).toBe("cache is not a leak");
    expect(of("cache is not a leak (add this exact title to test (a))")).toBe("cache is not a leak");
    expect(of("cache is not a leak (new) (block two)")).toBe("cache is not a leak");
    expect(of("sum (rounded)")).toBe("sum (rounded)");
    expect(of("something else (new)")).toBe("something else (new)");
    expect(titleInFile(root, { path: "none.test.ts", name: "x (y)" })).toBe("x (y)");
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });
});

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

  it("a test file alone means every test in it, other words without :: are invalid", () => {
    expect(parseAcceptanceTest("ACCEPTANCE-TEST: tests/a.test.ts")).toEqual({ kind: "test", path: "tests/a.test.ts", name: "" });
    expect(parseAcceptanceTest("ACCEPTANCE-TEST: `app/src/b.spec.tsx`")).toEqual({ kind: "test", path: "app/src/b.spec.tsx", name: "" });
    for (const line of ["src/a.ts", "all tests", "../a.test.ts", "tests/a.test.ts::"]) expect(parseAcceptanceTest(`ACCEPTANCE-TEST: ${line}`).kind, line).toBe("invalid");
    expect(acceptanceCommand({ path: "tests/a.test.ts", name: "" })).not.toContain("-t ");
    expect(acceptanceCommandNode({ path: "a.test.mjs", name: "" })).not.toContain("name-pattern");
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
    if (!res.ok) {
      expect(res.reason).toContain("passes on the base commit");
      expect(res.base).toBe("green");
    }
  });

  it("rejects when base fails and branch fails", async () => {
    const calls: string[] = [];
    const res = await checkAcceptance(spec, async (where) => {
      calls.push(where);
      return { command: "vitest", code: 1, tail: "fail", timedOut: false };
    });
    expect(calls).toEqual(["base", "branch"]);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.reason).toContain("fails on the work branch");
      expect(res.base).toBe("red");
    }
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

  it("treats a base run with no report as red", async () => {
    const res = await checkAcceptance(spec, async (where) => {
      if (where === "base") throw new AcceptanceReportMissing();
      return { command: "vitest", code: 0, tail: "", timedOut: false };
    });
    expect(res.ok).toBe(true);
    expect(res.text).toContain("base: exit 1");
    expect(res.text).toContain("branch: exit 0");
  });

  it("base with no report and branch failing is rejected as acceptance_test", async () => {
    const res = await checkAcceptance(spec, async (where) => {
      if (where === "base") throw new AcceptanceReportMissing();
      return { command: "vitest", code: 1, tail: "fail", timedOut: false };
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.reason).toContain("fails on the work branch");
      expect(res.cause).toBeUndefined();
    }
  });

  it("rethrows a non-report error from the base run", async () => {
    await expect(
      checkAcceptance(spec, async (where) => {
        if (where === "base") throw new Error("spawn failed");
        return { command: "vitest", code: 0, tail: "", timedOut: false };
      }),
    ).rejects.toThrow("spawn failed");
  });

  it("branch with no report still throws (skipped by the pipeline)", async () => {
    await expect(
      checkAcceptance(spec, async (where) => {
        if (where === "branch") throw new AcceptanceReportMissing();
        return { command: "vitest", code: 1, tail: "", timedOut: false };
      }),
    ).rejects.toBeInstanceOf(AcceptanceReportMissing);
  });

  it("branch timeout is rejected with cause acceptance_timeout", async () => {
    const res = await checkAcceptance(spec, async (where) => ({
      command: "vitest",
      code: where === "base" ? 1 : 124,
      tail: "[forge: check timed out after 300s]",
      timedOut: where === "branch",
    }));
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.cause).toBe("acceptance_timeout");
      expect(res.reason).toBe("acceptance test timed out on the work branch");
      expect(res.text).toContain("branch: timed out");
    }
  });

  it("a test that does not end on the old code counts as red, and the branch is still tested", async () => {
    for (const code of [0, 1]) {
      const calls: string[] = [];
      const res = await checkAcceptance(spec, async (where) => {
        calls.push(where);
        return where === "base" ? { command: "vitest", code: 124, tail: "", timedOut: true } : { command: "vitest", code, tail: "", timedOut: false };
      });
      expect(calls).toEqual(["base", "branch"]);
      expect(res.ok).toBe(code === 0);
      expect(res.text).toContain("base: timed out (red expected)");
    }
  });

  it("a whole file passes only when tests ran in it and none failed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "forge-acc-file-"));
    const run = async (source: string) => {
      writeFileSync(join(dir, "a.test.mjs"), `import test from "node:test";\nimport assert from "node:assert/strict";\n${source}`);
      return runAcceptanceTest(dir, { path: "a.test.mjs", name: "" }, undefined, "node");
    };
    try {
      expect((await run('test("one", () => {});\ntest("two", () => {});\n')).code).toBe(0);
      const red = await run('test("one", () => {});\ntest("two", () => assert.equal(1, 2));\n');
      expect(red).toMatchObject({ code: 1, testFailed: true });
      const empty = await run("assert.ok(test);\n");
      expect(empty.code).toBe(1);
      expect(empty.tail).toContain("no test ran in a.test.mjs");
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }, 60_000);

  it("a run ends at the limit it is given", async () => {
    const dir = mkdtempSync(join(tmpdir(), "forge-acc-hang-"));
    try {
      writeFileSync(join(dir, "a.test.mjs"), 'import test from "node:test";\ntest("waits", () => new Promise((r) => setTimeout(r, 60_000)));\n');
      const r = await runAcceptanceTest(dir, { path: "a.test.mjs", name: "waits" }, undefined, "node", 4_000); // long enough that the test's own program runs and is ended with it
      expect(r.timedOut).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }, 30_000);

  const crash = "RuntimeError: Aborted(). Build with -sASSERTIONS for more info.";
  const run = (code: number, tail = "") => ({ command: "vitest", code, tail, timedOut: false });

  async function play(base: ReturnType<typeof run>[], branch: ReturnType<typeof run>[]) {
    const calls: string[] = [];
    const res = await checkAcceptance(spec, async (where) => {
      calls.push(where);
      const queue = where === "base" ? base : branch;
      return queue.length > 1 ? queue.shift()! : queue[0];
    });
    return { res, calls };
  }

  it("a database crash on the branch run is an environment failure", async () => {
    const { res, calls } = await play([run(1, "fail")], [run(1, crash)]);
    expect(calls).toEqual(["base", "branch", "branch"]);
    expect(res).toMatchObject({
      ok: false,
      cause: "environment",
      reason: "environment failure: the acceptance test could not run on the work branch",
    });
    expect(res.text).toBe(`ACCEPTANCE-TEST: tests/a.test.ts::does the thing\n${crash}`);
  });

  it("a database crash on the base run does not count as red", async () => {
    const { res, calls } = await play([run(1, crash)], [run(0)]);
    expect(calls).toEqual(["base", "base"]);
    expect(res).toMatchObject({
      ok: false,
      cause: "environment",
      reason: "environment failure: the acceptance test could not run on the base source",
    });
  });

  it("a database crash that is gone on the second try does not block", async () => {
    const { res, calls } = await play([run(1, crash), run(1, "fail")], [run(0)]);
    expect(calls).toEqual(["base", "base", "branch"]);
    expect(res.ok).toBe(true);
  });

  it("a missing module on base still counts as red", async () => {
    const tail = 'Error: Failed to resolve import "../src/new.js" from "tests/a.test.ts". Does the file exist?';
    const { res, calls } = await play([run(1, tail)], [run(0)]);
    expect(calls).toEqual(["base", "branch"]);
    expect(res.ok).toBe(true);
  });

  it("a missing report with a database crash in the output is an environment failure", async () => {
    const calls: string[] = [];
    const res = await checkAcceptance(spec, async (where) => {
      calls.push(where);
      if (where === "base") return run(1, "fail");
      throw new AcceptanceReportMissing(crash);
    });
    expect(calls).toEqual(["base", "branch", "branch"]);
    expect(res).toMatchObject({ ok: false, cause: "environment" });
    expect(res.text).toContain(crash);
  });

  it("a missing package or command on base is the expected red", async () => {
    for (const base of [run(1, "Cannot find package 'x' imported from /a.ts"), run(127, "sh: tool: command not found")]) {
      const { res, calls } = await play([base], [run(0)]);
      expect(calls).toEqual(["base", "branch"]);
      expect(res.ok).toBe(true);
    }
  });

  it("a missing package on the branch run is an environment failure", async () => {
    const { res } = await play([run(1, "fail")], [run(1, "Cannot find package 'x' imported from /a.ts")]);
    expect(res).toMatchObject({ ok: false, cause: "environment" });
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
      await expect(runAcceptanceTest(dir, spec)).rejects.toBeInstanceOf(AcceptanceReportMissing);
    } finally {
      vi.restoreAllMocks();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });

  it("returns an environment failure with another exit code instead of throwing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "forge-acc-"));
    try {
      vi.spyOn(checks, "runChecks").mockResolvedValueOnce([
        { command: "vitest", code: 127, tail: "sh: vitest: command not found", timedOut: false },
      ]);
      expect((await runAcceptanceTest(dir, spec)).code).toBe(127);
    } finally {
      vi.restoreAllMocks();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });

  it("a failed test that prints an environment message is not an environment failure", async () => {
    const dir = mkdtempSync(join(tmpdir(), "forge-acc-"));
    const outcome = (numFailedTests: number) => {
      vi.spyOn(checks, "runChecks").mockImplementation(async () => {
        writeFileSync(join(dir, ".forge", "tmp", "acceptance.json"), JSON.stringify({ numPassedTests: 0, numFailedTests }));
        return [{ command: "vitest", code: 1, tail: "sh: tool: command not found", timedOut: false }];
      });
      return checkAcceptance(spec, () => runAcceptanceTest(dir, spec));
    };
    try {
      expect(await outcome(1)).toMatchObject({ ok: false, reason: expect.stringContaining("fails on the work branch") });
      expect(await outcome(0)).toMatchObject({ ok: false, cause: "environment" });
    } finally {
      vi.restoreAllMocks();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });

  it("sees a database crash in the TAP output of the node runner", async () => {
    const dir = mkdtempSync(join(tmpdir(), "forge-acc-node-"));
    try {
      writeFileSync(join(dir, "a.test.mjs"), [
        'import { test } from "node:test";',
        'test("boots the db", () => { throw new WebAssembly.RuntimeError("Aborted(). Build with -sASSERTIONS for more info."); });',
        "",
      ].join("\n"));
      const r = await runAcceptanceTest(dir, { path: "a.test.mjs", name: "boots the db" }, undefined, "node");
      expect(checks.isDatabaseCrash(r)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }, 60_000);

  it("keeps the cause of a wrapped database crash from a real vitest run", async () => {
    const dir = mkdtempSync(join(tmpdir(), "forge-acc-vitest-"));
    try {
      symlinkSync(join(process.cwd(), "node_modules"), join(dir, "node_modules"), "junction");
      writeFileSync(join(dir, "vitest.config.mjs"), "export default {};\n");
      writeFileSync(join(dir, "a.test.mjs"), [
        'import { it } from "vitest";',
        'it("wrapped", () => { throw new Error("Failed query", { cause: new WebAssembly.RuntimeError("Aborted(). x") }); });',
        "",
      ].join("\n"));
      const r = await runAcceptanceTest(dir, { path: "a.test.mjs", name: "wrapped" });
      expect(r.code).toBe(1);
      expect(checks.isDatabaseCrash(r)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }, 60_000);

  it("returns a timed-out run without reading the report", async () => {
    const dir = mkdtempSync(join(tmpdir(), "forge-acc-"));
    try {
      vi.spyOn(checks, "runChecks").mockResolvedValueOnce([
        { command: "vitest", code: 124, tail: "[forge: check timed out after 300s]", timedOut: true },
      ]);
      const r = await runAcceptanceTest(dir, spec);
      expect(r.timedOut).toBe(true);
      expect(r.code).toBe(124);
    } finally {
      vi.restoreAllMocks();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });

  it("appends the failing assertion from the JSON report to the tail", async () => {
    const dir = mkdtempSync(join(tmpdir(), "forge-acc-"));
    try {
      vi.spyOn(checks, "runChecks").mockImplementationOnce(async () => {
        mkdirSync(join(dir, ".forge", "tmp"), { recursive: true });
        writeFileSync(
          join(dir, ".forge", "tmp", "acceptance.json"),
          JSON.stringify({
            numFailedTests: 1,
            numPassedTests: 0,
            testResults: [
              {
                message: "",
                assertionResults: [
                  {
                    status: "failed",
                    fullName: "suite does the thing",
                    failureMessages: ["AssertionError: expected 'x y' to be 'x'"],
                  },
                ],
              },
            ],
          }),
        );
        return [
          {
            command: "vitest",
            code: 1,
            tail: "JSON report written to .forge/tmp/acceptance.json",
            timedOut: false,
          },
        ];
      });
      const r = await runAcceptanceTest(dir, spec);
      expect(r.code).toBe(1);
      expect(r.tail).toContain("expected 'x y' to be 'x'");
      expect(r.tail).toContain("suite does the thing");
      expect(r.tail).toContain("JSON report written");
    } finally {
      vi.restoreAllMocks();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });

  it("keeps tail unchanged on code 1 when report is unparseable", async () => {
    const dir = mkdtempSync(join(tmpdir(), "forge-acc-"));
    try {
      vi.spyOn(checks, "runChecks").mockImplementationOnce(async () => {
        mkdirSync(join(dir, ".forge", "tmp"), { recursive: true });
        writeFileSync(join(dir, ".forge", "tmp", "acceptance.json"), "not json");
        return [
          {
            command: "vitest",
            code: 1,
            tail: "JSON report written to .forge/tmp/acceptance.json",
            timedOut: false,
          },
        ];
      });
      const r = await runAcceptanceTest(dir, spec);
      expect(r.code).toBe(1);
      expect(r.tail).toBe("JSON report written to .forge/tmp/acceptance.json");
    } finally {
      vi.restoreAllMocks();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });
});

describe("failingTests", () => {
  const mk = (files: Record<string, string>) => {
    const dir = mkdtempSync(join(tmpdir(), "forge-acc-whole-"));
    symlinkSync(join(process.cwd(), "node_modules"), join(dir, "node_modules"), "junction");
    writeFileSync(join(dir, "vitest.config.mjs"), "export default {};\n");
    for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
    return dir;
  };
  const red = 'import { it, expect } from "vitest";\nit("is green", () => { expect(1).toBe(1); });\nit("is red", () => { expect(1).toBe(2); });\n';
  const green = 'import { it, expect } from "vitest";\nit("also green", () => { expect(1).toBe(1); });\n';
  const broken = 'import { it } from "vitest";\nimport "./does-not-exist.js";\nit("never runs", () => {});\n';

  it("reports a red test and a file that does not load", async () => {
    const dir = mk({ "red.test.mjs": red, "broken.test.mjs": broken });
    try {
      const r = await failingTests(dir, ["red.test.mjs", "broken.test.mjs"]);
      expect(r.why).toBeUndefined();
      expect(r.passed).toBe(1);
      expect(r.failed).toHaveLength(2);
      expect(r.failed.find((f) => f.path === "red.test.mjs")).toMatchObject({ title: "is red", fullName: "is red" });
      expect(r.failed.find((f) => f.path === "red.test.mjs")!.message).toContain("expected 1 to be 2");
      const load = r.failed.find((f) => f.path === "broken.test.mjs")!;
      expect(load.title).toBe("broken.test.mjs");
      expect(load.message).toContain("does-not-exist");
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }, 120_000);

  it("runs the files one after the other: tests that share one thing do not meet", async () => {
    const alone = [
      'import { it, expect } from "vitest";', 'import { mkdirSync, rmdirSync } from "node:fs";',
      'it("has the database alone", async () => {', '  mkdirSync("in-use");', "  await new Promise((r) => setTimeout(r, 1500));", '  rmdirSync("in-use");', "});", "",
    ].join("\n");
    const dir = mk({ "a.test.mjs": alone, "b.test.mjs": alone, "c.test.mjs": alone });
    try {
      expect(await failingTests(dir, ["a.test.mjs", "b.test.mjs", "c.test.mjs"])).toEqual({ failed: [], passed: 3 });
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }, 120_000);

  it("reports nothing for green files", async () => {
    const dir = mk({ "green.test.mjs": green, "other.test.mjs": green });
    try {
      expect(await failingTests(dir, ["green.test.mjs", "other.test.mjs"])).toEqual({ failed: [], passed: 2 });
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }, 120_000);

  it("gives a reason for a timed-out run and throws without a report", async () => {
    const dir = mk({ "green.test.mjs": green });
    try {
      vi.spyOn(checks, "runChecks").mockResolvedValueOnce([{ command: "vitest", code: 124, tail: "", timedOut: true }]);
      expect(await failingTests(dir, ["green.test.mjs"])).toMatchObject({ failed: [], why: "timed out" });
      vi.spyOn(checks, "runChecks").mockResolvedValueOnce([{ command: "vitest", code: 1, tail: "", timedOut: false }]);
      await expect(failingTests(dir, ["green.test.mjs"])).rejects.toBeInstanceOf(AcceptanceReportMissing);
      await expect(failingTests(dir, ["missing.test.mjs"])).rejects.toBeInstanceOf(AcceptanceReportMissing);
    } finally {
      vi.restoreAllMocks();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });
});

describe("writtenByWorker", () => {
  it("a new file or a title that stands there now and did not before; one made at run time is left to the old code", () => {
    const old = "it('old one', () => {})";
    expect(writtenByWorker("new one", undefined, "it('new one', () => {})")).toBe(true);
    expect(writtenByWorker("new one", old, old + "\nit('new one', () => {})")).toBe(true);
    expect(writtenByWorker("old one", old, old + "\nit('new one', () => {})")).toBe(false);
    const made = "for (const k of kinds) it(`works for ${k}`, () => {})";
    expect(writtenByWorker("works for a", made, made)).toBe(false);
    expect(writtenByWorker("works for a", made, made + "\nit('new one', () => {})")).toBe(false);
  });
});

describe("extraTestPaths", () => {
  it("keeps added and changed test files of the folder, without the acceptance file, at most 12", () => {
    const diff = [
      { status: "A", path: "pkg/a.test.ts" },
      { status: "M", path: "pkg/b.spec.ts" },
      { status: "D", path: "pkg/c.test.ts" },
      { status: "M", path: "pkg/src/x.ts" },
      { status: "M", path: "other/d.test.ts" },
      { status: "M", path: "pkg/acc.test.ts" },
      ...Array.from({ length: 20 }, (_, i) => ({ status: "A", path: `pkg/n${i}.test.ts` })),
    ];
    const root = mkdtempSync(join(tmpdir(), "forge-extra-"));
    try {
      const got = extraTestPaths(root, diff, "pkg/acc.test.ts", "pkg");
      expect(got.slice(0, 2)).toEqual(["a.test.ts", "b.spec.ts"]);
      expect(got).toHaveLength(12);
      expect(extraTestPaths(root, diff.slice(0, 1), "x.test.ts", "")).toEqual(["pkg/a.test.ts"]);
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });
});

describe("resolveAcceptanceRunner", () => {
  it("gives undefined for nothing or something else, and vitest or node", () => {
    expect(resolveAcceptanceRunner(null)).toBeUndefined();
    expect(resolveAcceptanceRunner(undefined)).toBeUndefined();
    expect(resolveAcceptanceRunner("")).toBeUndefined();
    expect(resolveAcceptanceRunner("vitest")).toBe("vitest");
    expect(resolveAcceptanceRunner("bogus")).toBeUndefined();
    expect(resolveAcceptanceRunner(" Vitest ")).toBe("vitest");
    expect(resolveAcceptanceRunner("node")).toBe("node");
    expect(resolveAcceptanceRunner(" NODE ")).toBe("node");
  });
});

describe("acceptanceCommandNode", () => {
  it("builds node --test with escaped name pattern, TAP report and quoted path", () => {
    const cmd = acceptanceCommandNode({ path: "tests/a.test.mjs", name: "handles foo (bar)" });
    expect(cmd).toContain("node --test");
    expect(cmd).toContain('--test-name-pattern="handles foo \\(bar\\)"');
    expect(cmd).toContain("--test-reporter=tap");
    expect(cmd).toContain("--test-reporter-destination=.forge/tmp/acceptance.tap");
    expect(cmd).toContain('"tests/a.test.mjs"');
  });

  it("leaves the vitest command unchanged", () => {
    expect(acceptanceCommand({ path: "tests/a.test.ts", name: "handles foo (bar)" })).toBe(
      'npx vitest run "tests/a.test.ts" -t "handles foo \\(bar\\)" --reporter=default --reporter=json --outputFile=.forge/tmp/acceptance.json',
    );
  });
});

describe("passedFromTap", () => {
  it("requires an ok line carrying the test name and # fail 0", () => {
    const name = "handles foo (bar)";
    const wrapper = "TAP version 13\n# Subtest: a.test.mjs\nok 1 - a.test.mjs\n";
    expect(passedFromTap(`${wrapper}  ---\n  ...\n1..1\n# pass 1\n# fail 0\n`, name)).toBe(false);
    expect(passedFromTap(`TAP version 13\n# Subtest: ${name}\nok 1 - ${name}\n# pass 1\n# fail 0\n`, name)).toBe(true);
    expect(passedFromTap(`TAP version 13\n# Subtest: x\n    ok 1 - ${name}\n# pass 1\n# fail 0\n`, name)).toBe(true);
    expect(passedFromTap(`TAP version 13\nnot ok 1 - ${name}\n# pass 0\n# fail 1\n`, name)).toBe(false);
    expect(passedFromTap(`TAP version 13\nok 1 - ${name} # SKIP\n# pass 1\n# fail 0\n`, name)).toBe(false);
    expect(passedFromTap("", name)).toBe(false);
    expect(passedFromTap("garbage", name)).toBe(false);
  });
});

describe("failureDetailFromTap", () => {
  it("returns not ok blocks with YAML, strips ANSI, and truncates at the cap", () => {
    const tap = [
      "TAP version 13",
      "# Subtest: ok one",
      "ok 1 - passing one",
      "not ok 2 - \u001b[31mfailing two\u001b[39m",
      "  ---",
      "  error: 'expected 1 to equal 2'",
      "  ...",
      "1..2",
      "# pass 1",
      "# fail 1",
    ].join("\n");
    const detail = failureDetailFromTap(tap);
    expect(detail).toContain("[forge: acceptance failure detail]");
    expect(detail).toContain("not ok 2 - failing two");
    expect(detail).toContain("expected 1 to equal 2");
    expect(detail).not.toContain("passing one");
    expect(detail).not.toContain("\u001b[");
    expect(failureDetailFromTap("not ok 1 - x\n  error: 'y'\n", 20)).toContain("[forge: failure detail truncated]");
    expect(failureDetailFromTap("# pass 1\n# fail 0\n")).toBe("");
  });
});

describe("runAcceptanceTest with node runner", () => {
  const nodeTestFile = [
    'import { test } from "node:test";',
    'import assert from "node:assert";',
    'test("handles foo (bar)", () => { assert.equal(1, 1); });',
    'test("fails here", () => { assert.equal(1, 2); });',
    "",
  ].join("\n");

  it("code 0 when the named test passes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "forge-acc-node-"));
    try {
      writeFileSync(join(dir, "a.test.mjs"), nodeTestFile);
      const r = await runAcceptanceTest(
        dir,
        { path: "a.test.mjs", name: "handles foo (bar)" },
        undefined,
        "node",
      );
      expect(r.code).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }, 60_000);

  it("code 1 with failure detail when the named test fails", async () => {
    const dir = mkdtempSync(join(tmpdir(), "forge-acc-node-"));
    try {
      writeFileSync(join(dir, "a.test.mjs"), nodeTestFile);
      const r = await runAcceptanceTest(dir, { path: "a.test.mjs", name: "fails here" }, undefined, "node");
      expect(r.code).toBe(1);
      expect(r.tail).toContain("[forge: acceptance failure detail]");
      expect(r.tail).toContain("fails here");
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }, 60_000);

  it("code 1 when no test matches the name, even though node exits 0", async () => {
    const dir = mkdtempSync(join(tmpdir(), "forge-acc-node-"));
    try {
      writeFileSync(join(dir, "a.test.mjs"), nodeTestFile);
      const r = await runAcceptanceTest(dir, { path: "a.test.mjs", name: "no such test" }, undefined, "node");
      expect(r.code).toBe(1);
      expect(r.tail).toContain("[forge: acceptance test matched no passing test: ");
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }, 60_000);
});

describe("withBaseSource", () => {
  const TID = "11111111-2222-3333-4444-555555555555";
  let root: string;
  const list = () => join(root, TID, ".forge", "tmp", "base-source.json");
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "forge-acc-base-"));
    process.env.VIBEOPS_SANDBOX_ROOT = root;
  });
  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.VIBEOPS_SANDBOX_ROOT;
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  function mockDiff() {
    vi.spyOn(sandbox, "sandboxDiffNameStatus").mockResolvedValue([{ status: "M", path: "src/a.ts" }]);
    vi.spyOn(sandbox, "sandboxBaseCommit").mockResolvedValue("base-sha");
    return vi.spyOn(sandbox, "sandboxCheckout").mockResolvedValue(undefined);
  }

  it("lists the paths to restore only while the base source is checked out", async () => {
    mockDiff();
    expect(await withBaseSource("/tmp/w", TID, async () => existsSync(list()))).toBe(true);
    expect(existsSync(list())).toBe(false);
  });

  it("a helper of the tests stays beside changed code, and goes back when it is the change itself", async () => {
    const back = async (...diff: { status: "A" | "M"; path: string }[]) => {
      const checkout = mockDiff();
      const gone = vi.spyOn(sandbox, "sandboxDeletePaths").mockResolvedValue(undefined);
      vi.spyOn(sandbox, "sandboxDiffNameStatus").mockResolvedValue(diff);
      await withBaseSource("/tmp/w", TID, async () => "ok");
      const paths = [...(checkout.mock.calls.find((c) => c[1] === "base-sha")?.[2] ?? []), ...(gone.mock.calls[0]?.[1] ?? [])];
      vi.restoreAllMocks();
      return paths;
    };
    const helper = { status: "M" as const, path: "test/helpers/page.ts" }, spec = { status: "M" as const, path: "test/helpers/page.test.ts" };
    expect(await back({ status: "M", path: "src/a.ts" }, helper, spec)).toEqual(["src/a.ts"]);
    expect(await back(helper, spec)).toEqual(["test/helpers/page.ts"]);
    expect(await back({ status: "A", path: "test/helpers/new.ts" }, spec)).toEqual(["test/helpers/new.ts"]);
    expect(await back(spec)).toEqual([]);
  });

  it("a failed restore keeps the list and healBaseSource finishes it", async () => {
    const checkout = mockDiff().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("checkout failed"));
    await expect(withBaseSource("/tmp/w", TID, async () => "ok")).rejects.toThrow("checkout failed");
    await healBaseSource(TID);
    expect(checkout).toHaveBeenLastCalledWith(TID, "HEAD", ["src/a.ts"]);
    expect(existsSync(list())).toBe(false);
  });

  it("healBaseSource ignores a missing or unreadable list", async () => {
    const checkout = mockDiff();
    await healBaseSource(TID);
    mkdirSync(join(root, TID, ".forge", "tmp"), { recursive: true });
    writeFileSync(list(), "not json");
    await healBaseSource(TID);
    expect(checkout).not.toHaveBeenCalled();
  });

  it("restores HEAD when sandboxDeletePaths throws", async () => {
    vi.spyOn(sandbox, "sandboxDiffNameStatus").mockResolvedValue([
      { status: "M", path: "src/a.ts" },
      { status: "A", path: "src/b.ts" },
    ]);
    vi.spyOn(sandbox, "sandboxBaseCommit").mockResolvedValue("base-sha");
    const checkoutSpy = vi.spyOn(sandbox, "sandboxCheckout").mockResolvedValue(undefined);
    vi.spyOn(sandbox, "sandboxDeletePaths").mockRejectedValueOnce(new Error("delete failed"));

    await expect(withBaseSource("/tmp/w", TID, async () => "ok")).rejects.toThrow("delete failed");
    expect(checkoutSpy).toHaveBeenCalledWith(TID, "HEAD", ["src/a.ts", "src/b.ts"]);
    vi.restoreAllMocks();
  });

  it("restores HEAD when fn throws", async () => {
    vi.spyOn(sandbox, "sandboxDiffNameStatus").mockResolvedValue([
      { status: "M", path: "src/a.ts" },
    ]);
    vi.spyOn(sandbox, "sandboxBaseCommit").mockResolvedValue("base-sha");
    const checkoutSpy = vi.spyOn(sandbox, "sandboxCheckout").mockResolvedValue(undefined);

    await expect(
      withBaseSource("/tmp/w", TID, async () => {
        throw new Error("fn failed");
      }),
    ).rejects.toThrow("fn failed");
    expect(checkoutSpy).toHaveBeenNthCalledWith(1, TID, "base-sha", ["src/a.ts"]);
    expect(checkoutSpy).toHaveBeenNthCalledWith(2, TID, "HEAD", ["src/a.ts"]);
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

    await withBaseSource("/tmp/w", TID, async () => {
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

describe("failureDetailFromReport", () => {
  it("includes file-level message and strips ANSI codes", () => {
    const detail = failureDetailFromReport(
      JSON.stringify({
        testResults: [
          {
            message: "\u001b[31mboom\u001b[39m",
            assertionResults: [],
          },
        ],
      }),
    );
    expect(detail).toContain("boom");
    expect(detail).not.toContain("\u001b[");
  });

  it("skips passed assertions", () => {
    const detail = failureDetailFromReport(
      JSON.stringify({
        testResults: [
          {
            message: "",
            assertionResults: [
              { status: "passed", fullName: "passing test", failureMessages: [] },
              { status: "failed", fullName: "failing test", failureMessages: ["bad"] },
            ],
          },
        ],
      }),
    );
    expect(detail).not.toContain("passing test");
    expect(detail).toContain("failing test");
    expect(detail).toContain("bad");
  });

  it("caps output at around 3000 characters with a truncation marker", () => {
    const detail = failureDetailFromReport(
      JSON.stringify({
        testResults: [
          {
            message: "",
            assertionResults: [
              { status: "failed", fullName: "long test", failureMessages: ["x".repeat(10000)] },
            ],
          },
        ],
      }),
    );
    expect(detail.length).toBeLessThanOrEqual(3100);
    expect(detail).toContain("[forge: failure detail truncated]");
  });

  it("returns empty string for unparseable JSON or reports with no failures", () => {
    expect(failureDetailFromReport("not json")).toBe("");
    expect(
      failureDetailFromReport(
        JSON.stringify({
          testResults: [
            {
              message: "   ",
              assertionResults: [{ status: "passed", fullName: "ok", failureMessages: [] }],
            },
          ],
        }),
      ),
    ).toBe("");
  });
});

describe("acceptanceTarget", () => {
  it("acceptanceTarget finds the package folder of the test file", () => {
    const outer = mkdtempSync(join(tmpdir(), "forge-acc-target-"));
    const root = join(outer, "sandbox");
    try {
      mkdirSync(join(root, "app", "src", "routes"), { recursive: true });
      mkdirSync(join(root, "a", "b", "sub"), { recursive: true });
      mkdirSync(join(root, "no-pkg", "nested"), { recursive: true });
      writeFileSync(join(outer, "package.json"), "{}");
      writeFileSync(join(root, "package.json"), "{}");
      writeFileSync(join(root, "app", "package.json"), "{}");
      writeFileSync(join(root, "a", "b", "package.json"), "{}");

      // Test in the root's package: unchanged cwd and path
      expect(acceptanceTarget(root, "tests/a.test.ts")).toEqual({
        cwd: root,
        path: "tests/a.test.ts",
      });
      // Test in app/
      expect(acceptanceTarget(root, "app/src/routes/chat.work.test.tsx")).toEqual({
        cwd: join(root, "app"),
        path: "src/routes/chat.work.test.tsx",
      });
      // Package two levels down
      expect(acceptanceTarget(root, "a/b/sub/deep.test.ts")).toEqual({
        cwd: join(root, "a", "b"),
        path: "sub/deep.test.ts",
      });
      // No package.json below root
      expect(acceptanceTarget(root, "no-pkg/nested/x.test.ts")).toEqual({
        cwd: root,
        path: "no-pkg/nested/x.test.ts",
      });
      // Walk never leaves the root (even when outer has package.json)
      expect(acceptanceTarget(root, "../outside.test.ts")).toEqual({
        cwd: root,
        path: "../outside.test.ts",
      });
      // Root-less sandbox still stays at root
      const bare = join(outer, "bare");
      mkdirSync(join(bare, "sub"), { recursive: true });
      expect(acceptanceTarget(bare, "sub/x.test.ts")).toEqual({
        cwd: bare,
        path: "sub/x.test.ts",
      });
    } finally {
      rmSync(outer, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });

  it("acceptanceCommand and acceptanceCommandNode keep root defaults and accept a report override", () => {
    const root = mkdtempSync(join(tmpdir(), "forge-acc-cmds-"));
    try {
      mkdirSync(join(root, "app", "src"), { recursive: true });
      mkdirSync(join(root, "a", "b"), { recursive: true });
      writeFileSync(join(root, "package.json"), "{}");
      writeFileSync(join(root, "app", "package.json"), "{}");
      writeFileSync(join(root, "a", "b", "package.json"), "{}");

      // Root package commands stay identical to before
      expect(acceptanceCommand({ path: "tests/a.test.ts", name: "t" })).toBe(
        'npx vitest run "tests/a.test.ts" -t "t" --reporter=default --reporter=json --outputFile=.forge/tmp/acceptance.json',
      );
      expect(acceptanceCommandNode({ path: "tests/a.test.mjs", name: "t" })).toBe(
        'node --test --test-name-pattern="t" --test-reporter=tap --test-reporter-destination=.forge/tmp/acceptance.tap "tests/a.test.mjs"',
      );

      // Subpackage commands run with relative path and root .forge/tmp report override
      const appTarget = acceptanceTarget(root, "app/src/x.test.ts");
      const jsonOut = `"${join(root, ".forge", "tmp", "acceptance.json").replace(/\\/g, "/")}"`;
      const tapOut = `"${join(root, ".forge", "tmp", "acceptance.tap").replace(/\\/g, "/")}"`;
      expect(acceptanceCommand({ path: appTarget.path, name: "t" }, jsonOut)).toBe(
        `npx vitest run "src/x.test.ts" -t "t" --reporter=default --reporter=json --outputFile=${jsonOut}`,
      );
      expect(acceptanceCommandNode({ path: appTarget.path, name: "t" }, tapOut)).toBe(
        `node --test --test-name-pattern="t" --test-reporter=tap --test-reporter-destination=${tapOut} "src/x.test.ts"`,
      );

      // Two levels down
      const deepTarget = acceptanceTarget(root, "a/b/c.test.ts");
      expect(acceptanceCommand({ path: deepTarget.path, name: "t" }, jsonOut)).toContain('"c.test.ts"');
      expect(acceptanceCommandNode({ path: deepTarget.path, name: "t" }, tapOut)).toContain('"c.test.ts"');
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });

  it("runAcceptanceTest runs in the package folder and reads the report from the root .forge/tmp", async () => {
    const dir = mkdtempSync(join(tmpdir(), "forge-acc-subpkg-"));
    try {
      mkdirSync(join(dir, "app", "src"), { recursive: true });
      writeFileSync(join(dir, "app", "package.json"), "{}");
      const spy = vi.spyOn(checks, "runChecks").mockImplementation(async (cmds, cwd) => {
        const isNode = cmds[0].startsWith("node --test");
        expect(cwd).toBe(join(dir, "app"));
        const expectedReport = join(dir, ".forge", "tmp", isNode ? "acceptance.tap" : "acceptance.json").replace(/\\/g, "/");
        expect(cmds[0]).toContain(`"${expectedReport}"`);
        expect(cmds[0]).toContain('"src/x.test.ts"');
        expect(cmds[0]).not.toMatch(/\bcd\s+/);
        if (isNode) {
          writeFileSync(join(dir, ".forge", "tmp", "acceptance.tap"), "TAP version 13\nok 1 - runs here\n# pass 1\n# fail 0\n");
        } else {
          writeFileSync(join(dir, ".forge", "tmp", "acceptance.json"), JSON.stringify({ numPassedTests: 1, numFailedTests: 0 }));
        }
        return [{ command: cmds[0], code: 0, tail: "", timedOut: false }];
      });

      const vRes = await runAcceptanceTest(dir, { path: "app/src/x.test.ts", name: "runs here" }, undefined, "vitest");
      expect(vRes.code).toBe(0);
      const nRes = await runAcceptanceTest(dir, { path: "app/src/x.test.ts", name: "runs here" }, undefined, "node");
      expect(nRes.code).toBe(0);
      expect(spy).toHaveBeenCalledTimes(2);
    } finally {
      vi.restoreAllMocks();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });

  it("runAcceptanceTest with node runner executes in a subpackage and writes TAP to root .forge/tmp", async () => {
    const dir = mkdtempSync(join(tmpdir(), "forge-acc-subpkg-node-"));
    try {
      mkdirSync(join(dir, "pkg", "sub"), { recursive: true });
      writeFileSync(join(dir, "pkg", "package.json"), "{}");
      writeFileSync(join(dir, "pkg", "sub", "a.test.mjs"), [
        'import { test } from "node:test";',
        'import assert from "node:assert";',
        'test("runs in pkg", () => { assert.equal(process.cwd().endsWith("pkg"), true); });',
        "",
      ].join("\n"));
      const r = await runAcceptanceTest(dir, { path: "pkg/sub/a.test.mjs", name: "runs in pkg" }, undefined, "node");
      expect(r.code).toBe(0);
      expect(existsSync(join(dir, ".forge", "tmp", "acceptance.tap"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }, 60_000);
});

describe("withTicketAcceptance", () => {
  it("the line of the ticket replaces the line of the plan", () => {
    const plan = "Plan\nACCEPTANCE-TEST: tests/a.test.ts::does the thing\nSkills: none";
    const body = "spec\nACCEPTANCE-TEST: none (only a test is added)\n";
    const out = withTicketAcceptance(plan, body);
    expect(out).toBe("Plan\nACCEPTANCE-TEST: none (only a test is added)\nSkills: none");
    expect(parseAcceptanceTest(out)).toEqual({ kind: "none", reason: "only a test is added" });
  });

  it("the line may stand in a list", () => {
    expect(parseAcceptanceTest("- ACCEPTANCE-TEST: tests/a.test.ts::does the thing")).toEqual({ kind: "test", path: "tests/a.test.ts", name: "does the thing" });
    expect(parseAcceptanceTest(withTicketAcceptance("Plan\nACCEPTANCE-TEST: tests/a.test.ts::t", "## Acceptance criteria\n- ACCEPTANCE-TEST: none (a review)"))).toEqual({ kind: "none", reason: "a review" });
  });

  it("a plan without such a line gets the line of the ticket", () => {
    const out = withTicketAcceptance("Plan\nSkills: none", "ACCEPTANCE-TEST: none (doc only)");
    expect(out).toBe("Plan\nSkills: none\nACCEPTANCE-TEST: none (doc only)");
    expect(parseAcceptanceTest(out)).toEqual({ kind: "none", reason: "doc only" });
  });

  it("the plan stays as it is when the ticket has no line, an invalid line or two lines", () => {
    const plan = "Plan\nACCEPTANCE-TEST: tests/a.test.ts::does the thing";
    expect(withTicketAcceptance(plan, "just a spec")).toBe(plan);
    expect(withTicketAcceptance(plan, "ACCEPTANCE-TEST: none")).toBe(plan);
    expect(withTicketAcceptance(plan, "ACCEPTANCE-TEST: none (a)\nACCEPTANCE-TEST: none (b)")).toBe(plan);
  });
});

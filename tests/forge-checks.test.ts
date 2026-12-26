import { describe, it, expect, vi } from "vitest";
import { resolveChecks, runChecks, selectChecks, filterCheckOutputToChanged, isEnvironmentFailure, environmentFailure, reviewerSaysEnvironment, resolveRequiredTools, missingRequiredTools } from "../src/forge/checks.js";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));

describe("forge checks", () => {
  it("resolveChecks uses valid JSON array setting", () => {
    expect(resolveChecks('["npm run typecheck","npm test"]', "")).toEqual(["npm run typecheck", "npm test"]);
  });

  it("resolveChecks prefers per-project setting over global fallback", () => {
    expect(resolveChecks('["npm run build"]', "", '["npm test"]')).toEqual(["npm run build"]);
    expect(resolveChecks("bad", "", '["npm test"]')).toEqual(["npm test"]);
  });

  it("resolveChecks falls through to detection when both per-project and global are null", () => {
    const dir = mkdtempSync(join(tmpdir(), "forge-checks-test-"));
    try {
      writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { typecheck: "node typecheck.js" } }));
      expect(resolveChecks(null, dir, null)).toEqual(["npm run typecheck"]);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });

  it("resolveChecks falls back to detection on invalid JSON", () => {
    const dir = mkdtempSync(join(tmpdir(), "forge-checks-test-"));
    try {
      writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { typecheck: "node typecheck.js" } }));
      expect(resolveChecks("not json", dir)).toEqual(["npm run typecheck"]);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });

  it("resolveChecks detects typecheck script if unset, empty if no package.json", () => {
    const dir = mkdtempSync(join(tmpdir(), "forge-checks-test-"));
    try {
      expect(resolveChecks(null, dir)).toEqual([]);
      expect(resolveChecks("[]", dir)).toEqual([]);
      writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { typecheck: "node typecheck.js" } }));
      expect(resolveChecks(null, dir)).toEqual(["npm run typecheck"]);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });

  it("runChecks captures exactly 100 tail lines on success", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "forge-checks-test-"));
    try {
      const results = await runChecks([`node "${join(__dirname, "fixtures", "check-lines.mjs")}"`], tmp);
      expect(results).toHaveLength(1);
      expect(results[0].code).toBe(0);
      const lines = results[0].tail.split("\n");
      expect(lines).toHaveLength(100);
      expect(lines[0]).toBe("line-51");
      expect(lines[lines.length - 1]).toBe("line-150");
    } finally {
      rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });

  it("runChecks captures exit code and cwd in tail on failure", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "forge-checks-test-"));
    try {
      const results = await runChecks([`node "${join(__dirname, "fixtures", "check-fail.mjs")}"`], tmp);
      expect(results).toHaveLength(1);
      expect(results[0].code).toBe(1);
      expect(results[0].tail).toContain("TSCHECK-ERROR");
      expect(results[0].tail).toContain(`cwd=${tmp}`);
    } finally {
      rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });

  it("runChecks never hands a check the server's VIBEOPS_HOME or DATABASE_URL", async () => {
    const saved = { home: process.env.VIBEOPS_HOME, db: process.env.DATABASE_URL, emb: process.env.VIBEOPS_TEST_EMBEDDED };
    process.env.VIBEOPS_HOME = "LIVE-HOME-X";
    process.env.DATABASE_URL = "postgres://live-db-x";
    delete process.env.VIBEOPS_TEST_EMBEDDED;
    const tmp = mkdtempSync(join(tmpdir(), "forge-checks-env-"));
    try {
      const [r] = await runChecks([`node -e "console.log('home=' + process.env.VIBEOPS_HOME + ' db=' + process.env.DATABASE_URL + ' emb=' + process.env.VIBEOPS_TEST_EMBEDDED)"`], tmp);
      expect(r.tail).toContain("vibeops-check-home-");
      expect(r.tail).not.toContain("LIVE-HOME-X");
      expect(r.tail).toContain("db=undefined");
      expect(r.tail).toContain("emb=1");
    } finally {
      for (const [k, v] of [["VIBEOPS_HOME", saved.home], ["DATABASE_URL", saved.db], ["VIBEOPS_TEST_EMBEDDED", saved.emb]] as const) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
      }
      rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });

  it("a check does not see provider keys from the server environment", async () => {
    const saved = process.env.EXAMPLE_API_KEY;
    const fake = "fake-" + "provider-key-value";
    process.env.EXAMPLE_API_KEY = fake;
    const tmp = mkdtempSync(join(tmpdir(), "forge-checks-env-"));
    try {
      const [r] = await runChecks([`node -e "console.log('k=[' + (process.env.EXAMPLE_API_KEY ?? '') + ']')"`], tmp);
      expect(r.tail).toContain("k=[]");
      expect(r.tail).not.toContain(fake);
    } finally {
      if (saved === undefined) delete process.env.EXAMPLE_API_KEY; else process.env.EXAMPLE_API_KEY = saved;
      rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });

  it("a check still gets PATH and ordinary variables", async () => {
    const saved = process.env.EXAMPLE_PLAIN_VAR;
    process.env.EXAMPLE_PLAIN_VAR = "plain-ok";
    const tmp = mkdtempSync(join(tmpdir(), "forge-checks-env-"));
    try {
      const [r] = await runChecks([`node -e "console.log('p=' + (process.env.PATH ? 'set' : 'unset') + ' v=' + process.env.EXAMPLE_PLAIN_VAR)"`], tmp);
      expect(r.tail).toContain("p=set");
      expect(r.tail).toContain("v=plain-ok");
    } finally {
      if (saved === undefined) delete process.env.EXAMPLE_PLAIN_VAR; else process.env.EXAMPLE_PLAIN_VAR = saved;
      rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });

  it.each([
    ["passes", `node -e "const f=require('fs');f.mkdirSync(process.env.VIBEOPS_HOME,{recursive:true});f.writeFileSync(process.env.VIBEOPS_HOME + '/db', 'x')"`, 0, undefined],
    ["fails", `node -e "const f=require('fs');f.mkdirSync(process.env.VIBEOPS_HOME,{recursive:true});f.writeFileSync(process.env.VIBEOPS_HOME + '/db', 'x'); process.exit(3)"`, 3, undefined],
    ["times out", `node "${join(__dirname, "fixtures", "check-hang.mjs")}"`, 1, 500],
  ])("runChecks removes the throwaway home of a check that %s", async (_name, command, code, timeoutMs) => {
    const tmp = mkdtempSync(join(tmpdir(), "forge-checks-home-"));
    const homes = () => readdirSync(tmp).filter((n) => n.startsWith("vibeops-check-home-"));
    for (const k of ["TEMP", "TMP", "TMPDIR"]) vi.stubEnv(k, tmp);
    try {
      const [r] = await runChecks([command], tmp, timeoutMs);
      expect(r.code).toBe(code);
      await vi.waitFor(() => expect(homes()).toEqual([]), { timeout: 10_000 });
    } finally {
      vi.unstubAllEnvs();
      rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });

  it("runChecks removes the throwaway home when the check cannot start", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "forge-checks-home-"));
    for (const k of ["TEMP", "TMP", "TMPDIR"]) vi.stubEnv(k, tmp);
    try {
      await expect(runChecks(["echo \0"], tmp)).rejects.toThrow();
      await vi.waitFor(() => expect(readdirSync(tmp)).toEqual([]), { timeout: 10_000 });
    } finally {
      vi.unstubAllEnvs();
      rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });

  it("runChecks kills hanging process and reports timeout", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "forge-checks-test-"));
    try {
      const results = await runChecks([`node "${join(__dirname, "fixtures", "check-hang.mjs")}"`], tmp, 500);
      expect(results).toHaveLength(1);
      expect(results[0].code).not.toBe(0);
      expect(results[0].tail).toContain("check timed out");
      expect(results[0].timedOut).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });

  it("runChecks keeps rolling tail of large output", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "forge-checks-test-"));
    try {
      const results = await runChecks([`node -e "process.stdout.write('x'.repeat(250000)+'\\n');console.log('SUMMARY-LINE')"`], tmp);
      expect(results).toHaveLength(1);
      expect(results[0].code).toBe(0);
      expect(results[0].timedOut).toBe(false);
      expect(results[0].tail).toContain("SUMMARY-LINE");
    } finally {
      rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });

  it("runChecks plain failure gives timedOut false", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "forge-checks-test-"));
    try {
      const results = await runChecks([`node "${join(__dirname, "fixtures", "check-fail.mjs")}"`], tmp);
      expect(results).toHaveLength(1);
      expect(results[0].code).toBe(1);
      expect(results[0].timedOut).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });

  it("resolveChecks accepts mixed entries (string and scoped)", () => {
    expect(resolveChecks('["npm test",{"cmd":"tsc -p mobile","paths":["mobile/**"]}]', "")).toEqual([
      "npm test",
      { cmd: "tsc -p mobile", paths: ["mobile/**"] }
    ]);
  });

  it("resolveChecks falls back on malformed object entries", () => {
    expect(resolveChecks('[{"cmd":"x"}]', "", '["npm test"]')).toEqual(["npm test"]);
    expect(resolveChecks('[{"cmd":1,"paths":["a"]}]', "", '["npm test"]')).toEqual(["npm test"]);
    expect(resolveChecks('[{"cmd":"x","paths":[]}]', "", '["npm test"]')).toEqual(["npm test"]);
  });

  it("selectChecks skips scoped entry on unrelated diff", () => {
    expect(selectChecks([{ cmd: "m", paths: ["mobile/**"] }], ["src/a.ts"])).toEqual({
      run: [],
      skipped: [{ cmd: "m", paths: ["mobile/**"] }]
    });
  });

  it("selectChecks runs scoped entry on matching diff", () => {
    expect(selectChecks([{ cmd: "m", paths: ["mobile/**"] }], ["mobile/app/x.ts"]).run).toEqual(["m"]);
  });

  it("selectChecks runs scoped entry on rename out of glob (--no-renames lists both paths)", () => {
    expect(selectChecks([{ cmd: "m", paths: ["mobile/**"] }], ["mobile/old.ts", "src/new.ts"]).run).toEqual(["m"]);
  });

  it("selectChecks always runs plain strings", () => {
    expect(selectChecks(["npm test"], ["docs/x.md"]).run).toEqual(["npm test"]);
  });

  it("selectChecks runs everything on null or empty changed list", () => {
    expect(selectChecks([{ cmd: "m", paths: ["mobile/**"] }], null).run).toEqual(["m"]);
    expect(selectChecks([{ cmd: "m", paths: ["mobile/**"] }], []).run).toEqual(["m"]);
  });

  it("filterCheckOutputToChanged returns full output when changed is null or empty", () => {
    const out = "$ npm run typecheck\nexit 1\nsrc/other.ts(1,1): error TS2304";
    expect(filterCheckOutputToChanged(out, null)).toBe(out);
    expect(filterCheckOutputToChanged(out, [])).toBe(out);
  });

  it("filterCheckOutputToChanged keeps matching diagnostics plus up to 2 trailing context lines and excludes unrelated files", () => {
    const out = [
      "$ npm run typecheck",
      "exit 2",
      "src/unrelated.ts(10,5): error TS2322: Type 'string' is not assignable to type 'number'.",
      "  detail unrelated 1",
      "  detail unrelated 2",
      "  detail unrelated 3",
      "src/target.ts(42,3): error TS2345: Argument of type 'number' is not assignable.",
      "  context line 1",
      "  context line 2",
      "  context line 3 (should be excluded)",
      "src/another-unrelated.ts(8,1): error TS1005: ';' expected."
    ].join("\n");

    expect(filterCheckOutputToChanged(out, ["src/target.ts"])).toBe([
      "$ npm run typecheck",
      "exit 2",
      "src/target.ts(42,3): error TS2345: Argument of type 'number' is not assignable.",
      "  context line 1",
      "  context line 2"
    ].join("\n"));
  });

  it("filterCheckOutputToChanged falls back to full section output when no paths match", () => {
    const out = [
      "$ npm run typecheck",
      "exit 1",
      "src/a.ts(1,1): error TS2304: Cannot find name 'x'.",
      "",
      "$ npm test",
      "exit 1",
      "FAIL tests/unrelated.test.ts",
      "  AssertionError: expected 1 to equal 2"
    ].join("\n");

    expect(filterCheckOutputToChanged(out, ["src/a.ts"])).toBe([
      "$ npm run typecheck",
      "exit 1",
      "src/a.ts(1,1): error TS2304: Cannot find name 'x'.",
      "",
      "$ npm test",
      "exit 1",
      "FAIL tests/unrelated.test.ts",
      "  AssertionError: expected 1 to equal 2"
    ].join("\n"));
  });

  it("filterCheckOutputToChanged normalizes Windows path separators", () => {
    const out = [
      "$ npm run typecheck",
      "exit 1",
      "src\\unrelated.ts(1,1): error TS1005",
      "src\\target.ts(5,2): error TS2304: Cannot find name 'y'.",
      "  context 1"
    ].join("\n");

    expect(filterCheckOutputToChanged(out, ["src/target.ts"])).toBe([
      "$ npm run typecheck",
      "exit 1",
      "src\\target.ts(5,2): error TS2304: Cannot find name 'y'.",
      "  context 1"
    ].join("\n"));
  });
});

describe("environment failure detection and required tools", () => {
  it("isEnvironmentFailure detects missing Windows command", () => {
    expect(isEnvironmentFailure({
      command: "npm run typecheck",
      code: 1,
      timedOut: false,
      tail: "'tsc' is not recognized as an internal or external command,\noperable program or batch file.",
    })).toBe(true);
  });

  it("isEnvironmentFailure detects POSIX command not found", () => {
    expect(isEnvironmentFailure({
      command: "npm run typecheck",
      code: 127,
      timedOut: false,
      tail: "sh: tsc: command not found",
    })).toBe(true);
  });

  it("isEnvironmentFailure detects Cannot find module under node_modules", () => {
    expect(isEnvironmentFailure({
      command: "npm run typecheck",
      code: 1,
      timedOut: false,
      tail: "Error: Cannot find module '/x/node_modules/typescript/bin/tsc'",
    })).toBe(true);
  });

  it("isEnvironmentFailure detects a crashed embedded database", () => {
    expect(isEnvironmentFailure({
      command: "npx vitest run",
      code: 1,
      timedOut: false,
      tail: "RuntimeError: Aborted(). Build with -sASSERTIONS for more info.",
    })).toBe(true);
  });

  it("a database crash counts only as an error line, colour codes or not", () => {
    const r = (tail: string) => ({ command: "npx vitest run", code: 1, timedOut: false, tail });
    expect(isEnvironmentFailure(r("\u001b[31m\u001b[1mCaused by: RuntimeError\u001b[22m: Aborted(). x\u001b[39m"))).toBe(true);
    expect(isEnvironmentFailure(r("  Serialized Error: RuntimeError: Aborted()."))).toBe(true);
    expect(isEnvironmentFailure(r("AssertionError: expected 'RuntimeError: Aborted(). q' to be 'x'"))).toBe(false);
    expect(isEnvironmentFailure(r('Received: "RuntimeError: Aborted(). q"'))).toBe(false);
  });

  it("isEnvironmentFailure returns false for TS2307 and worker relative imports", () => {
    expect(isEnvironmentFailure({
      command: "npm run typecheck",
      code: 2,
      timedOut: false,
      tail: "src/index.ts(1,1): error TS2307: Cannot find module './a' or its corresponding type declarations.",
    })).toBe(false);
    expect(isEnvironmentFailure({
      command: "node dist/x.js",
      code: 1,
      timedOut: false,
      tail: "Cannot find module '/sbx/src/x.js'",
    })).toBe(false);
  });

  it("isEnvironmentFailure returns false for a worker's broken import even when Node prints MODULE_NOT_FOUND", () => {
    for (const spec of ["./foo.js", "G:\\sbx\\src\\foo.js", "/sbx/src/foo.js", "file:///G:/sbx/src/foo.js"]) {
      expect(isEnvironmentFailure({
        command: "npx vitest run",
        code: 1,
        timedOut: false,
        tail: `Error: Cannot find module '${spec}' imported from G:\\sbx\\tests\\a.test.ts\n  code: 'ERR_MODULE_NOT_FOUND'`,
      })).toBe(false);
    }
  });

  it("isEnvironmentFailure detects a missing package or a deps path on Windows", () => {
    expect(isEnvironmentFailure({ command: "npx vitest run", code: 1, timedOut: false, tail: "Error: Cannot find module 'vitest/config'\n  code: 'MODULE_NOT_FOUND'" })).toBe(true);
    expect(isEnvironmentFailure({ command: "npm run typecheck", code: 1, timedOut: false, tail: "Error: Cannot find module 'X:\\deps\\node_modules\\typescript\\bin\\tsc'" })).toBe(true);
  });

  it("isEnvironmentFailure returns false for plain exit 1 or timedOut", () => {
    expect(isEnvironmentFailure({
      command: "npm test",
      code: 1,
      timedOut: false,
      tail: "FAIL tests/a.test.ts\nAssertionError: expected 1 to be 2",
    })).toBe(false);
    expect(isEnvironmentFailure({
      command: "npm run typecheck",
      code: 124,
      timedOut: true,
      tail: "'tsc' is not recognized as an internal or external command",
    })).toBe(false);
    expect(isEnvironmentFailure({
      command: "npm run typecheck",
      code: 0,
      timedOut: false,
      tail: "'tsc' is not recognized as an internal or external command",
    })).toBe(false);
  });

  it("environmentFailure returns first env-failing check", () => {
    const r1 = { command: "npm test", code: 1, timedOut: false, tail: "AssertionError" };
    const r2 = { command: "npm run typecheck", code: 1, timedOut: false, tail: "sh: tsc: command not found" };
    expect(environmentFailure([r1, r2])).toBe(r2);
    expect(environmentFailure([r1])).toBeUndefined();
  });

  it("reviewerSaysEnvironment returns last marker or undefined", () => {
    expect(reviewerSaysEnvironment("looks fine\nVERDICT: PASS")).toBeUndefined();
    expect(reviewerSaysEnvironment("ENVIRONMENT: first reason\nmore text\nENVIRONMENT: second reason\nVERDICT: FAIL")).toBe("second reason");
  });

  it("resolveRequiredTools prefers valid setting, falls back to TypeScript when checks exist, rejects invalid entries", () => {
    const dir = mkdtempSync(join(tmpdir(), "forge-tools-test-"));
    try {
      writeFileSync(join(dir, "package.json"), JSON.stringify({ devDependencies: { typescript: "^5.0.0" } }));
      expect(resolveRequiredTools('["node_modules/.bin/vitest"]', dir, ["npm test"])).toEqual([join("node_modules", ".bin", "vitest")]);
      expect(resolveRequiredTools(null, dir, ["npm run typecheck"])).toEqual(["node_modules/typescript/bin/tsc"]);
      expect(resolveRequiredTools(null, dir, [])).toEqual([]);
      expect(resolveRequiredTools('["../outside"]', dir, ["npm run typecheck"])).toEqual(["node_modules/typescript/bin/tsc"]);
      expect(resolveRequiredTools('["/abs/path"]', dir, ["npm run typecheck"])).toEqual(["node_modules/typescript/bin/tsc"]);
      expect(resolveRequiredTools('["C:\\\\bad"]', dir, ["npm run typecheck"])).toEqual(["node_modules/typescript/bin/tsc"]);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });

  it("missingRequiredTools checks existence on disk", () => {
    const dir = mkdtempSync(join(tmpdir(), "forge-missing-test-"));
    try {
      mkdirSync(join(dir, "node_modules", "typescript", "bin"), { recursive: true });
      writeFileSync(join(dir, "node_modules", "typescript", "bin", "tsc"), "");
      expect(missingRequiredTools(dir, ["node_modules/typescript/bin/tsc", "node_modules/missing/bin/x"])).toEqual(["node_modules/missing/bin/x"]);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });
});

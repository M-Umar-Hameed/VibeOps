import { describe, it, expect } from "vitest";
import { resolveChecks, runChecks, selectChecks, filterCheckOutputToChanged } from "../src/forge/checks.js";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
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
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resolveChecks falls back to detection on invalid JSON", () => {
    const dir = mkdtempSync(join(tmpdir(), "forge-checks-test-"));
    try {
      writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { typecheck: "node typecheck.js" } }));
      expect(resolveChecks("not json", dir)).toEqual(["npm run typecheck"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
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
      rmSync(dir, { recursive: true, force: true });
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
      rmSync(tmp, { recursive: true, force: true });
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
      rmSync(tmp, { recursive: true, force: true });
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
      rmSync(tmp, { recursive: true, force: true });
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
      rmSync(tmp, { recursive: true, force: true });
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
      rmSync(tmp, { recursive: true, force: true });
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

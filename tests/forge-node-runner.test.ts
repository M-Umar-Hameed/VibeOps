import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { failingTests, testRunner } from "../src/forge/acceptance.js";

const made: string[] = [];

function folderWith(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "forge-node-runner-"));
  made.push(root);
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), text);
  }
  return root;
}

afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const MIXED = `import test, { describe } from "node:test";
import assert from "node:assert/strict";
test("passes", () => {});
test("fails", () => { assert.equal(1, 2); });
test("skipped one", { skip: true }, () => {});
describe("the suite", () => {
  test("inner passes", () => {});
  test("inner fails", () => { throw new Error("inner boom"); });
});
test("the parent", async (t) => {
  await t.test("child fails", () => { assert.equal("a", "b"); });
});
`;

describe("failingTests with the node runner", () => {
  it("node runner: passed, failed, skipped and nested tests are told apart", async () => {
    const cwd = folderWith({ "mixed.test.mjs": MIXED });
    const res = await failingTests(cwd, ["mixed.test.mjs"], undefined, 60_000, "node");
    expect(res.why).toBeUndefined();
    expect(res.passed).toBe(2);
    expect(res.failed.map((f) => f.title).sort()).toEqual(["child fails", "fails", "inner fails"]);
    expect(res.failed.every((f) => f.path === "mixed.test.mjs" && f.fullName === f.title)).toBe(true);
    expect(res.failed.find((f) => f.title === "fails")?.message).toContain("Expected values to be strictly equal");
    expect(res.failed.find((f) => f.title === "inner fails")?.message).toContain("inner boom");
  }, 90_000);

  it("node runner: a file that cannot be loaded is one failure", async () => {
    const cwd = folderWith({ "broken.test.mjs": `import "./missing-module.mjs";\n`, "fine.test.mjs": `import test from "node:test";\ntest("ok", () => {});\n` });
    const res = await failingTests(cwd, ["broken.test.mjs", "fine.test.mjs"], undefined, 60_000, "node");
    expect(res.passed).toBe(1);
    expect(res.failed).toHaveLength(1);
    expect(res.failed[0].path).toBe("broken.test.mjs");
    expect(res.failed[0].title).toContain("broken.test.mjs");
  }, 90_000);
});

describe("testRunner", () => {
  const nodeScript = JSON.stringify({ scripts: { test: "node --test tests/" } });

  it("finds vitest from the package.json", () => {
    const root = folderWith({ "package.json": JSON.stringify({ devDependencies: { vitest: "1" }, scripts: { test: "node --test" } }) });
    expect(testRunner(root, "")).toBe("vitest");
  });

  it("finds node --test in a script", () => {
    const root = folderWith({ "package.json": nodeScript, "app/package.json": JSON.stringify({ scripts: { test: "NODE_ENV=test node --import x --test" } }) });
    expect(testRunner(root, "")).toBe("node");
    expect(testRunner(root, "app")).toBe("node");
  });

  it("gives null for jest only, for a script that only mentions node, and for a folder without package.json", () => {
    const root = folderWith({
      "package.json": JSON.stringify({ devDependencies: { jest: "1" }, scripts: { test: "jest" } }),
      "tool/package.json": JSON.stringify({ scripts: { build: "node build.js && echo --test" } }),
      "plain/a.ts": "",
    });
    expect(testRunner(root, "")).toBeNull();
    expect(testRunner(root, "tool")).toBeNull();
    expect(testRunner(root, "plain")).toBeNull();
  });

  it("gives the forced runner for the root and for a folder with a package.json", () => {
    const root = folderWith({ "package.json": JSON.stringify({ scripts: { test: "jest" } }), "app/package.json": "{}", "plain/a.ts": "" });
    expect(testRunner(root, "", "node")).toBe("node");
    expect(testRunner(root, "app", "vitest")).toBe("vitest");
    expect(testRunner(root, "plain", "node")).toBeNull();
  });
});

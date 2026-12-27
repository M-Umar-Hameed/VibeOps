import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { extraTestPaths, packageDirs, relatedTestPaths } from "../src/forge/acceptance.js";

const made: string[] = [];
const withVitest = JSON.stringify({ devDependencies: { vitest: "1" } });

// A tracked folder with the given files, for the finders.
function repoWith(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "forge-packages-"));
  made.push(root);
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), text);
  }
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["add", "-A"], { cwd: root });
  return root;
}

const changed = (...paths: string[]) => paths.map((path) => ({ status: "M", path }));

afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

describe("packages of a change", () => {
  const root = () => repoWith({
    "package.json": withVitest,
    "src/a.ts": "",
    "app/package.json": withVitest,
    "app/src/b.ts": "",
    "plain/package.json": JSON.stringify({ dependencies: {} }),
    "plain/c.ts": "",
  });

  it("gives the root for a file in the root", () => {
    expect(packageDirs(root(), changed("src/a.ts"))).toEqual([""]);
  });

  it("gives the nested package for a file in it", () => {
    expect(packageDirs(root(), changed("app/src/b.ts"))).toEqual(["app"]);
  });

  it("gives both, each once", () => {
    expect(packageDirs(root(), changed("src/a.ts", "app/src/b.ts", "app/x.test.ts", "tests/t.test.ts"))).toEqual(["", "app"]);
  });

  it("counts a deleted file", () => {
    expect(packageDirs(root(), [{ status: "D", path: "app/gone.test.ts" }])).toEqual(["app"]);
  });

  it("gives a package without vitest to the folder above it", () => {
    expect(packageDirs(root(), changed("app/src/b.ts", "plain/c.ts"))).toEqual(["app", ""]);
    const bare = repoWith({ "package.json": "{}", "plain/package.json": "{}", "plain/c.ts": "" });
    expect(packageDirs(bare, changed("plain/c.ts"))).toEqual([]);
    expect(packageDirs(bare, changed("plain/c.ts"), "plain")).toEqual(["plain"]);
  });

  it("knows a package of a workspace by its own config", () => {
    const config = 'import { defineConfig } from "vitest/config";';
    const r = repoWith({ "package.json": withVitest, "packages/a/package.json": "{}", "packages/a/vite.config.ts": config, "packages/a/src/x.ts": "" });
    expect(packageDirs(r, changed("packages/a/src/x.ts"))).toEqual(["packages/a"]);
  });

  it("stands `first` first", () => {
    const r = root();
    expect(packageDirs(r, changed("src/a.ts", "app/src/b.ts"), "app")).toEqual(["app", ""]);
    expect(packageDirs(r, changed("app/src/b.ts"), "")).toEqual(["", "app"]);
  });

  it("takes the root as `first` without vitest there", () => {
    const r = repoWith({ "package.json": "{}", "app/package.json": withVitest, "app/b.ts": "" });
    expect(packageDirs(r, changed("app/b.ts"))).toEqual(["app"]);
    expect(packageDirs(r, changed("app/b.ts"), "")).toEqual(["", "app"]);
  });
});

describe("test files of a nested package", () => {
  const files = {
    "package.json": withVitest,
    "tests/top.test.ts": 'import { a } from "../src/a.js";\n',
    "src/a.ts": "",
    "app/package.json": withVitest,
    "app/tests/inner.test.ts": 'import { a } from "../../src/a.js";\n',
    "app/src/b.ts": "",
  };

  it("extraTestPaths leaves them out for the root and gives them for the package", () => {
    const r = repoWith(files);
    const diff = [{ status: "A", path: "tests/top.test.ts" }, { status: "A", path: "app/tests/inner.test.ts" }];
    expect(extraTestPaths(r, diff, "", "")).toEqual(["tests/top.test.ts"]);
    expect(extraTestPaths(r, diff, "", "app")).toEqual(["tests/inner.test.ts"]);
  });

  it("relatedTestPaths leaves them out for the root and gives them for the package", async () => {
    const r = repoWith({ ...files, "app/tests/inner.test.ts": 'import { b } from "../src/b.js";\nconst a = "src/a.ts";\n' });
    const diff = changed("src/a.ts", "app/src/b.ts");
    expect((await relatedTestPaths(r, diff, "", "")).paths).toEqual(["tests/top.test.ts"]);
    expect((await relatedTestPaths(r, diff, "", "app")).paths).toEqual(["tests/inner.test.ts"]);
  });
});

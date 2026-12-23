import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import { findRelatedTests, splitLanes } from "../scripts/forge-changed-tests.mjs";

let dir: string;

function write(rel: string, body: string) {
  const p = join(dir, rel);
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, body);
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "forge-changed-tests-"));
  write("src/a.ts", "export const a = 1;\n");
  write("tests/a.test.ts", 'import { a } from "../src/a";\nexport { a };\n');
  write("tests/unrelated.test.ts", "export const u = 2;\n");
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

test("related selection returns only the test that imports the changed src file", () => {
  expect(findRelatedTests(dir, ["src/a.ts"])).toEqual(["tests/a.test.ts"]);
});

test("related selection is capped at 40 files", () => {
  for (let i = 0; i < 41; i++) {
    write(`tests/cap${String(i).padStart(2, "0")}.test.ts`, 'import { a } from "../src/a";\nexport { a };\n');
  }
  expect(findRelatedTests(dir, ["src/a.ts"]).length).toBe(40);
});

test("lanes cover every file once and share the slow file", () => {
  const files = ["tests/a.test.ts", "tests/b.test.ts", "tests/c.test.ts", "tests/d.test.ts", "tests/e.test.ts"];
  const lanes = splitLanes(files, true, 4);
  expect(lanes).toHaveLength(4);
  expect(lanes.flat().sort()).toEqual(files);

  const slow = "tests/forge-runs.test.ts";
  const shared = splitLanes([slow, "tests/a.test.ts"], true, 4);
  expect(shared).toHaveLength(4);
  expect(shared.every((l) => l.includes(slow))).toBe(true);
  expect(shared.flat().filter((f) => f !== slow)).toEqual(["tests/a.test.ts"]);

  expect(splitLanes([slow, "tests/a.test.ts"], false, 4)).toEqual([[slow], ["tests/a.test.ts"]]);
  expect(splitLanes(["tests/a.test.ts"], true, 4)).toEqual([["tests/a.test.ts"]]);
});

test("a failed lane fails the check and prints last", () => {
  const repo = mkdtempSync(join(tmpdir(), "forge-changed-lanes-"));
  const git = (...a: string[]) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd: repo });
  try {
    mkdirSync(join(repo, "scripts"));
    mkdirSync(join(repo, "tests"));
    writeFileSync(join(repo, "scripts/test-lane.mjs"), 'console.log("ran", ...process.argv.slice(2)); process.exit(process.argv.includes("tests/a.test.ts") ? 3 : 0);\n');
    git("init", "-q", "-b", "master");
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    for (const f of ["a", "b", "c"]) writeFileSync(join(repo, `tests/${f}.test.ts`), "");
    const run = () => spawnSync(process.execPath, [resolve("scripts/forge-changed-tests.mjs"), "master"], { cwd: repo, encoding: "utf8" });

    const failed = run();
    expect(failed.status).toBe(1);
    expect(failed.stdout.trimEnd()).toMatch(/lane 1 of 3: FAILED \(exit 3\)\nran tests\/a\.test\.ts$/);
    expect(failed.stdout.match(/: passed/g)).toHaveLength(2);

    rmSync(join(repo, "tests/a.test.ts"));
    expect(run().status).toBe(0);
  } finally {
    rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("a failed lane runs once more with all its files, and only then decides", () => {
  const repo = mkdtempSync(join(tmpdir(), "forge-changed-rerun-"));
  const git = (...a: string[]) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd: repo });
  try {
    mkdirSync(join(repo, "scripts"));
    mkdirSync(join(repo, "tests"));
    // Prints a coloured vitest failure for a.test.ts as long as the file "times" has fewer lines than FAILS.
    writeFileSync(join(repo, "scripts/test-lane.mjs"), `
import { appendFileSync, readFileSync } from "node:fs";
const files = process.argv.slice(2);
appendFileSync("times", files.join(" ") + "\\n");
const runs = readFileSync("times", "utf8").split("\\n").filter((l) => l.includes("a.test.ts")).length;
if (files.includes("tests/a.test.ts") && runs <= Number(process.env.FAILS)) { console.log("\\x1b[31m FAIL \\x1b[39m |main|  tests/a.test.ts > slow one"); process.exit(1); }
`);
    git("init", "-q", "-b", "master");
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    for (const f of ["a", "b", "c", "d", "e", "f", "g"]) writeFileSync(join(repo, `tests/${f}.test.ts`), "");
    const run = (fails: string) => {
      rmSync(join(repo, "times"), { force: true });
      const r = spawnSync(process.execPath, [resolve("scripts/forge-changed-tests.mjs"), "master"], { cwd: repo, encoding: "utf8", env: { ...process.env, FAILS: fails } });
      return { ...r, last: readFileSync(join(repo, "times"), "utf8").trim().split("\n").pop(), lanes: readFileSync(join(repo, "times"), "utf8").trim().split("\n").length };
    };

    const once = run("1");
    expect(once.status).toBe(0);
    expect(once.last).toBe("tests/a.test.ts tests/g.test.ts");
    expect(once.lanes).toBe(7);
    expect(once.stdout).toMatch(/lane 1 failed in its first run:\n.*tests\/a\.test\.ts > slow one.*\n== and was run again:\n== server tests, lane 1 of 6: passed/);

    const twice = run("2");
    expect(twice.status).toBe(1);
    expect(twice.lanes).toBe(7);
  } finally {
    rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

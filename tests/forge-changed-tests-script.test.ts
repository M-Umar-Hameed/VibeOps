import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import { changedFiles, findRelatedTests } from "../scripts/forge-changed-tests.mjs";

let dir: string;

const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });

function write(rel: string, body: string) {
  const p = join(dir, rel);
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, body);
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "forge-changed-tests-"));
  git("init", "-q");
  git("config", "user.name", "test");
  git("config", "user.email", "test@example.invalid");
  write("src/a.ts", "export const a = 1;\n");
  write("tests/a.test.ts", 'import { a } from "../src/a";\nexport { a };\n');
  write("tests/unrelated.test.ts", "export const u = 2;\n");
  git("add", "-A");
  git("commit", "-q", "-m", "base");
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

test("related selection returns only the test that imports the changed src file", () => {
  expect(findRelatedTests(dir, ["src/a.ts"])).toEqual(["tests/a.test.ts"]);
});

test("changedFiles reports an edited src file and selection finds only its importer", () => {
  write("src/a.ts", "export const a = 2;\n");
  const changed = changedFiles("HEAD", dir);
  expect(changed).toEqual(["src/a.ts"]);
  expect(findRelatedTests(dir, changed)).toEqual(["tests/a.test.ts"]);
});

test("related selection is capped at 40 files", () => {
  for (let i = 0; i < 41; i++) {
    write(`tests/cap${String(i).padStart(2, "0")}.test.ts`, 'import { a } from "../src/a";\nexport { a };\n');
  }
  expect(findRelatedTests(dir, ["src/a.ts"]).length).toBe(40);
});

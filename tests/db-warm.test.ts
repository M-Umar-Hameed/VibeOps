import { afterEach, beforeEach, expect, test } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFilesOnce, warmDatabaseFiles } from "../src/db/warm.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "db-warm-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

test("sums sizes of files in base/1 and base/2/3", async () => {
  mkdirSync(join(dir, "base", "1"), { recursive: true });
  mkdirSync(join(dir, "base", "2", "3"), { recursive: true });
  writeFileSync(join(dir, "base", "1", "a"), Buffer.alloc(100));
  writeFileSync(join(dir, "base", "1", "b"), Buffer.alloc(250));
  writeFileSync(join(dir, "base", "2", "3", "c"), Buffer.alloc(1000));
  expect(await warmDatabaseFiles(dir, Number.MAX_SAFE_INTEGER)).toBe(1350);
});

test("returns 0 when free memory is too small", async () => {
  mkdirSync(join(dir, "base", "1"), { recursive: true });
  writeFileSync(join(dir, "base", "1", "a"), Buffer.alloc(100));
  expect(await warmDatabaseFiles(dir, 199)).toBe(0);
});

test("a vanished file does not matter", async () => {
  mkdirSync(join(dir, "base"), { recursive: true });
  const present = join(dir, "base", "present");
  const gone = join(dir, "base", "gone");
  writeFileSync(present, Buffer.alloc(10));
  await expect(
    readFilesOnce([
      { path: present, size: 10 },
      { path: gone, size: 10 },
    ]),
  ).resolves.toBeUndefined();
});

test("rejects when base is missing", async () => {
  await expect(warmDatabaseFiles(dir, Number.MAX_SAFE_INTEGER)).rejects.toThrow();
});

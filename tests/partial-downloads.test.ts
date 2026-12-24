import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { removeDeadDownloads } from "../src/knowledge/partial-downloads.js";

test("partial files of a process that is gone are deleted, the others stay", () => {
  const dir = mkdtempSync(join(tmpdir(), "partial-"));
  const onnx = join(dir, "rev", "onnx");
  mkdirSync(onnx, { recursive: true });
  const dead = spawnSync(process.execPath, ["-e", ""]).pid;
  const [gone, mine, whole] = [`m.onnx_data.tmp.${dead}.a1`, `m.onnx_data.tmp.${process.pid}.a2`, "m.onnx_data"].map((n) => join(onnx, n));
  for (const f of [gone, mine, whole]) writeFileSync(f, "x");
  removeDeadDownloads(dir);
  removeDeadDownloads(join(dir, "missing"));
  expect([gone, mine, whole].map((f) => existsSync(f))).toEqual([false, true, true]);
});

import { it, expect } from "vitest";
import { spawn } from "node:child_process";
import { treeOf } from "../src/relay/process-tree.js";
import { killTree } from "../src/relay/invoke.js";

it("finds children and grandchildren", () => {
  const table = [
    "   10     1",
    "   11    10",
    "   12    11",
    "   20     1",
    "   junk line",
    "   30    30",
    "",
  ].join("\n");
  expect(treeOf(table, 10)).toEqual([11, 12]);
});

it("a circle does not loop", () => {
  expect(treeOf("5 6\n6 5\n", 5)).toEqual([6]);
});

it.skipIf(process.platform === "win32")("ends a shell and its program", async () => {
  const child = spawn("sh", ["-c", "sleep 60 & echo $!; wait"], { stdio: ["ignore", "pipe", "ignore"] });
  const pid = await new Promise<number>((resolve) => {
    child.stdout.once("data", (d: Buffer) => resolve(Number(d.toString().trim())));
  });
  await killTree(child);
  const deadline = Date.now() + 2_000;
  let alive = true;
  while (alive && Date.now() < deadline) {
    try {
      process.kill(pid, 0);
      await new Promise((r) => setTimeout(r, 50));
    } catch {
      alive = false;
    }
  }
  expect(alive).toBe(false);
});

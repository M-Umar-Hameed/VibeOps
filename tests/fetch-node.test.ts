import { expect, test } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// A file under the old name is already there, so nothing is downloaded.
test.each([
  ["win-x64", "node.exe", "vibeops-server.exe"],
  ["linux-x64", "node", "vibeops-server"],
])("fetch-node names the %s program vibeops-server", (target, oldName, newName) => {
  const out = mkdtempSync(join(tmpdir(), "fetch-node-"));
  const dir = join(out, target);
  mkdirSync(dir);
  const run = () => spawnSync(process.execPath, [resolve("scripts/fetch-node.mjs"), "--target", target, "--out", out], { encoding: "utf8", timeout: 30_000 });
  try {
    writeFileSync(join(dir, oldName), "program");
    expect(run().status).toBe(0);
    expect(existsSync(join(dir, oldName))).toBe(false);
    expect(readFileSync(join(dir, newName), "utf8")).toBe("program");
    writeFileSync(join(dir, oldName), "left over");
    expect(run().status).toBe(0);
    expect(existsSync(join(dir, oldName))).toBe(false);
    expect(readFileSync(join(dir, newName), "utf8")).toBe("program");
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect } from "vitest";
import { runAgent } from "../src/relay/invoke.js";

// Stub program: records whether the firewall hook file exists during the run, then exits 0.
// Paths are absolute so the stub does not depend on its working directory.
function stubScript(bin: string, wd: string): string {
  const marker = join(bin, "seen.json");
  const hookFile = join(wd, ".agents", "hooks.json");
  const script = join(bin, "stub.mjs");
  writeFileSync(script,
    `import { existsSync, readFileSync, writeFileSync } from "node:fs";\n` +
    `const hook = existsSync(${JSON.stringify(hookFile)}) ? readFileSync(${JSON.stringify(hookFile)}, "utf8") : "";\n` +
    `writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ hook }));\n`);
  return script;
}

function setup() {
  const bin = mkdtempSync(join(tmpdir(), "agy-hook-bin-"));
  const wd = mkdtempSync(join(tmpdir(), "agy-hook-wd-"));
  return { bin, wd, marker: join(bin, "seen.json"), script: stubScript(bin, wd) };
}

describe("runAgent installs the agy firewall hook for every agy run", () => {
  it("every agy run gets the firewall hook", async () => {
    const { bin, wd, marker, script } = setup();
    // An executable named agy (agy.exe on win32) that runs the stub. A copy of node keeps the spawn portable.
    const agyPath = join(bin, process.platform === "win32" ? "agy.exe" : "agy");
    copyFileSync(process.execPath, agyPath);
    try {
      const res = await runAgent({ cmd: [agyPath, script], roles: ["work", "plan"] } as never, "p", wd);
      expect(res.ok).toBe(true);
      const seen = JSON.parse(readFileSync(marker, "utf8")) as { hook: string };
      expect(JSON.parse(seen.hook)).toHaveProperty("vibeops-firewall");
      expect(existsSync(join(wd, ".agents", "hooks.json"))).toBe(false);
      expect(existsSync(join(wd, ".forge", "agy-hook-backup.json"))).toBe(false);
    } finally {
      rmSync(bin, { recursive: true, force: true });
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it("a non-agy run gets no firewall hook", async () => {
    const { bin, wd, marker, script } = setup();
    try {
      const res = await runAgent({ cmd: [process.execPath, script], roles: ["work"] } as never, "p", wd);
      expect(res.ok).toBe(true);
      expect(JSON.parse(readFileSync(marker, "utf8"))).toEqual({ hook: "" });
      expect(existsSync(join(wd, ".agents", "hooks.json"))).toBe(false);
    } finally {
      rmSync(bin, { recursive: true, force: true });
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it("a hook install failure rejects before the agy stub runs", async () => {
    const { bin, wd, marker, script } = setup();
    const agyPath = join(bin, process.platform === "win32" ? "agy.exe" : "agy");
    copyFileSync(process.execPath, agyPath);
    // A file where the .agents folder must go makes the install throw.
    writeFileSync(join(wd, ".agents"), "not a folder");
    try {
      await expect(runAgent({ cmd: [agyPath, script], roles: ["work"] } as never, "p", wd)).rejects.toThrow();
      expect(existsSync(marker)).toBe(false);
    } finally {
      rmSync(bin, { recursive: true, force: true });
      rmSync(wd, { recursive: true, force: true });
    }
  });
});

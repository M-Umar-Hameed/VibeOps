import { describe, it, expect } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { runAgent } from "../src/relay/invoke.js";

const FAKE = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-agent.mjs");

// fd mode (logPath) merges stderr into the log; piped mode (no logPath) reads stderr separately.
// Both must report exitCode and a stderrTail; ok/output keep their old meaning.
const agent = { cmd: [process.execPath, FAKE], roles: ["plan"] } as never;

async function run(mode: string, withLog: boolean) {
  const wd = mkdtempSync(join(tmpdir(), "exit-info-"));
  process.env.FAKE_MODE = mode;
  try {
    return await runAgent(agent, "prompt", wd, undefined, undefined, withLog ? join(wd, "r.log") : undefined);
  } finally {
    rmSync(wd, { recursive: true, force: true });
  }
}

describe("runAgent reports exit code and stderr tail", () => {
  it("fd mode: failing agent gives exitCode 1 and stderrTail with its stderr", async () => {
    const res = await run("exit", true);
    expect(res.ok).toBe(false);
    expect(res.exitCode).toBe(1);
    expect(res.signal).toBeNull();
    expect(res.stderrTail).toContain("boom");
  });

  it("piped mode: failing agent gives exitCode 1 and stderrTail with its stderr", async () => {
    const res = await run("exit", false);
    expect(res.ok).toBe(false);
    expect(res.exitCode).toBe(1);
    expect(res.signal).toBeNull();
    expect(res.stderrTail).toContain("boom");
  });

  it("successful agent: exitCode 0, ok and output unchanged", async () => {
    const res = await run("plan", false);
    expect(res.ok).toBe(true);
    expect(res.exitCode).toBe(0);
    expect(res.output).toContain("do the thing");
  });
});

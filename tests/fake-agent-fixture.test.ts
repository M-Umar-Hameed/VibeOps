import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const FIXTURE = fileURLToPath(new URL("./fixtures/fake-agent.mjs", import.meta.url));

type Opts = { stdin?: "ignore" | "pipe"; write?: string; close?: boolean };

// Spawns the fixture in echo-prompt (or the given) mode and resolves on close.
// Kills the child after 8 s so a regression that blocks on stdin fails instead of hanging the suite.
function run(args: string[], mode: string, opts: Opts = {}): Promise<{ code: number | null; out: string; ms: number }> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [FIXTURE, ...args], {
      env: { ...process.env, FAKE_MODE: mode, FAKE_SCRIPT: "" },
      stdio: [opts.stdin ?? "pipe", "pipe", "pipe"],
    });
    let out = "";
    child.stdout?.on("data", (c) => { out += c; });
    const timer = setTimeout(() => child.kill(), 8000);
    if (opts.stdin !== "ignore") {
      if (opts.write !== undefined) child.stdin?.write(opts.write);
      if (opts.close) child.stdin?.end();
    }
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, out, ms: Date.now() - started });
    });
  });
}

describe("fake-agent fixture", () => {
  it("--model with stdin left open and silent exits within about 4 s", async () => {
    const res = await run(["--model"], "echo-prompt", { stdin: "pipe" });
    expect(res.code).toBe(0);
    expect(res.ms).toBeLessThan(5000);
    expect(res.out).toContain("PROMPT:--model");
  });

  it("--model with stdin written and closed echoes the stdin prompt", async () => {
    const res = await run(["--model"], "echo-prompt", { stdin: "pipe", write: "hello prompt", close: true });
    expect(res.code).toBe(0);
    expect(res.out).toContain("PROMPT:hello prompt");
  });

  it("--model with stdin ignored exits", async () => {
    const res = await run(["--model"], "echo-prompt", { stdin: "ignore" });
    expect(res.code).toBe(0);
    expect(res.out).toContain("PROMPT:--model");
  });

  it("echo-prompt does not append ACCEPTANCE-TEST to a plan prompt", async () => {
    const res = await run(["Write an implementation plan for the widget"], "echo-prompt", { stdin: "ignore" });
    expect(res.code).toBe(0);
    expect(res.out).toContain("Write an implementation plan for the widget");
    expect(res.out).not.toContain("ACCEPTANCE-TEST");
  });

  it("plan mode still carries the ACCEPTANCE-TEST line", async () => {
    const res = await run(["Write an implementation plan for the widget"], "plan", { stdin: "ignore" });
    expect(res.code).toBe(0);
    expect(res.out).toContain("ACCEPTANCE-TEST: none (fixture)");
  });
});

import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runChecks } from "../src/forge/checks.js";
import { runAgent } from "../src/relay/invoke.js";
import { turnEnv } from "../src/chat/agent.js";
import type { RelayAgent } from "../src/relay/config.js";

// A test that starts a real Claude or Codex once spent the owner's subscription unseen: 3,300 calls in one day.
const dir = mkdtempSync(join(tmpdir(), "no-logins-"));
writeFileSync(join(dir, "print.mjs"), 'console.log(`claude=${process.env.CLAUDE_CONFIG_DIR} codex=${process.env.CODEX_HOME}`);\n');
const print = `"${process.execPath}" print.mjs`;
const HIDDEN = /claude=.*no-login codex=.*no-login/;

// The person's own folders, as the server may have them in its environment.
beforeEach(() => { vi.stubEnv("CLAUDE_CONFIG_DIR", join(dir, "real")); vi.stubEnv("CODEX_HOME", join(dir, "real")); });
afterEach(() => vi.unstubAllEnvs());

test("checks find no login of Claude and Codex", async () => {
  const [r] = await runChecks([print], dir, 60_000);
  expect(r.tail).toMatch(HIDDEN);
});

test("a worker's commands find none either, but the worker keeps its own", async () => {
  const run = (over: Partial<RelayAgent>) => runAgent({ cmd: [process.execPath, "print.mjs"], roles: ["work"], write: true, ...over } as RelayAgent, "go", dir);
  expect((await run({})).output).toMatch(HIDDEN);
  expect((await run({ env: { CODEX_HOME: join(dir, "account") } })).output).toMatch(/claude=.*no-login codex=.*account/);
  expect((await run({ write: false })).output).toMatch(/claude=.*real codex=.*real/);
});

test("commands of a local or API model in the chat find none; Claude's own turn does", () => {
  expect(turnEnv(dir, false).CLAUDE_CONFIG_DIR).toMatch(/no-login$/);
  expect(turnEnv(dir, true).CLAUDE_CONFIG_DIR).toMatch(/real$/);
});

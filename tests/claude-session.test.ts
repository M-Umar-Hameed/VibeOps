import { appendFileSync, copyFileSync, linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { claudeProjectDirName, followSession } from "../src/relay/claude-session.js";
import { runAgent } from "../src/relay/invoke.js";

const made: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "claude-session-"));
  made.push(d);
  return d;
}
afterEach(() => {
  for (const d of made.splice(0)) {
    try { rmSync(d, { recursive: true, force: true }); } catch { /* exe may still be locked on Windows */ }
  }
});

function entry(id: string, content: unknown[], usage?: Record<string, number>, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ type: "assistant", ...extra, message: { id, content, usage } }) + "\n";
}
const text = (t: string) => ({ type: "text", text: t });
const tool = (name: string, input: Record<string, unknown>) => ({ type: "tool_use", name, input });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 300 && !cond(); i++) await sleep(20);
}

it("prints steps with targets and MCP names, and drops the last answer", () => {
  const dir = tmp();
  const cwd = join(tmp(), "proj");
  const outside = join(tmp(), "b.ts");
  const lines: string[] = [];
  const s = followSession({ dir, cwd, onLine: (l) => lines.push(l) });
  writeFileSync(join(dir, "s.jsonl"), [
    entry("m1", [{ type: "thinking", thinking: "secret" }, text("Let me look\nat it"), tool("Read", { file_path: join(cwd, "src", "a.ts") })]),
    entry("m2", [tool("mcp__vibeops__search_knowledge", { query: "login bug" })]),
    entry("m3", [tool("Bash", { command: "npm test\nmore" }), tool("Read", { file_path: outside })]),
    entry("m4", [tool("TodoWrite", { todos: [] })]),
    entry("m5", [text("final answer")]),
  ].join(""));
  expect(s.stop()).toBeUndefined();
  expect(lines).toEqual([
    "Let me look at it",
    "> Read src/a.ts",
    "> search_knowledge login bug",
    "> Bash npm test...",
    `> Read ${outside}`,
    "> TodoWrite",
  ]);
});

it("clips long texts and long targets", () => {
  const dir = tmp();
  const lines: string[] = [];
  const s = followSession({ dir, cwd: tmp(), onLine: (l) => lines.push(l) });
  writeFileSync(join(dir, "s.jsonl"), [
    entry("m1", [text("a".repeat(400)), tool("Bash", { command: "y".repeat(200) })]),
    entry("m2", [text("end")]),
  ].join(""));
  s.stop();
  expect(lines).toEqual(["a".repeat(300) + "...", "> Bash " + "y".repeat(160) + "..."]);
});

it("helper lines are indented and their texts are not shown", () => {
  const dir = tmp();
  const lines: string[] = [];
  const s = followSession({ dir, cwd: tmp(), onLine: (l) => lines.push(l) });
  writeFileSync(join(dir, "s.jsonl"), [
    entry("m1", [text("delegating"), tool("Task", { description: "scan", prompt: "look" })]),
    entry("h1", [text("helper text"), tool("Grep", { path: "src", pattern: "foo" })], undefined, { isSidechain: true }),
    entry("m2", [text("done")]),
  ].join(""));
  s.stop();
  expect(lines).toEqual(["delegating", "> Task scan", "  > Grep foo"]);
});

it("skips the older files, reads a line split inside a character, and skips a broken line", async () => {
  const dir = tmp();
  writeFileSync(join(dir, "old.jsonl"), entry("m0", [tool("Read", { file_path: "old.ts" })]));
  const lines: string[] = [];
  const s = followSession({ dir, cwd: dir, onLine: (l) => lines.push(l), pollMs: 10 });
  const full = Buffer.from(entry("m1", [tool("Read", { file_path: "\u00e4.txt" })]));
  const cut = full.indexOf(Buffer.from("\u00e4")) + 1;
  writeFileSync(join(dir, "new.jsonl"), Buffer.concat([Buffer.from("{broken\n"), full.subarray(0, cut)]));
  await sleep(100);
  expect(lines).toEqual([]);
  appendFileSync(join(dir, "new.jsonl"), full.subarray(cut));
  await until(() => lines.length > 0);
  expect(s.stop()).toBeUndefined();
  expect(lines).toEqual(["> Read \u00e4.txt"]);
});

it("a missing folder does no harm", () => {
  const s = followSession({ dir: join(tmp(), "missing"), cwd: tmp(), onLine: () => { throw new Error("unexpected"); } });
  expect(s.stop()).toBeUndefined();
});

it("tokens: a message id counts once with its last usage, sidechain lines included", () => {
  const dir = tmp();
  const s = followSession({ dir, cwd: tmp(), onLine: () => {} });
  writeFileSync(join(dir, "s.jsonl"), [
    entry("m1", [text("a")], { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }),
    entry("m1", [tool("Read", { file_path: "a" })], { input_tokens: 4, output_tokens: 2, cache_creation_input_tokens: 0, cache_read_input_tokens: 10 }),
    entry("m2", [text("b")], { input_tokens: 3, output_tokens: 0, cache_creation_input_tokens: 100, cache_read_input_tokens: 1000 }),
    entry("h1", [tool("Grep", { pattern: "x" })], { input_tokens: 5, output_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }, { isSidechain: true }),
  ].join(""));
  expect(s.stop()).toEqual({ tokens: 16 + 1103 + 10 });
  expect(s.stop()).toEqual({ tokens: 1129 });
});

// Pretend claude: writes two steps and a last answer to its session file, waits, then prints the answer.
const PROGRAM = `
import { appendFileSync } from "node:fs";
import { join } from "node:path";
const file = process.env.FAKE_SESSION;
const usage = { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
const entry = (id, content, u) => appendFileSync(file, JSON.stringify({ type: "assistant", message: { id, content, usage: u } }) + "\\n");
entry("m1", [{ type: "text", text: "Checking" }, { type: "tool_use", name: "Read", input: { file_path: join(process.env.FAKE_WORK, "src", "a.ts") } }], usage);
entry("m2", [{ type: "tool_use", name: "Bash", input: { command: "npm test" } }], { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 100, cache_read_input_tokens: 1000 });
entry("m3", [{ type: "text", text: "final answer" }], usage);
await new Promise((r) => setTimeout(r, 2500));
process.stdout.write(process.env.FAKE_EXACT
  ? JSON.stringify({ type: "result", result: "ANSWER", usage: { input_tokens: 7, output_tokens: 4, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }, total_cost_usd: 0.25 }) + "\\n"
  : "ANSWER\\n");
`;

function fakeClaude(): { bin: string; script: string } {
  const dir = tmp();
  const bin = join(dir, process.platform === "win32" ? "claude.exe" : "claude");
  try { linkSync(process.execPath, bin); } catch { copyFileSync(process.execPath, bin); }
  const script = join(dir, "program.mjs");
  writeFileSync(script, PROGRAM);
  return { bin, script };
}

function sessionSetup(work: string): { configDir: string; session: string } {
  const configDir = tmp();
  const sessionDir = join(configDir, "projects", claudeProjectDirName(work));
  mkdirSync(sessionDir, { recursive: true });
  return { configDir, session: join(sessionDir, "s.jsonl") };
}

it("runAgent: steps reach onData before the program ends, output is the answer, usage is the session sum", async () => {
  const { bin, script } = fakeClaude();
  const work = tmp();
  const { configDir, session } = sessionSetup(work);
  const chunks: string[] = [];
  const res = await runAgent(
    { cmd: [bin, script], roles: ["work"], timeoutMs: 30_000, env: { CLAUDE_CONFIG_DIR: configDir, FAKE_SESSION: session, FAKE_WORK: work } },
    "go", work, (c) => chunks.push(c),
  );
  expect(res.ok).toBe(true);
  expect(res.output.trim()).toBe("ANSWER");
  const at = (s: string) => chunks.findIndex((c) => c.includes(s));
  expect(at("> Bash npm test")).toBeGreaterThanOrEqual(0);
  expect(at("> Bash npm test")).toBeLessThan(at("ANSWER"));
  expect(chunks.join("")).not.toContain("final answer");
  expect(res.usage).toEqual({ tokens: 1119, cost: 0 });
}, 30_000);

it("runAgent: with usage exact the numbers of the JSON win", async () => {
  const { bin, script } = fakeClaude();
  const work = tmp();
  const { configDir, session } = sessionSetup(work);
  const res = await runAgent(
    { cmd: [bin, script], roles: ["work"], timeoutMs: 30_000, usage: "exact", env: { CLAUDE_CONFIG_DIR: configDir, FAKE_SESSION: session, FAKE_WORK: work, FAKE_EXACT: "1" } },
    "go", work,
  );
  expect(res.ok).toBe(true);
  expect(res.output.trim()).toBe("ANSWER");
  expect(res.usage).toEqual({ tokens: 11, cost: 250000 });
}, 30_000);

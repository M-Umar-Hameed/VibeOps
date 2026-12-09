import { expect, test } from "vitest";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeClaudeCodeSource } from "../src/ingest/sessions/claude-code.js";

test("transcript reader keeps user/assistant text, strips tool noise, windows by mtime", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ccode-"));
  const proj = join(dir, "D--Some-Proj");
  mkdirSync(proj);
  const lines = [
    JSON.stringify({ type: "queue-operation", operation: "x" }),
    JSON.stringify({ type: "user", message: { role: "user", content: "fix the login bug" } }),
    JSON.stringify({ type: "assistant", message: { role: "assistant", content: [
      { type: "thinking", thinking: "secret reasoning" },
      { type: "text", text: "The bug is in auth.ts line 5" },
      { type: "tool_use", name: "Bash", input: { command: "cat /etc/passwd" } },
    ] } }),
    JSON.stringify({ type: "user", message: { role: "user", content: [
      { type: "tool_result", content: "root:x:0:0" },
      { type: "text", text: "thanks, also check signup" },
    ] } }),
    "not json at all",
  ].join("\n");
  writeFileSync(join(proj, "session-1.jsonl"), lines);

  const src = makeClaudeCodeSource(dir);
  const docs = await src.listSessionDocs(30);
  expect(docs).toHaveLength(1);
  const t = docs[0].text;
  expect(t).toContain("fix the login bug");
  expect(t).toContain("auth.ts line 5");
  expect(t).toContain("also check signup");
  expect(t).not.toContain("secret reasoning");
  expect(t).not.toContain("/etc/passwd");
  expect(t).not.toContain("root:x:0:0");
  expect(docs[0].ref).toBe("session-1");
  rmSync(dir, { recursive: true, force: true });
});

test("transcript reader skips sessions answered by a proxied local model", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ccode-"));
  const proj = join(dir, "D--Some-Proj");
  mkdirSync(proj);
  const session = (model: string) => [
    JSON.stringify({ type: "user", message: { role: "user", content: "fix the purchase bug" } }),
    JSON.stringify({ message: { role: "assistant", model, content: [{ type: "text", text: `answer from ${model}` }] }, type: "assistant" }),
  ].join("\n");
  writeFileSync(join(proj, "local.jsonl"), session("qwen3:30b"));
  writeFileSync(join(proj, "claude.jsonl"), session("claude-opus-5-5"));
  const docs = await makeClaudeCodeSource(dir).listSessionDocs(30);
  expect(docs.map((d) => d.text)).toEqual([expect.stringContaining("answer from claude-opus-5-5")]);
  rmSync(dir, { recursive: true, force: true });
});

test("transcript reader drops system-reminder blocks and tool-result payloads", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ccode-rem-"));
  const proj = join(dir, "D--Some-Proj");
  mkdirSync(proj);
  const lines = [
    JSON.stringify({ type: "user", message: { role: "user", content: "before <system-reminder>CHROME-BOILERPLATE</system-reminder> after" } }),
    JSON.stringify({ type: "user", message: { role: "user", content: [
      { type: "text", text: "<system-reminder>ONLY-REMINDER</system-reminder>" },
      { type: "tool_result", content: "TOOL-PAYLOAD" },
    ] } }),
    JSON.stringify({ type: "assistant", message: { role: "assistant", content: [
      { type: "text", text: "real answer" },
    ] } }),
    JSON.stringify({ type: "user", message: { role: "user", content: "keep <system-reminder>UNTERMINATED-REMINDER" } }),
  ].join("\n");
  writeFileSync(join(proj, "session-rem.jsonl"), lines);

  const src = makeClaudeCodeSource(dir);
  const docs = await src.listSessionDocs(30);
  expect(docs).toHaveLength(1);
  const t = docs[0].text;
  expect(t).toContain("before");
  expect(t).toContain("after");
  expect(t).toContain("real answer");
  expect(t).toContain("keep");
  expect(t).not.toContain("CHROME-BOILERPLATE");
  expect(t).not.toContain("ONLY-REMINDER");
  expect(t).not.toContain("TOOL-PAYLOAD");
  expect(t).not.toContain("UNTERMINATED-REMINDER");

  rmSync(dir, { recursive: true, force: true });
});

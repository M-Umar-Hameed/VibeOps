import { expect, test } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeAntigravitySource } from "../src/ingest/sessions/antigravity.js";

test("antigravity reader ingests markdown artifacts from brain and conversations", async () => {
  const root = mkdtempSync(join(tmpdir(), "antigravity-"));
  const conv = join(root, "brain", "conv-123");
  mkdirSync(conv, { recursive: true });
  writeFileSync(join(conv, "plan.md"), "# Task plan\nRefactor the auth module.");
  mkdirSync(join(root, "conversations"), { recursive: true });
  writeFileSync(join(root, "conversations", "notes.txt"), "walkthrough text");
  writeFileSync(join(conv, "binary.png"), Buffer.from([0x89, 0x50]));

  const oldFile = join(conv, "stale.md");
  writeFileSync(oldFile, "ancient artifact");
  const old = new Date(Date.now() - 90 * 24 * 3600 * 1000);
  utimesSync(oldFile, old, old);

  const docs = await makeAntigravitySource([root], { resolveProject: async () => null }).listSessionDocs(30);
  const refs = docs.map((d) => d.ref).sort();
  expect(refs).toEqual(["brain/conv-123/plan.md", "conversations/notes.txt"].sort());
  expect(docs.find((d) => d.ref.endsWith("plan.md"))!.text).toContain("Refactor the auth module.");
});

test("antigravity reader is silently empty for missing or empty dirs", async () => {
  const none = { resolveProject: async () => null };
  expect(await makeAntigravitySource([join(tmpdir(), "nope-ag")], none).listSessionDocs(30)).toEqual([]);
  const root = mkdtempSync(join(tmpdir(), "antigravity-empty-"));
  mkdirSync(join(root, "brain"), { recursive: true });
  mkdirSync(join(root, "conversations"), { recursive: true });
  expect(await makeAntigravitySource([root], none).listSessionDocs(30)).toEqual([]);
});

test("antigravity reader sets projectId on brain docs from the conversation resolver", async () => {
  const root = mkdtempSync(join(tmpdir(), "antigravity-proj-"));
  const conv = join(root, "brain", "conv-456");
  mkdirSync(join(conv, ".system_generated", "logs"), { recursive: true });
  writeFileSync(join(conv, "plan.md"), "# Plan\nDo the thing.");
  writeFileSync(
    join(conv, ".system_generated", "logs", "transcript.jsonl"),
    JSON.stringify({ type: "USER_INPUT", content: "hello" }) + "\n",
  );
  mkdirSync(join(root, "conversations"), { recursive: true });
  writeFileSync(join(root, "conversations", "notes.txt"), "walkthrough text");

  const seen: string[] = [];
  const docs = await makeAntigravitySource([root], {
    resolveProject: async (d) => { seen.push(d); return "proj-x"; },
  }).listSessionDocs(30);
  const brain = docs.filter((d) => d.ref.startsWith("brain/"));
  expect(brain.length).toBe(2);
  for (const d of brain) expect(d.projectId).toBe("proj-x");
  expect(seen.every((d) => d === conv)).toBe(true);
  expect(docs.find((d) => d.ref.endsWith("notes.txt"))!.projectId).toBeUndefined();
});

test("a step without text, which only calls tools, leaves nothing in the transcript", async () => {
  const root = mkdtempSync(join(tmpdir(), "antigravity-steps-"));
  const logs = join(root, "brain", "conv-9", ".system_generated", "logs");
  mkdirSync(logs, { recursive: true });
  writeFileSync(join(logs, "transcript.jsonl"), [
    { type: "USER_INPUT", content: "hello" },
    { type: "PLANNER_RESPONSE", tool_calls: [{ name: "view_file" }] },
    { type: "PLANNER_RESPONSE", content: "  " },
    { type: "PLANNER_RESPONSE", content: "done" },
    { type: "USER_INPUT" },
  ].map((s) => JSON.stringify(s)).join("\n"));
  const [doc] = await makeAntigravitySource([root], { resolveProject: async () => null }).listSessionDocs(30);
  expect(doc.text).toBe("### User\nhello\n\n### Antigravity\ndone");
});

// Counts how often the event loop comes round while p runs.
async function turnsDuring(p: () => Promise<unknown>): Promise<number> {
  let turns = 0, on = true;
  const tick = () => { if (on) { turns++; setImmediate(tick); } };
  setImmediate(tick);
  await p();
  on = false;
  return turns;
}

test("the server can answer between two folders of the walk", async () => {
  const root = mkdtempSync(join(tmpdir(), "antigravity-"));
  for (let i = 0; i < 30; i++) {
    mkdirSync(join(root, "brain", `conv-${i}`, "sub"), { recursive: true });
    writeFileSync(join(root, "brain", `conv-${i}`, "sub", "plan.md"), `plan ${i}`);
  }
  const src = makeAntigravitySource([root], { resolveProject: async () => null });
  expect(await turnsDuring(async () => expect(await src.listSessionDocs(30)).toHaveLength(30))).toBeGreaterThanOrEqual(60);
});

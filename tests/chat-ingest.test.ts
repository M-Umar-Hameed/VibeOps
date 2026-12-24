import { expect, test, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { and, DrizzleQueryError, eq } from "drizzle-orm";
import * as store from "../src/chat/store.js";
import { setChatAgent, runTurn, chatIdle } from "../src/chat/turns.js";
import { searchKnowledge } from "../src/services/knowledge.js";
import { createActor } from "../src/services/actors.js";
import { FakeEmbedder } from "../src/knowledge/embedder.js";
import { db } from "../src/db/client.js";
import { embeddings } from "../src/db/schema.js";

process.env.EMBED_PROVIDER = "fake";

function uniq(p: string) { return `${p}-${Date.now()}-${Math.random().toString(36).slice(2)}`; }

async function chunkCount(ref: string) {
  const rows = await db.select({ id: embeddings.id }).from(embeddings)
    .where(and(eq(embeddings.sourceKind, "chat"), eq(embeddings.sourceRef, ref)));
  return rows.length;
}

test("completed turn ingests transcript; second turn re-ingests without duplicating", async () => {
  process.env.EMBED_PROVIDER = "fake";
  const { actor } = await createActor({ name: uniq("chat-ingest"), kind: "human" });
  const marker = uniq("MARKER");
  const sess = await store.createSession("ingest test"); // project-less => global ref = sess.id

  setChatAgent(async (params) => {
    params.onData?.("x");
    return { ok: true, text: `assistant reply ${marker}`, sessionId: "sdk-1" };
  });

  await runTurn(actor, sess.id, `user asks ${marker}`);
  await chatIdle(sess.id);

  // Root cause of the under-load flake: the fake embedder hashes chunk text, so a
  // bare `marker` query embeds to a vector at RANDOM cosine distance from the stored
  // transcript chunk. The self-match only reaches the ANN candidate pool while the
  // shared `embeddings` table is near-empty. Under full-suite parallel load, other
  // files' dim=1024 rows fill this unscoped global search (no projectId => no scope
  // filter) and evict it from top-k (mechanism per tests/global-setup.ts:6-10).
  // Query the EXACT indexed chunk text: identical vector => cosine distance 0 =>
  // ranks first regardless of how many foreign rows accumulate. No secrets here, so
  // the stored redacted content equals the embedded input.
  const [chunk] = await db.select({ content: embeddings.content }).from(embeddings)
    .where(and(eq(embeddings.sourceKind, "chat"), eq(embeddings.sourceRef, sess.id), eq(embeddings.chunkIndex, 0)));
  const hits1 = await searchKnowledge(chunk.content, { limit: 20 });
  expect(hits1.some((h) => h.sourceRef === sess.id && h.sourceKind === "chat")).toBe(true);
  const c1 = await chunkCount(sess.id);
  expect(c1).toBeGreaterThan(0);

  await runTurn(actor, sess.id, `second ${marker}`);
  await chatIdle(sess.id);
  const c2 = await chunkCount(sess.id);
  // 4 messages now vs 2 before; a short transcript stays 1 chunk. Assert the ref
  // was REPLACED (single logical doc), not appended: no orphan chunks from turn 1.
  expect(c2).toBeGreaterThan(0);
  const distinctHashes = await db.selectDistinct({ h: embeddings.contentHash }).from(embeddings)
    .where(and(eq(embeddings.sourceKind, "chat"), eq(embeddings.sourceRef, sess.id)));
  expect(distinctHashes.length).toBe(1); // one hash => one live version, prior chunks deleted
});

test("a failed transcript write logs the database's reason, not the chat", async () => {
  const { actor } = await createActor({ name: uniq("chat-ingest-fail"), kind: "human" });
  const sess = await store.createSession("ingest failure test");
  setChatAgent(async () => ({ ok: true, text: "private answer", sessionId: "sdk-1" }));
  const embed = vi.spyOn(FakeEmbedder.prototype, "embed").mockImplementation(async (texts) => texts.map(() => [1, 2, 3]));
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    await runTurn(actor, sess.id, "private question");
    await chatIdle(sess.id);
    expect(warn.mock.calls).toContainEqual([`chat transcript ingest failed for ${sess.id}: expected 1024 dimensions, not 3`]);
  } finally {
    embed.mockRestore();
    warn.mockRestore();
  }
});

test("an answer with a zero byte is saved", async () => {
  const { actor } = await createActor({ name: uniq("chat-zero"), kind: "human" });
  const sess = await store.createSession("zero byte test");
  setChatAgent(async () => ({ ok: true, text: "tool output a\0b", sessionId: "sdk-1" }));
  await runTurn(actor, sess.id, "question");
  await chatIdle(sess.id);
  expect((await store.getMessages(sess.id)).map((m) => m.body)).toEqual(["question", "tool output a b"]);
});

test("an answer in UTF-16 is saved as text, and its key is masked in the index", async () => {
  const { actor } = await createActor({ name: uniq("chat-utf16"), kind: "human" });
  const sess = await store.createSession("utf-16 test");
  const key = ["sk", "abcdefghij0123456789"].join("-");
  // What a Windows tool such as wsl.exe prints, read as UTF-8.
  setChatAgent(async () => ({ ok: true, text: Buffer.from(`key ${key} end`, "utf16le").toString(), sessionId: "sdk-1" }));
  await runTurn(actor, sess.id, "question");
  await chatIdle(sess.id);
  expect((await store.getMessages(sess.id))[1].body.trim()).toBe(`key ${key} end`);
  const [row] = await db.select({ content: embeddings.content }).from(embeddings)
    .where(and(eq(embeddings.sourceKind, "chat"), eq(embeddings.sourceRef, sess.id)));
  expect(row.content).toContain("key [redacted] end");
});

test("an answer whose tool call holds a zero byte is saved", async () => {
  const sess = await store.createSession("zero byte in a tool call");
  const call = (query: string) => [{ name: "knowledge_search", input: { query }, summary: "0 hit(s)" }];
  const row = await store.appendMessage({ sessionId: sess.id, role: "assistant", body: "answer", toolCalls: call("PATH\0HOME") });
  expect(row.toolCalls).toEqual(call("PATH HOME"));
});

test("a turn that fails in the database shows the reason, not the query", async () => {
  const { actor } = await createActor({ name: uniq("chat-query"), kind: "human" });
  const sess = await store.createSession("failed query test");
  setChatAgent(async () => { throw new DrizzleQueryError("select $1", ["private text"], new Error("disk full")); });
  await runTurn(actor, sess.id, "question");
  await chatIdle(sess.id);
  const msgs = await store.getMessages(sess.id);
  expect(msgs.map((m) => m.body)).toEqual(["question", ""]);
  expect(msgs[1].meta).toMatchObject({ status: "failed", error: "turn failed: disk full" });
});

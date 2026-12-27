import { expect, test, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ingestSessions, ingestSessionsSerialized } from "../src/ingest/sessions/ingest.js";
import { makeClaudeCodeSource } from "../src/ingest/sessions/claude-code.js";
import { noZeroBytes, searchKnowledge, upsertSourceDocsBatched } from "../src/services/knowledge.js";
import { redactSecrets } from "../src/forge/redact.js";
import { FakeEmbedder } from "../src/knowledge/embedder.js";
import type { SessionSource } from "../src/ingest/sessions/source.js";

const emb = new FakeEmbedder(1024);

test("the notes about the size of a picture are no words of the person", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ccode-img-"));
  const proj = join(dir, "D--Some-Proj");
  mkdirSync(proj);
  const note = "[Image: original 375x3384, displayed at 285x2576. Multiply coordinates by 1.32 to map to original image.]";
  writeFileSync(join(proj, "pic.jsonl"), JSON.stringify({ type: "user", message: { role: "user", content: `${note}\nMake the button blue` } }));
  writeFileSync(join(proj, "logo.jsonl"), JSON.stringify({ type: "user", message: { role: "user", content: "[Image of the logo]" } }));
  try {
    const docs = await makeClaudeCodeSource(dir, undefined, { resolveProject: async () => null }).listSessionDocs(30);
    expect(docs.find((d) => d.ref === "pic")!.text).toBe("Make the button blue");
    expect(docs.find((d) => d.ref === "logo")!.text).toBe("[Image of the logo]");
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("ingest is hash-gated and retrievable; failures isolated", async () => {
  const uniq = `sess-${Date.now()}-${Math.round(performance.now() * 1000)}`;
  const doc = { ref: `fake#${uniq}`, text: `decided to use pglite ${uniq}`, hash: `h-${uniq}` };
  const good: SessionSource = { source: "fake", listSessionDocs: async () => [doc] };
  const bad: SessionSource = { source: "boom", listSessionDocs: async () => { throw new Error("down"); } };

  const r1 = await ingestSessions([good, bad], emb, 30);
  expect(r1.fake.indexed).toBe(1);
  expect(r1.boom.failed).toBe(1);

  const r2 = await ingestSessions([good], emb, 30); // unchanged hash -> skipped
  expect(r2.fake.skipped).toBe(1);
  expect(r2.fake.indexed).toBe(0);

  const hits = await searchKnowledge(doc.text, { limit: 20 }, emb);
  expect(hits.some((h) => h.sourceRef === doc.ref && h.sourceKind === "session")).toBe(true);
});

test("serialized ingest skips when one is already running (no double-ingest)", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let calls = 0;
  const slow: SessionSource = { source: "slow", listSessionDocs: async () => { calls++; await gate; return []; } };
  const a = ingestSessionsSerialized([slow], emb, 1);
  await vi.waitFor(() => expect(calls).toBe(1));
  const b = await ingestSessionsSerialized([slow], emb, 1);
  expect(b).toBeNull();
  expect(calls).toBe(1);
  release();
  await a;
});

test("projectId is passed through to embeddings", async () => {
  const { createActor } = await import("../src/services/actors.js");
  const { createProject } = await import("../src/services/projects.js");
  const { db } = await import("../src/db/client.js");
  const { embeddings } = await import("../src/db/schema.js");
  const { eq } = await import("drizzle-orm");

  const uniq = `sess-proj-${Date.now()}-${Math.round(performance.now() * 1000)}`;
  const { actor } = await createActor({ name: uniq, kind: "human", role: "member" });
  const project = await createProject({ key: randomUUID().replace(/-/g, "").slice(0, 8), name: "Test Project" });

  const doc = { ref: `fake#${uniq}`, text: `proj session ${uniq}`, hash: `h-${uniq}`, projectId: project.id };
  const src: SessionSource = { source: "fake", listSessionDocs: async () => [doc] };

  await ingestSessions([src], emb, 30);

  const rows = await db.select().from(embeddings).where(eq(embeddings.sourceRef, doc.ref));
  expect(rows.length).toBeGreaterThan(0);
  expect(rows[0].projectId).toBe(project.id);
});

test("batching: 64 unique one-chunk docs produce 2 embed calls of 32 each", async () => {
  const { db } = await import("../src/db/client.js");
  const { embeddings } = await import("../src/db/schema.js");
  const { inArray } = await import("drizzle-orm");

  const embedCallLengths: number[] = [];
  const countingEmb: FakeEmbedder = Object.assign(Object.create(FakeEmbedder.prototype), {
    ...new FakeEmbedder(1024),
    async embed(texts: string[]) {
      embedCallLengths.push(texts.length);
      return FakeEmbedder.prototype.embed.call(this, texts);
    },
  });

  const runId = `${Date.now()}-${randomUUID()}`;
  const docs = Array.from({ length: 64 }, (_, i) => ({
    ref: `batch-${runId}-${i}`,
    text: `chunk ${runId} ${i}`,
    hash: `h-${runId}-${i}`,
  }));
  const src: SessionSource = { source: "batch", listSessionDocs: async () => docs };

  await ingestSessions([src], countingEmb, 30);

  expect(embedCallLengths).toEqual([32, 32]);
  const rows = await db.select({ id: embeddings.id }).from(embeddings).where(inArray(embeddings.sourceRef, docs.map((d) => d.ref)));
  expect(rows.length).toBe(64);
});

test("upsertSourceDocsBatched: mid-batch write failure isolates error and subsequent docs keep their vectors", async () => {
  const { db } = await import("../src/db/client.js");
  const { embeddings } = await import("../src/db/schema.js");
  const { eq, sql: dsql } = await import("drizzle-orm");

  const runId = `midfail-${Date.now()}-${randomUUID()}`;
  const doc0 = { ref: `ref0-${runId}`, text: `unique content zero ${runId}` };
  const doc1 = { ref: `ref1-${runId}`, text: `unique content one ${runId}`, projectId: "invalid-uuid" };
  const doc2 = { ref: `ref2-${runId}`, text: `unique content two ${runId}` };

  const results = await upsertSourceDocsBatched("session", [doc0, doc1, doc2], emb, 10);

  expect(results.length).toBe(3);
  expect(results[0]).toEqual({ ref: doc0.ref, ok: true });
  expect(results[1].ref).toBe(doc1.ref);
  expect(results[1].ok).toBe(false);
  expect(results[1].error).toBe('invalid input syntax for type uuid: "invalid-uuid"');
  expect(results[2]).toEqual({ ref: doc2.ref, ok: true });

  // doc1 failed to write: no rows in DB
  const rows1 = await db.select().from(embeddings).where(eq(embeddings.sourceRef, doc1.ref));
  expect(rows1.length).toBe(0);

  // doc2 succeeded and preserved its own vector (not doc1's vector)
  const rows2 = await db.select({
    content: embeddings.content,
    embedding: dsql<string>`${embeddings.embedding}::text`,
  }).from(embeddings).where(eq(embeddings.sourceRef, doc2.ref));
  expect(rows2.length).toBe(1);

  const raw = rows2[0].embedding.trim();
  const savedVec: number[] = JSON.parse(raw.startsWith("[") ? raw : `[${raw}]`);
  const [expectedVec2] = await emb.embed([doc2.text]);
  const [wrongVec1] = await emb.embed([doc1.text]);

  expect(savedVec.length).toBe(1024);
  for (let i = 0; i < 10; i++) {
    expect(savedVec[i]).toBeCloseTo(expectedVec2[i], 3);
  }
  // Verify it did not receive doc1's vector
  const diffFromWrong = Math.abs(savedVec[0] - wrongVec1[0]);
  expect(diffFromWrong).toBeGreaterThan(0.001);
});


test("per-source progress reports listing, checking and embedding with done/total counts", async () => {
  const uniq = `prog-${Date.now()}-${Math.round(performance.now() * 1000)}`;
  const docsA = [
    { ref: `a1#${uniq}`, text: `text a1 ${uniq}`, hash: `ha1-${uniq}` },
    { ref: `a2#${uniq}`, text: `text a2 ${uniq}`, hash: `ha2-${uniq}` },
  ];
  const docsB = [
    { ref: `b1#${uniq}`, text: `text b1 ${uniq}`, hash: `hb1-${uniq}` },
    { ref: `b2#${uniq}`, text: `text b2 ${uniq}`, hash: `hb2-${uniq}` },
    { ref: `b3#${uniq}`, text: `text b3 ${uniq}`, hash: `hb3-${uniq}` },
  ];
  const srcA: SessionSource = { source: "a", listSessionDocs: async () => docsA };
  const srcB: SessionSource = { source: "b", listSessionDocs: async () => docsB };

  const log: any[] = [];
  const s: any = {};
  const ctx = {
    cancelled: false,
    progress(p: any) {
      Object.assign(s, p);
      log.push({ ...s });
    },
  };

  await ingestSessions([srcA, srcB], emb, 30, ctx);

  expect(log.some((entry) => entry.phase === "a (1/2): checking")).toBe(true);
  expect(log.some((entry) => entry.phase === "a (1/2): embedding")).toBe(true);
  expect(log.some((entry) => entry.phase === "b (2/2): embedding")).toBe(true);
  expect(log.some((entry) => entry.phase === "a (1/2): embedding" && entry.done === 2 && entry.total === 2)).toBe(true);
  expect(log[log.length - 1].done).toBe(3);
  expect(log[log.length - 1].total).toBe(3);
});

test("cancel between docs stops before completing all sources", async () => {
  const uniq = `cancel-${Date.now()}-${Math.round(performance.now() * 1000)}`;
  const docSkipped = { ref: `c0#${uniq}`, text: `text c0 ${uniq}`, hash: `hc0-${uniq}` };
  await ingestSessions([{ source: "a", listSessionDocs: async () => [docSkipped] }], emb, 30);

  const docsA = [
    docSkipped,
    { ref: `c1#${uniq}`, text: `text c1 ${uniq}`, hash: `hc1-${uniq}` },
    { ref: `c2#${uniq}`, text: `text c2 ${uniq}`, hash: `hc2-${uniq}` },
  ];
  let bCalls = 0;
  const srcA: SessionSource = { source: "a", listSessionDocs: async () => docsA };
  const srcB: SessionSource = { source: "b", listSessionDocs: async () => { bCalls++; return []; } };

  let cancelFlag = false;
  const ctx = {
    get cancelled() { return cancelFlag; },
    progress(p: any) {
      if (typeof p.done === "number" && p.done >= 1) {
        cancelFlag = true;
      }
    },
  };

  const r = await ingestSessions([srcA, srcB], emb, 30, ctx);

  expect(r.a.indexed).toBeLessThan(2);
  expect(bCalls).toBe(0);
  expect(r.b).toBeUndefined();
});

test("a document with zero bytes is indexed without them, and the next sync skips it", async () => {
  const { db } = await import("../src/db/client.js");
  const { embeddings } = await import("../src/db/schema.js");
  const { eq } = await import("drizzle-orm");
  const uniq = randomUUID();
  const key = ["sk", "abcdefghij0123456789"].join("-");
  // A UTF-16 file as a source sees it: read as UTF-8.
  const text = Buffer.from(`notes ${uniq} key ${key}`, "utf16le").toString("utf8");
  const doc = { ref: `zero#${uniq}`, text, hash: `h-${uniq}` };
  const src: SessionSource = { source: "zero", listSessionDocs: async () => [doc] };
  const own = new FakeEmbedder(1024);
  const embed = vi.spyOn(own, "embed");
  const clean = `notes ${uniq} key [redacted]`;

  expect(await ingestSessions([src], own, 30)).toEqual({ zero: { indexed: 1, skipped: 0, failed: 0 } });
  const rows = await db.select({ content: embeddings.content }).from(embeddings).where(eq(embeddings.sourceRef, doc.ref));
  expect(rows).toEqual([{ content: clean }]);

  expect(await ingestSessions([src], own, 30)).toEqual({ zero: { indexed: 0, skipped: 1, failed: 0 } });
  expect(embed.mock.calls).toEqual([[[clean]]]);
});

test("zero bytes between words become spaces, so a secret after one is still masked", async () => {
  const { db } = await import("../src/db/client.js");
  const { embeddings } = await import("../src/db/schema.js");
  const { eq } = await import("drizzle-orm");
  const uniq = randomUUID();
  const key = ["sk", "abcdefghij0123456789"].join("-");
  const password = ["DB_PASSWORD", "hunter2hunter2"].join("=");
  // The form of /proc/self/environ and /proc/self/cmdline.
  const text = `USER=root\0${password}\0HOME=/home/app\0-n\x001\0${key}\0${uniq}`;
  const doc = { ref: `zero-list#${uniq}`, text, hash: `h-${uniq}` };
  const src: SessionSource = { source: "zero", listSessionDocs: async () => [doc] };
  const own = new FakeEmbedder(1024);
  const embed = vi.spyOn(own, "embed");
  const clean = `USER=root DB_PASSWORD=[redacted] HOME=/home/app -n 1 [redacted] ${uniq}`;

  expect(await ingestSessions([src], own, 30)).toEqual({ zero: { indexed: 1, skipped: 0, failed: 0 } });
  expect(embed.mock.calls).toEqual([[[clean]]]);
  const rows = await db.select({ content: embeddings.content }).from(embeddings).where(eq(embeddings.sourceRef, doc.ref));
  expect(rows).toEqual([{ content: clean }]);
});

const utf16 = (s: string) => Buffer.from(s, "utf16le");
test.each([
  ["before a one-letter word", (key: string) => `--key\0${key}\0A\0--yes`, "--key [redacted] A --yes"],
  ["in UTF-16 after a Japanese word", (key: string) => utf16(`the \u3042${key} is`).toString(), "the  B0 [redacted] is"],
  ["in UTF-16 after UTF-8 text", (key: string) => `Notes${utf16(key)}`, "Notes [redacted]"],
  ["at the end of big-endian UTF-16", (key: string) => utf16(`the ${key}`).swap16().toString(), "the [redacted]"],
])("a key is masked next to zero bytes: %s", (_where, text, masked) => {
  for (const key of [["AKIA", "IOSFODNN7EXAMPLE"].join(""), ["ghp", "a1b2c3d4e5f6".repeat(3)].join("_")])
    expect(redactSecrets(noZeroBytes(text(key))).trimEnd()).toBe(masked);
});

test("an appended text with a zero byte is indexed and its cursor is saved", async () => {
  const { db } = await import("../src/db/client.js");
  const { embeddings, sessionCursors } = await import("../src/db/schema.js");
  const { eq } = await import("drizzle-orm");
  const uniq = randomUUID();
  const doc = { ref: `zero-append#${uniq}`, text: `tool output a\0b ${uniq}`, hash: `h-${uniq}`, append: true, cursor: { offset: 10, size: 10 } };
  const src: SessionSource = { source: "zero", listSessionDocs: async () => [doc] };

  expect(await ingestSessions([src], emb, 30)).toEqual({ zero: { indexed: 1, skipped: 0, failed: 0 } });
  const rows = await db.select({ content: embeddings.content }).from(embeddings).where(eq(embeddings.sourceRef, doc.ref));
  expect(rows).toEqual([{ content: `tool output a b ${uniq}` }]);
  const [cursor] = await db.select({ offset: sessionCursors.byteOffset }).from(sessionCursors).where(eq(sessionCursors.sourceRef, doc.ref));
  expect(cursor.offset).toBe(10);
});

test("a failed session write logs the database's reason, not the document", async () => {
  const uniq = randomUUID();
  const bad = (name: string) => ({ ref: `${name}#${uniq}`, text: `private text ${uniq}`, hash: `h-${uniq}`, projectId: "not-a-uuid" });
  const src: SessionSource = {
    source: "bad",
    listSessionDocs: async () => [bad("new"), { ...bad("grown"), append: true, cursor: { offset: 1, size: 1 } }],
  };
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    expect(await ingestSessions([src], emb, 30)).toEqual({ bad: { indexed: 0, skipped: 0, failed: 2 } });
    const reason = 'invalid input syntax for type uuid: "not-a-uuid"';
    expect(warn.mock.calls).toEqual([[`doc new#${uniq} failed: ${reason}`], [`append failed for grown#${uniq}: ${reason}`]]);
  } finally {
    warn.mockRestore();
  }
});

test("sync leaves out stored codex and agy chat sessions", async () => {
  const { createSession, rememberSdkSession } = await import("../src/chat/store.js");
  const codexId = randomUUID();
  const agyId = randomUUID();
  const chat = await createSession("own chat", "sonnet", null, "read");
  await rememberSdkSession(chat.id, codexId);
  await rememberSdkSession(chat.id, agyId);

  const uniq = randomUUID();
  const codexSrc: SessionSource = {
    source: "codex",
    listSessionDocs: async () => [
      { ref: `rollout-2026-12-26T10-00-00-${codexId}`, text: `own codex ${uniq}`, hash: `h1-${uniq}` },
      { ref: `rollout-2026-12-26T10-00-00-other-${uniq}`, text: `other codex ${uniq}`, hash: `h2-${uniq}` },
    ],
  };
  const agySrc: SessionSource = {
    source: "antigravity",
    listSessionDocs: async () => [
      { ref: `brain/${agyId}/.system_generated/logs/transcript.jsonl`, text: `own agy transcript ${uniq}`, hash: `h3-${uniq}` },
      { ref: `brain/${agyId}/plan.md`, text: `own agy plan ${uniq}`, hash: `h4-${uniq}` },
      { ref: `conversations/${agyId}.md`, text: `own agy conv ${uniq}`, hash: `h5-${uniq}` },
      { ref: `brain/other-${uniq}/.system_generated/logs/transcript.jsonl`, text: `other agy ${uniq}`, hash: `h6-${uniq}` },
    ],
  };

  const r = await ingestSessions([codexSrc, agySrc], emb, 30);
  expect(r.codex).toEqual({ indexed: 1, skipped: 0, failed: 0 });
  expect(r.antigravity).toEqual({ indexed: 1, skipped: 0, failed: 0 });
});

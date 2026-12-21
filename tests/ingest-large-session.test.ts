import { expect, test } from "vitest";
import { and, eq } from "drizzle-orm";
import { db } from "../src/db/client.js";
import { embeddings } from "../src/db/schema.js";
import { upsertSourceDoc, getKnowledgeSource } from "../src/services/knowledge.js";
import { ingestSessions, MAX_SESSION_DOC_CHARS } from "../src/ingest/sessions/ingest.js";
import type { SessionSource } from "../src/ingest/sessions/source.js";
import { FakeEmbedder } from "../src/knowledge/embedder.js";

const emb = new FakeEmbedder(1024);

// Embedded PGlite faults ("memory access out of bounds") on one result over ~16 MiB.
// Re-indexing a ref must never read every stored chunk's content back in one SELECT.
test("re-indexing a ref whose stored chunks total over 16 MiB stays bounded", async () => {
  const ref = `big-session-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const [vec] = await emb.embed(["x"]);
  const big = "y".repeat(1024 * 1024);
  for (let i = 0; i < 20; i += 5) {
    await db.insert(embeddings).values(Array.from({ length: 5 }, (_, j) => ({
      sourceKind: "session" as const, sourceRef: ref, chunkIndex: i + j, content: `${i + j}${big}`,
      embedding: vec, model: emb.model, dim: emb.dim, contentHash: "old", projectId: null,
    })));
  }
  await upsertSourceDoc("session", ref, "# fresh\nsmall replacement", emb);
  const rows = await db.select({ chunkIndex: embeddings.chunkIndex, content: embeddings.content })
    .from(embeddings).where(and(eq(embeddings.sourceKind, "session"), eq(embeddings.sourceRef, ref)));
  expect(rows).toEqual([{ chunkIndex: 0, content: "# fresh\nsmall replacement" }]);
}, 120_000);

test("a session log far past the cap is indexed as its newest tail only", async () => {
  const ref = `huge-log-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const turns = Array.from({ length: 6000 }, (_, i) => `## turn ${i}\n${"word ".repeat(200)}${i}`);
  const text = `OLDEST-TURN\n${turns.join("\n\n")}\nNEWEST-TURN`;
  expect(text.length).toBeGreaterThan(3 * MAX_SESSION_DOC_CHARS);
  const src: SessionSource = { source: "huge", listSessionDocs: async () => [{ ref, text, hash: ref }] };
  expect((await ingestSessions([src], emb, 30)).huge.indexed).toBe(1);
  const stored = await getKnowledgeSource("session", ref);
  expect(stored.length).toBeLessThanOrEqual(MAX_SESSION_DOC_CHARS * 1.1);
  expect(stored).toContain("NEWEST-TURN");
  expect(stored).not.toContain("OLDEST-TURN");
}, 300_000);

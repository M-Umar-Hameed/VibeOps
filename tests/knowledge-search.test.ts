import { expect, test } from "vitest";
import { eq, sql } from "drizzle-orm";
import { FakeEmbedder } from "../src/knowledge/embedder.js";
import { SharedVectorEmbedder, withRef } from "./helpers/shared-vector-embedder.js";
import { upsertVaultFile, upsertSourceDoc, searchKnowledge, MIN_SCORE } from "../src/services/knowledge.js";
import { db } from "../src/db/client.js";
import { embeddings } from "../src/db/schema.js";
import { createActor } from "../src/services/actors.js";
import { saveNote } from "../src/services/notes.js";
import { createProject } from "../src/services/projects.js";

const emb = new FakeEmbedder(1024);


test("indexed vault content is retrievable and ranked", async () => {
  // FakeEmbedder hashes text, so identical text yields an identical vector (cosine
  // distance 0). The content must be unique per run — otherwise duplicate-content
  // rows from earlier runs in the shared embeddings table also sit at distance 0 and
  // crowd this run's file out of the top-`limit`. A unique marker guarantees exactly
  // one distance-0 row (this run's), so querying that exact text ranks it first.
  const uniq = `run-${Date.now()}-${Math.round(performance.now() * 1000)}`;
  const content = `# Backups ${uniq}\nRun pg_dump nightly to the NAS share.`;
  const p = `note-${uniq}.md`;
  await upsertVaultFile(p, content, emb);
  const hits = await searchKnowledge(content, { limit: 20 }, emb);
  expect(hits.length).toBeGreaterThan(0);
  const mine = hits.find((h) => h.sourceRef === p);
  expect(mine).toBeDefined();
  expect(mine!.citation).toBe(p);
});

test("secrets are redacted before indexing (vault and note)", async () => {
  const uniq = `run-${Date.now()}-${Math.round(performance.now() * 1000)}`;
  const key = "sk-abcdefghij0123456789";
  const content = `# Creds ${uniq}\ntoken is ${key} do not share`;
  const p = `secret-${uniq}.md`;
  await upsertVaultFile(p, content, emb);
  // Redaction is a write-time transform on the stored chunk; assert the stored row
  // directly by its unique sourceRef. Querying via searchKnowledge (HNSW approximate
  // ANN over the shared table) let parallel writers crowd this row out of the top-k
  // and flaked — ranking is irrelevant to what this test checks.
  const vaultRows = await db.select({ content: embeddings.content })
    .from(embeddings).where(eq(embeddings.sourceRef, p));
  expect(vaultRows.length).toBeGreaterThan(0);
  const vaultContent = vaultRows.map((r) => r.content).join("\n");
  expect(vaultContent).not.toContain(key);
  expect(vaultContent).toContain("[redacted]");

  const { actor } = await createActor({ name: `secnote-${uniq}`, kind: "agent" });
  const noteBody = `note secret ${uniq} ${key}`;
  const note = await saveNote(actor.id, { body: noteBody, scope: "global" }, emb);
  const noteRows = await db.select({ content: embeddings.content })
    .from(embeddings).where(eq(embeddings.sourceRef, note.id));
  expect(noteRows.length).toBeGreaterThan(0);
  const noteContent = noteRows.map((r) => r.content).join("\n");
  expect(noteContent).not.toContain(key);
  expect(noteContent).toContain("[redacted]");
});

test("search results carry provenance and recency-decayed score", async () => {
  // searchKnowledge dedupes identical content across refs, so the stale row uses
  // withRef(content, "stale") to avoid deduping while SharedVectorEmbedder gives
  // both rows the exact same vector (distance 0 to the query).
  const sharedEmb = new SharedVectorEmbedder(1024);
  const uniq = `run-${Date.now()}-${Math.round(performance.now() * 1000)}`;
  const project = await createProject({ key: `ks-${uniq}`, name: "KS" });
  const content = `# Recency ${uniq}\nidentical content for decay comparison.`;
  const fresh = `${project.id}:fresh-${uniq}.md`;
  const stale = `${project.id}:stale-${uniq}.md`;
  await upsertVaultFile(fresh, content, sharedEmb);
  await upsertVaultFile(stale, withRef(content, "stale"), sharedEmb);
  await db.update(embeddings)
    .set({ createdAt: new Date(Date.now() - 30 * 86400_000) })
    .where(eq(embeddings.sourceRef, stale));

  const hits = await searchKnowledge(content, { limit: 20, projectId: project.id }, sharedEmb);
  const freshHit = hits.find((h) => h.sourceRef === fresh);
  const staleHit = hits.find((h) => h.sourceRef === stale);
  expect(freshHit).toBeDefined();
  expect(staleHit).toBeDefined();
  expect(typeof freshHit!.createdAt).toBe("string");
  expect(freshHit!.score).toBeGreaterThan(staleHit!.score);
});

test("dim mismatch rows are excluded", async () => {
  // Index at 1024 dims, then query with a 512-dim embedder. No 512-dim rows
  // exist anywhere in the store, and the 1024-dim rows must be filtered out,
  // so the result is empty (proves the dim filter, not just no-throw).
  await upsertVaultFile(`dim-${Date.now()}.md`, "# X\nsome indexed content", emb);
  const small = new FakeEmbedder(512);
  const hits = await searchKnowledge("some indexed content", { limit: 20 }, small);
  expect(hits.length).toBe(0);
});

test("searchKnowledge dedupes identical content across refs", async () => {
  const marker = `dedupe-marker-${Date.now()}-${Math.random()}`;
  const content = `Unique session content ${marker}`;
  await upsertSourceDoc("session", `ref-a-${marker}`, content, emb);
  await upsertSourceDoc("session", `ref-b-${marker}`, content, emb);
  const hits = await searchKnowledge(content, { limit: 20 }, emb);
  const matching = hits.filter((h) => h.content.includes(marker));
  expect(matching).toHaveLength(1);
});

test("results below MIN_SCORE are dropped", async () => {
  expect(MIN_SCORE).toBe(0.35);
  const uniq = `floor-${Date.now()}-${Math.random()}`;
  const contentA = `Alpha document ${uniq}`;
  const refA = `floor-ref-${uniq}`;
  await upsertSourceDoc("session", refA, contentA, emb);

  const unrelated = await searchKnowledge(`Completely unrelated query ${uniq}`, { limit: 20 }, emb);
  expect(unrelated.some((h) => h.sourceRef === refA)).toBe(false);

  const matched = await searchKnowledge(contentA, { limit: 20 }, emb);
  expect(matched.some((h) => h.sourceRef === refA)).toBe(true);
});

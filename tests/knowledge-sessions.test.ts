import { expect, test } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq, like } from "drizzle-orm";
import { upsertSourceDoc, listSessionDocs } from "../src/services/knowledge.js";
import { app } from "../src/api/app.js";
import { FakeEmbedder } from "../src/knowledge/embedder.js";
import { createActor } from "../src/services/actors.js";
import { ingestSessions } from "../src/ingest/sessions/ingest.js";
import { makeAntigravitySource } from "../src/ingest/sessions/antigravity.js";
import { db } from "../src/db/client.js";
import { embeddings } from "../src/db/schema.js";

const emb = new FakeEmbedder(1024);

test("raw tool output is not indexed as a session", async () => {
  const root = mkdtempSync(join(tmpdir(), "ag-raw-"));
  try {
    const conv = `c-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const steps = join(root, "brain", conv, ".system_generated", "steps", "1");
    mkdirSync(steps, { recursive: true });
    writeFileSync(join(steps, "output.txt"), "OK");
    writeFileSync(join(root, "brain", conv, "plan.md"), "# Plan\nThis plan has more than forty characters in it.");
    writeFileSync(join(root, "brain", conv, "notes.txt"), "Notes: ordinary text kept as an artifact.");

    // Stale row from before raw output was excluded: the next ingest must remove it.
    const rawRef = `brain/${conv}/.system_generated/steps/1/output.txt`;
    await upsertSourceDoc("session", rawRef, "stale raw OK", emb);

    const res = await ingestSessions([makeAntigravitySource([root], { resolveProject: async () => null })], emb);
    expect(res.antigravity.indexed).toBe(2);

    const rows = await db.select({ ref: embeddings.sourceRef }).from(embeddings)
      .where(and(eq(embeddings.sourceKind, "session"), like(embeddings.sourceRef, `brain/${conv}/%`)));
    expect([...new Set(rows.map((r) => r.ref))].sort()).toEqual([`brain/${conv}/notes.txt`, `brain/${conv}/plan.md`].sort());
    expect(rows.some((r) => r.ref === rawRef)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("listSessionDocs returns distinct session docs ordered by latest", async () => {
  const ref1 = `session-a-${Date.now()}`;
  const ref2 = `session-b-${Date.now()}`;
  
  await upsertSourceDoc("session", ref1, "first session content here", emb);
  await upsertSourceDoc("session", ref2, "second session content that is much newer", emb);
  
  const docs = await listSessionDocs(50);
  
  const r1 = docs.find(d => d.ref === ref1);
  const r2 = docs.find(d => d.ref === ref2);
  
  expect(r1).toBeDefined();
  expect(r2).toBeDefined();
  expect(r1!.excerpt).toContain("first session content here");
  expect(r2!.excerpt).toContain("second session content");
  expect(r1!.chunkCount).toBe(1);
  
  // They should be sorted newest first. Assuming db inserts them sequentially,
  // or we can just check if both are in the results.
  const idx1 = docs.findIndex(d => d.ref === ref1);
  const idx2 = docs.findIndex(d => d.ref === ref2);
  expect(idx2).toBeLessThan(idx1); // ref2 is newer
});

test("listSessionDocs excerpt begins after a picture-size note", async () => {
  const ref = `session-img-${Date.now()}`;
  await upsertSourceDoc("session", ref, "[Image: original 375x3384, displayed at 285x2576. Multiply coordinates by 1.32 to map to original image.] Make the button blue", emb);
  const doc = (await listSessionDocs(50)).find((d) => d.ref === ref);
  expect(doc!.excerpt).toBe("Make the button blue");
});

test("GET /knowledge/sessions returns docs", async () => {
  const { apiKey } = await createActor({ name: "Session Tester", kind: "human", role: "member" });
  
  const ref = `session-api-${Date.now()}`;
  await upsertSourceDoc("session", ref, "api session content", emb);
  
  const res = await app.request("/knowledge/sessions?limit=5", {
    headers: { Authorization: `Bearer ${apiKey}` }
  });
  
  expect(res.status).toBe(200);
  const body = await res.json() as any[];
  expect(body.find(b => b.ref === ref)).toBeDefined();
});

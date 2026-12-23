import { expect, test, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { FakeEmbedder } from "../src/knowledge/embedder.js";
import { SharedVectorEmbedder, withRef } from "./helpers/shared-vector-embedder.js";
import { upsertVaultFile, upsertSourceDoc, searchKnowledge, fileHash, termQuery, MIN_SCORE } from "../src/services/knowledge.js";
import { db } from "../src/db/client.js";
import { embeddings } from "../src/db/schema.js";
import { createActor } from "../src/services/actors.js";
import { saveNote, noteIndexText } from "../src/services/notes.js";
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
  // Decay applies to session chunks only. searchKnowledge dedupes identical content
  // across refs, so the stale row uses withRef(content, "stale") to avoid deduping
  // while SharedVectorEmbedder gives both rows the exact same vector (distance 0).
  const sharedEmb = new SharedVectorEmbedder(1024);
  const uniq = `run-${Date.now()}-${Math.round(performance.now() * 1000)}`;
  const content = `# Recency ${uniq}\nidentical content for decay comparison.`;
  const fresh = `fresh-${uniq}`;
  const stale = `stale-${uniq}`;
  await upsertSourceDoc("session", fresh, content, sharedEmb);
  await upsertSourceDoc("session", stale, withRef(content, "stale"), sharedEmb);
  await db.update(embeddings)
    .set({ createdAt: new Date(Date.now() - 30 * 86400_000) })
    .where(eq(embeddings.sourceRef, stale));

  const hits = await searchKnowledge(content, { limit: 20 }, sharedEmb);
  const freshHit = hits.find((h) => h.sourceRef === fresh);
  const staleHit = hits.find((h) => h.sourceRef === stale);
  expect(freshHit).toBeDefined();
  expect(staleHit).toBeDefined();
  expect(typeof freshHit!.createdAt).toBe("string");
  expect(freshHit!.score).toBeGreaterThan(staleHit!.score);
});

test("an old repo document keeps its rank over a newer weaker match", async () => {
  // Controlled unit vectors: query and "close" text map to e0; "weak" text maps to
  // cos 0.8 * e0 + 0.6 * e1 (cosine distance 0.2). Raw similarity: close 1.0, weak 0.8.
  const uniq = `run-${Date.now()}-${Math.round(performance.now() * 1000)}`;
  const dim = 1024;
  const e0 = Array.from({ length: dim }, (_, i) => (i === 0 ? 1 : 0));
  const weakVec = Array.from({ length: dim }, (_, i) => (i === 0 ? 0.8 : i === 1 ? 0.6 : 0));
  const ctrlEmb = {
    model: "ctrl",
    dim,
    embed: async (texts: string[]) =>
      texts.map((t) => (t.includes(`weak-${uniq}`) ? weakVec : e0)),
  };
  const project = await createProject({ key: `ks-${uniq}`, name: "KS" });
  const closeText = `Restore the database from a backup ${uniq}`;
  const weakText = `weak-${uniq} unrelated note about deploy windows`;
  const oldRef = `${project.id}:old-${uniq}.md`;
  const newRef = `${project.id}:new-${uniq}.md`;
  await upsertSourceDoc("repo", oldRef, closeText, ctrlEmb, undefined, project.id);
  await upsertSourceDoc("repo", newRef, weakText, ctrlEmb, undefined, project.id);
  await db.update(embeddings)
    .set({ createdAt: new Date(Date.now() - 400 * 86400_000) })
    .where(eq(embeddings.sourceRef, oldRef));

  const hits = await searchKnowledge(`Restore the database from a backup ${uniq}`, { limit: 20, projectId: project.id }, ctrlEmb);
  const oldIdx = hits.findIndex((h) => h.sourceRef === oldRef);
  const newIdx = hits.findIndex((h) => h.sourceRef === newRef);
  expect(oldIdx).toBeGreaterThanOrEqual(0);
  expect(newIdx).toBeGreaterThanOrEqual(0);
  expect(oldIdx).toBeLessThan(newIdx);
  expect(hits[oldIdx].score).toBeGreaterThan(hits[newIdx].score);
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
  expect(unrelated.filter((h) => h.sourceRef === refA)).toEqual([]);

  const matched = await searchKnowledge(contentA, { limit: 20 }, emb);
  expect(matched.some((h) => h.sourceRef === refA)).toBe(true);
});

test("owner decision ranks above session chunk with equal raw score", async () => {
  const sharedEmb = new SharedVectorEmbedder(1024);
  const uniq = `prov-sess-${Date.now()}-${Math.random()}`;
  const { actor: human } = await createActor({ name: `human-${uniq}`, kind: "human" });
  const note = await saveNote(
    human.id,
    { body: `Owner decision ${uniq}`, scope: "global", kind: "decision" },
    sharedEmb,
  );
  const sessionRef = `sess-ref-${uniq}`;
  await upsertSourceDoc("session", sessionRef, withRef(noteIndexText(note), "s"), sharedEmb);

  const hits = await searchKnowledge(noteIndexText(note), { limit: 20 }, sharedEmb);
  const noteIdx = hits.findIndex((h) => h.sourceKind === "note" && h.sourceRef === note.id);
  const sessIdx = hits.findIndex((h) => h.sourceKind === "session" && h.sourceRef === sessionRef);
  expect(noteIdx).toBeGreaterThanOrEqual(0);
  expect(sessIdx).toBeGreaterThanOrEqual(0);
  expect(noteIdx).toBeLessThan(sessIdx);
  expect(hits[noteIdx].score).toBeGreaterThan(hits[sessIdx].score);
});

test("provenance weights rank owner > agent > auto for equal raw score", async () => {
  const sharedEmb = new SharedVectorEmbedder(1024);
  const uniq = `prov-weights-${Date.now()}-${Math.random()}`;
  const { actor: human } = await createActor({ name: `human-${uniq}`, kind: "human" });
  const { actor: agent } = await createActor({ name: `agent-${uniq}`, kind: "agent" });

  const ownerNote = await saveNote(
    human.id,
    { body: withRef(`Same decision ${uniq}`, "owner"), scope: "global", kind: "decision" },
    sharedEmb,
  );
  const agentNote = await saveNote(
    agent.id,
    { body: withRef(`Same decision ${uniq}`, "agent"), scope: "global", kind: "decision" },
    sharedEmb,
  );
  const autoNote = await saveNote(
    human.id,
    { body: withRef(`Same decision ${uniq}`, "auto"), scope: "global", kind: "decision", source: "auto" },
    sharedEmb,
  );

  const hits = await searchKnowledge(`Same decision ${uniq}`, { limit: 20 }, sharedEmb);
  const ownerIdx = hits.findIndex((h) => h.sourceRef === ownerNote.id);
  const agentIdx = hits.findIndex((h) => h.sourceRef === agentNote.id);
  const autoIdx = hits.findIndex((h) => h.sourceRef === autoNote.id);
  expect(ownerIdx).toBeGreaterThanOrEqual(0);
  expect(agentIdx).toBeGreaterThanOrEqual(0);
  expect(autoIdx).toBeGreaterThanOrEqual(0);
  expect(ownerIdx).toBeLessThan(agentIdx);
  expect(agentIdx).toBeLessThan(autoIdx);
  expect(hits[ownerIdx].score).toBeGreaterThan(hits[agentIdx].score);
  expect(hits[agentIdx].score).toBeGreaterThan(hits[autoIdx].score);
});

// Each test gets its own query axis, so rows of other tests stay far from its query.
// cos is the cosine similarity of a row to that query.
function axisVec(axis: number, cos: number): number[] {
  const v = new Array<number>(1024).fill(0);
  v[axis] = cos;
  v[axis + 1] = Math.sqrt(1 - cos * cos);
  return v;
}
const axisEmbedder = (axis: number) => ({ model: "axis", dim: 1024, embed: async (texts: string[]) => texts.map(() => axisVec(axis, 1)) });

async function seed(projectId: string, rows: { ref: string; content: string; vec: number[] }[]) {
  await db.insert(embeddings).values(rows.map((r) => ({
    sourceKind: "repo" as const, sourceRef: r.ref, chunkIndex: 0, content: r.content, embedding: r.vec,
    model: "axis", dim: 1024, contentHash: fileHash(r.content), projectId,
  })));
}

const closer = (uniq: string, axis: number, n: number) => Array.from({ length: n }, (_, i) =>
  ({ ref: `${uniq}-closer-${i}`, content: `closer ${uniq} ${i}`, vec: axisVec(axis, 0.99 - i * 0.001) }));

test("finds an exact identifier that vector search ranks low", async () => {
  const uniq = `ident-${Date.now()}`;
  const name = `specEditedSince${Date.now()}`;
  const p = await createProject({ key: uniq, name: uniq });
  await seed(p.id, [...closer(uniq, 700, 25), { ref: `${uniq}-wanted`, content: `The check reads ${name} first.`, vec: axisVec(700, 0) }]);

  const hits = await searchKnowledge(`what does ${name} do`, { limit: 5, projectId: p.id }, axisEmbedder(700));
  const wanted = hits.find((h) => h.sourceRef === `${uniq}-wanted`);
  expect(wanted).toBeDefined();
  expect(wanted!.score).toBeCloseTo(0);
});

test("text search respects project visibility", async () => {
  const uniq = `vis-${Date.now()}`;
  const name = `hiddenName${Date.now()}`;
  const own = await createProject({ key: uniq, name: uniq });
  const other = await createProject({ key: `${uniq}-other`, name: uniq });
  const replay = await createProject({ key: `replay-${uniq}`, name: uniq });
  await seed(own.id, [{ ref: `${uniq}-own`, content: `own ${name}`, vec: axisVec(710, 0) }]);
  await seed(other.id, [{ ref: `${uniq}-other`, content: `other ${name}`, vec: axisVec(710, 0) }]);
  await seed(replay.id, [{ ref: `${uniq}-replay`, content: `replay ${name}`, vec: axisVec(710, 0) }]);

  const scoped = await searchKnowledge(name, { limit: 20, projectId: own.id }, axisEmbedder(710));
  expect(scoped.map((h) => h.sourceRef)).toEqual([`${uniq}-own`]);
  const all = (await searchKnowledge(name, { limit: 20 }, axisEmbedder(710))).map((h) => h.sourceRef);
  expect(all).toContain(`${uniq}-other`);
  expect(all).not.toContain(`${uniq}-replay`);
});

test("a failed text query falls back to vector results", async () => {
  const uniq = `fail-${Date.now()}`;
  const name = `brokenName${Date.now()}`;
  const p = await createProject({ key: uniq, name: uniq });
  await seed(p.id, [...closer(uniq, 720, 2), { ref: `${uniq}-wanted`, content: name, vec: axisVec(720, 0) }]);

  const first = db.transaction.bind(db);
  const tx = vi.spyOn(db, "transaction")
    .mockImplementationOnce(first)
    .mockImplementationOnce(async () => { throw new Error("text boom"); });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const hits = await searchKnowledge(name, { limit: 5, projectId: p.id }, axisEmbedder(720));
    expect(hits.map((h) => h.sourceRef)).toEqual([`${uniq}-closer-0`, `${uniq}-closer-1`]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain("text boom");
  } finally {
    tx.mockRestore();
    warn.mockRestore();
  }
});

test("words found in too many chunks do not change the vector order", async () => {
  const uniq = `common-${Date.now()}`;
  const name = `commonName${Date.now()}`;
  const p = await createProject({ key: uniq, name: uniq });
  // The worst vector matches repeat the word, so a text ranking would lift them.
  await seed(p.id, Array.from({ length: 201 }, (_, i) =>
    ({ ref: `${uniq}-${i}`, content: `row ${i} ${`${name} `.repeat(i < 190 ? 1 : 20)}`, vec: axisVec(730, 0.99 - i * 0.001) })));

  const hits = await searchKnowledge(name, { limit: 5, projectId: p.id }, axisEmbedder(730));
  expect(hits.map((h) => h.sourceRef)).toEqual([0, 1, 2, 3, 4].map((i) => `${uniq}-${i}`));
});

test("termQuery keeps identifiers, joins plain words and stays safe", () => {
  expect(termQuery("specEditedSince")).toBe("(spec <-> edited <-> since)");
  expect(termQuery("forge.checkTimeoutMs limit")).toBe("(forge <-> check <-> timeout <-> ms)");
  expect(termQuery("Why does the nightly backup fail?")).toBe("(nightly) & (backup) & (fail)");
  expect(termQuery("run42a or v1_2")).toBe("(run42a) | (v1 <-> 2)");
  expect(termQuery(`it's "a\\b" & !c | (d):* <-> ___`)).toBe("(s) & (b) & (c) & (d)");
  expect(termQuery("")).toBeNull();
  expect(termQuery("what is the __ ?!")).toBeNull();
  const many = Array.from({ length: 20 }, (_, i) => `w${i}`).join(" ");
  expect(termQuery(many)!.split(" & ")).toHaveLength(16);
});

test("a chunk above one megabyte can be stored and searched", async () => {
  const uniq = `huge-${Date.now()}`;
  const name = `hugeName${Date.now()}`;
  const p = await createProject({ key: uniq, name: uniq });
  const filler = Array.from({ length: 170_000 }, (_, i) => `t${i.toString(36)}x`).join(" ");
  await seed(p.id, [{ ref: `${uniq}-huge`, content: `${name} ${filler}`, vec: axisVec(740, 0) }]);
  expect(filler.length).toBeGreaterThan(1024 * 1024);

  const hits = await searchKnowledge(name, { limit: 5, projectId: p.id }, axisEmbedder(740));
  expect(hits.map((h) => h.sourceRef)).toEqual([`${uniq}-huge`]);
});

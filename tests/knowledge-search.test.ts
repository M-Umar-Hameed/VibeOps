import { expect, test, vi } from "vitest";
import { DrizzleQueryError, eq, sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { FakeEmbedder, HybridEmbedder, padTo } from "../src/knowledge/embedder.js";
import { recallBlock } from "../src/services/recall.js";
import { SharedVectorEmbedder, withRef } from "./helpers/shared-vector-embedder.js";
import { upsertVaultFile, upsertSourceDoc, searchKnowledge, similarSources, fileHash, termQuery, MIN_SCORE } from "../src/services/knowledge.js";
import { db } from "../src/db/client.js";
import { embeddings, knowledgeQueryLogs } from "../src/db/schema.js";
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
  // The 512 query vector, padded, is close to the stored one (cosine 0.7), so only the dim filter
  // of the vector part keeps the row out. "elsewhere" is in no document, so no words match.
  const content = "# X\nsome indexed content";
  await upsertVaultFile(`dim-${Date.now()}.md`, content, emb);
  const half = new SharedVectorEmbedder(512);
  const small = { model: "small", dim: 512, embed: async (texts: string[]) => (await half.embed(texts)).map((v) => padTo(v, 1024)) };
  const hits = await searchKnowledge(withRef(content, "elsewhere"), { limit: 20 }, small);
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
  expect(MIN_SCORE).toBe(0.3);
  const uniq = `floor-${Date.now()}`;
  const p = await createProject({ key: uniq, name: uniq });
  await seed(p.id, [
    { ref: `${uniq}-below`, content: "one", vec: axisVec(740, 0.29) },
    { ref: `${uniq}-above`, content: "two", vec: axisVec(740, 0.31) },
  ]);
  const hits = await searchKnowledge("elsewhere", { limit: 20, projectId: p.id }, axisEmbedder(740));
  expect(hits.map((h) => h.sourceRef)).toEqual([`${uniq}-above`]);
});

test("the rows of a small project are found behind many closer rows of another one", async () => {
  const uniq = `small-${Date.now()}`;
  const p = await createProject({ key: uniq, name: uniq });
  const large = await createProject({ key: `${uniq}-large`, name: uniq });
  await seed(large.id, closer(`${uniq}-large`, 780, 300));
  await seed(p.id, [
    { ref: `${uniq}-mine`, content: "mine", vec: axisVec(780, 0.5) },
    // To "mine" every row of the large project is closer than this one (cosine 0.57).
    { ref: `${uniq}-related`, content: "related", vec: axisVec(780, -0.42) },
  ]);
  await db.execute(sql`create index small_project_test on embeddings using hnsw (embedding vector_cosine_ops)`);
  const orig = db.transaction.bind(db);
  // A table this small would be sorted; a large one is read through the vector index.
  const spy = vi.spyOn(db, "transaction").mockImplementation(((fn: any) => orig(async (tx: any) => {
    await tx.execute(sql`set local enable_sort = off`);
    return fn(tx);
  })) as any);
  try {
    const hits = await searchKnowledge("elsewhere", { limit: 5, projectId: p.id }, axisEmbedder(780));
    expect(hits.map((h) => h.sourceRef)).toEqual([`${uniq}-mine`]);
    expect((await similarSources("repo", `${uniq}-mine`, p.id)).map((s) => s.ref)).toEqual([`${uniq}-related`]);
  } finally {
    spy.mockRestore();
    await db.execute(sql`drop index small_project_test`);
  }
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

  const hits = await searchKnowledge(`what does ${name} do`, { limit: 5, projectId: p.id, caller: uniq }, axisEmbedder(700));
  const wanted = hits.find((h) => h.sourceRef === `${uniq}-wanted`);
  expect(wanted).toBeDefined();
  expect(wanted!.score).toBeCloseTo(0);
  expect(wanted!.exact).toBe(true);
  expect(hits.filter((h) => h !== wanted).some((h) => "exact" in h)).toBe(false);
  const [log] = await db.select().from(knowledgeQueryLogs).where(eq(knowledgeQueryLogs.caller, uniq));
  expect(log.hits!.filter((h) => h.exact).map((h) => h.ref)).toEqual([`${uniq}-wanted`]);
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
    .mockImplementationOnce(async () => { throw new DrizzleQueryError("select $1", [name], new Error("text boom")); });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const hits = await searchKnowledge(name, { limit: 5, projectId: p.id }, axisEmbedder(720));
    expect(hits.map((h) => h.sourceRef)).toEqual([`${uniq}-closer-0`, `${uniq}-closer-1`]);
    expect(warn.mock.calls).toEqual([["knowledge: text search failed: text boom"]]);
  } finally {
    tx.mockRestore();
    warn.mockRestore();
  }
});

test("200 matching chunks still count, 201 do not", async () => {
  const uniq = `common-${Date.now()}`;
  const name = `commonName${Date.now()}`;
  const p = await createProject({ key: uniq, name: uniq });
  // The worst vector matches repeat the word, so the text ranking lifts them.
  const row = (i: number) => ({ ref: `${uniq}-${i}`, content: `row ${i} ${`${name} `.repeat(i < 190 ? 1 : 20)}`, vec: axisVec(730, 0.99 - i * 0.001) });
  const search = async () => (await searchKnowledge(name, { limit: 5, projectId: p.id }, axisEmbedder(730))).map((h) => Number(h.sourceRef.slice(uniq.length + 1)));
  await seed(p.id, Array.from({ length: 200 }, (_, i) => row(i)));
  expect((await search()).some((i) => i >= 190)).toBe(true);
  await seed(p.id, [row(200)]);
  expect(await search()).toEqual([0, 1, 2, 3, 4]);
});

test("a rare name is found although another name is in too many chunks", async () => {
  const uniq = `rare-${Date.now()}`;
  const common = `commonFile${Date.now()}.ts`;
  const rare = `specialRareName${Date.now()}`;
  const p = await createProject({ key: uniq, name: uniq });
  await seed(p.id, [
    ...Array.from({ length: 201 }, (_, i) => ({ ref: `${uniq}-${i}`, content: `row ${i} ${common}`, vec: axisVec(750, 0.99 - i * 0.001) })),
    { ref: `${uniq}-rare`, content: `uses ${rare}`, vec: axisVec(750, 0) },
  ]);
  const hits = await searchKnowledge(`why does ${common} ignore ${rare}`, { limit: 5, projectId: p.id }, axisEmbedder(750));
  expect(hits.filter((h) => h.exact).map((h) => h.sourceRef)).toEqual([`${uniq}-rare`]);
});

test("words with letters outside ASCII are found in upper and lower case", async () => {
  const uniq = `intl-${Date.now()}`;
  const p = await createProject({ key: uniq, name: uniq });
  const docs: Record<string, string> = {
    fr: "Les DONN\u00c9ES sont sauvegard\u00e9es",
    de: "Die Stra\u00dfe \u00fcber den Fluss",
    ru: "\u0420\u0435\u0437\u0435\u0440\u0432\u043d\u0430\u044f \u043a\u043e\u043f\u0438\u044f",
    mixed: "backup\u2192\u00c9t\u00e9\u2502\u4e2d\u6587 \u043f\u0440\u0438\u0432\u0435\u0442",
  };
  await seed(p.id, Object.entries(docs).map(([ref, content]) => ({ ref: `${uniq}-${ref}`, content, vec: axisVec(760, 0) })));
  const found = async (q: string) => (await searchKnowledge(q, { limit: 5, projectId: p.id }, axisEmbedder(760))).map((h) => h.sourceRef.slice(uniq.length + 1));
  expect(await found("donn\u00e9es")).toEqual(["fr"]);
  expect(await found("STRA\u00dfE \u00dcBER")).toEqual(["de"]);
  expect(await found("\u0440\u0435\u0437\u0435\u0440\u0432\u043d\u0430\u044f \u041a\u041e\u041f\u0418\u042f")).toEqual(["ru"]);
  expect(await found("\u00e9t\u00e9 \u041f\u0420\u0418\u0412\u0415\u0422 backup")).toEqual(["mixed"]);
});

test("the text query uses the word index", async () => {
  const p = await createProject({ key: `plan-${Date.now()}`, name: "Plan" });
  await seed(p.id, closer(p.key, 770, 300));
  const plans: string[] = [];
  const orig = db.transaction.bind(db);
  const spy = vi.spyOn(db, "transaction").mockImplementation(((fn: any) => orig((tx: any) => fn({
    execute: async (q: any) => {
      if (new PgDialect().sqlToQuery(q).sql.includes("@@")) {
        const plan: any = await tx.execute(sql`explain ${q}`);
        plans.push(JSON.stringify(plan.rows ?? plan));
      }
      return tx.execute(q);
    },
  }))) as any);
  try {
    await searchKnowledge("specEditedSince checkTimeoutMs", {}, axisEmbedder(770));
    await searchKnowledge("specEditedSince checkTimeoutMs", { projectId: p.id }, axisEmbedder(770));
  } finally {
    spy.mockRestore();
  }
  expect(plans).toHaveLength(2);
  for (const plan of plans) expect(plan).toContain("embeddings_terms_idx");
});

test("termQuery keeps identifiers, joins plain words and stays safe", () => {
  expect(termQuery("specEditedSince")).toBe("(spec <-> edited <-> since)");
  expect(termQuery("forge.checkTimeoutMs limit")).toBe("(forge <-> check <-> timeout <-> ms)");
  expect(termQuery("Why does the nightly backup fail?")).toBe("(nightly) & (backup) & (fail)");
  expect(termQuery("run42a or v1_2")).toBe("(run42a)");
  expect(termQuery("getUserName get_user_name GetUserName")).toBe("(get <-> user <-> name)");
  expect(termQuery("e.g. the backup fails")).toBe("(backup) & (fails)");
  expect(termQuery("i.e. etc. vs backup")).toBe("(backup)");
  expect(termQuery("upgrade to 2.0 broke login")).toBe("(upgrade) & (2 <-> 0) & (broke) & (login)");
  expect(termQuery("why knowledge.ts and src/db fail")).toBe("(knowledge <-> ts) | (src <-> db)");
  expect(termQuery("a.ts 10.20 broke")).toBe("(a <-> ts) & (10 <-> 20) & (broke)");
  expect(termQuery("donn\u00e9es Stra\u00dfe")).toBe("(donn\u00e9es) & (stra\u00dfe)");
  expect(termQuery("\u041f\u0440\u0438\u0432\u0435\u0442 \u0939\u093f\u0928\u094d\u0926\u0940")).toBe("(\u041f\u0440\u0438\u0432\u0435\u0442) & (\u0939\u093f\u0928\u094d\u0926\u0940)");
  const names = Array.from({ length: 12 }, (_, i) => `nameNo${i}`).join(" ");
  expect(termQuery(names)!.split(" | ")).toHaveLength(8);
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

test("a question that cannot be embedded is answered by exact words alone, with one log line", async () => {
  const name = `wordsOnly${Date.now()}`;
  const ref = `words-${name}`;
  await upsertSourceDoc("repo", ref, `set ${name} before the run`, emb);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const failing = { model: "fake", dim: 1024, embed: async (): Promise<number[][]> => { throw new Error("the local embedding model is not ready"); } };

  const hits = await searchKnowledge(`what is ${name}`, { limit: 20 }, failing);

  expect(hits.map((h) => [h.sourceRef, h.exact, h.score])).toEqual([[ref, true, 0]]);
  expect(warn.mock.calls).toEqual([["knowledge: the question has no vector: the local embedding model is not ready"]]);
  warn.mockRestore();
});

test("a row of another vector space of the same width never appears by meaning", async () => {
  const name = `otherSpace${Date.now()}`;
  const ref = `space-${name}`;
  const content = `set ${name} before the run`;
  await upsertSourceDoc("repo", ref, content, emb);
  const other = { model: "other", dim: 2048, embed: (texts: string[]) => emb.embed(texts) };
  const mine = async (query: string) => (await searchKnowledge(query, { limit: 20 }, other)).filter((h) => h.sourceRef === ref);

  expect(await mine(content.replace(name, "nothing"))).toEqual([]);
  expect((await mine(name)).map((h) => [h.exact, h.score])).toEqual([[true, 0]]);
});

test("with a Voyage key a search question stays on this computer", async () => {
  const local = new FakeEmbedder(1024);
  const asked = vi.spyOn(local as { embed: (t: string[], as?: "query") => Promise<number[][]> }, "embed");
  const fetchMock = vi.fn();
  vi.stubEnv("VOYAGE_API_KEY", "k");
  vi.stubGlobal("fetch", fetchMock);
  try {
    const hybrid = new HybridEmbedder(local);
    await searchKnowledge("where is it", {}, hybrid);
    await recallBlock("where is the deployment script", {}, hybrid); // a question without content starts no search
    expect(fetchMock).not.toHaveBeenCalled();
    expect(asked.mock.calls.length).toBe(2);
    for (const [, as] of asked.mock.calls) expect(as).toBe("query");
  } finally {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  }
});

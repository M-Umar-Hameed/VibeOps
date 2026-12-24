import { expect, test } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { db } from "../src/db/client.js";
import { embeddings } from "../src/db/schema.js";
import { appendSourceDoc, upsertSourceDoc, getKnowledgeSource, prepareSourceDoc, writeSourceDoc } from "../src/services/knowledge.js";
import { ConflictError } from "../src/services/errors.js";
import { reindexFile } from "../src/ingest/watch.js";
import { FakeEmbedder } from "../src/knowledge/embedder.js";
import { snapshot } from "../src/services/metrics.js";

const emb = new FakeEmbedder(1024);
const embedCount = () => snapshot().counters["embed.chunks"] ?? 0;
const uniqRef = (p: string) => `${p}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
// chunkMarkdown flushes at each heading, so this yields one chunk per entry.
const doc = (parts: string[]) => parts.map((c, i) => `# H${i}\n${c}`).join("\n\n");

async function rows(kind: "repo" | "session", ref: string) {
  return db.select({ id: embeddings.id, chunkIndex: embeddings.chunkIndex, content: embeddings.content })
    .from(embeddings).where(and(eq(embeddings.sourceKind, kind), eq(embeddings.sourceRef, ref)));
}

test("append: re-ingest with one appended chunk embeds exactly 1, reuses 3, deletes 0", async () => {
  const ref = uniqRef("inc-append");
  const base = ["alpha one", "bravo two", "charlie three"];
  const b1 = embedCount();
  const n1 = await upsertSourceDoc("repo", ref, doc(base), emb);
  expect(embedCount() - b1).toBe(3);
  expect(n1).toBe(3);
  const before = await rows("repo", ref);
  expect(before.length).toBe(3);
  const idsBefore = new Set(before.map((r) => r.id));

  const b2 = embedCount();
  const n2 = await upsertSourceDoc("repo", ref, doc([...base, "delta four"]), emb);
  expect(embedCount() - b2).toBe(1); // mutation probe: delete-all-embed-all => 4, fails here
  expect(n2).toBe(1);
  const after = await rows("repo", ref);
  expect(after.length).toBe(4);
  expect(after.filter((r) => idsBefore.has(r.id)).length).toBe(3); // 3 reused, 0 deleted
});

test("edit middle chunk: exactly 1 delete + 1 embed; outer two row ids unchanged", async () => {
  const ref = uniqRef("inc-mid");
  await upsertSourceDoc("repo", ref, doc(["alpha one", "bravo two", "charlie three"]), emb);
  const before = await rows("repo", ref);
  const idAt = (i: number) => before.find((r) => r.chunkIndex === i)!.id;
  const id0 = idAt(0), id1 = idAt(1), id2 = idAt(2);

  const b = embedCount();
  const n = await upsertSourceDoc("repo", ref, doc(["alpha one", "bravo TWO changed", "charlie three"]), emb);
  expect(embedCount() - b).toBe(1);
  expect(n).toBe(1);
  const after = await rows("repo", ref);
  expect(after.length).toBe(3);
  expect(after.find((r) => r.chunkIndex === 0)!.id).toBe(id0);
  expect(after.find((r) => r.chunkIndex === 2)!.id).toBe(id2);
  expect(after.find((r) => r.chunkIndex === 1)!.id).not.toBe(id1); // middle replaced
});

test("re-ingest identical doc embeds nothing", async () => {
  const ref = uniqRef("inc-idem");
  const d = doc(["alpha one", "bravo two", "charlie three"]);
  await upsertSourceDoc("repo", ref, d, emb);
  const b = embedCount();
  const n = await upsertSourceDoc("repo", ref, d, emb);
  expect(embedCount() - b).toBe(0);
  expect(n).toBe(0);
});

test("document order preserved after incremental re-ingest", async () => {
  const ref = uniqRef("inc-order");
  await upsertSourceDoc("session", ref, doc(["first aaa", "second bbb", "third ccc"]), emb);
  await upsertSourceDoc("session", ref, doc(["first aaa", "second CHANGED", "third ccc", "fourth ddd"]), emb);
  const text = await getKnowledgeSource("session", ref); // reassembles by chunkIndex
  const iF = text.indexOf("first aaa"), iC = text.indexOf("second CHANGED");
  const iT = text.indexOf("third ccc"), iD = text.indexOf("fourth ddd");
  expect(iF).toBeGreaterThanOrEqual(0);
  expect(iF).toBeLessThan(iC);
  expect(iC).toBeLessThan(iT);
  expect(iT).toBeLessThan(iD);
});

// xmin is the id of the transaction that wrote a row version, so it changes
// whenever a row is rewritten, even with identical values.
async function rowVersions(kind: "repo" | "session", ref: string) {
  return db.select({ id: embeddings.id, xmin: sql<string>`xmin::text` })
    .from(embeddings).where(and(eq(embeddings.sourceKind, kind), eq(embeddings.sourceRef, ref)))
    .orderBy(embeddings.chunkIndex);
}

test("re-ingest identical doc rewrites no rows", async () => {
  const ref = uniqRef("inc-norewrite");
  const d = doc(["alpha one", "bravo two", "charlie three"]);
  await upsertSourceDoc("repo", ref, d, emb);
  const before = await rowVersions("repo", ref);
  expect(before.length).toBe(3);
  await upsertSourceDoc("repo", ref, d, emb);
  expect(await rowVersions("repo", ref)).toEqual(before);
});

test("changed doc spanning several write batches: chunk 0 carries the new hash", async () => {
  const ref = uniqRef("inc-batches");
  const parts = Array.from({ length: 25 }, (_, i) => `part ${i} body`);
  await upsertSourceDoc("repo", ref, doc(parts), emb, "hash-1");
  const n = await upsertSourceDoc("repo", ref, doc([...parts, "appended tail"]), emb, "hash-2");
  expect(n).toBe(1);
  const stored = await db.select({ h: embeddings.contentHash, i: embeddings.chunkIndex }).from(embeddings)
    .where(and(eq(embeddings.sourceKind, "repo"), eq(embeddings.sourceRef, ref)));
  expect(stored.length).toBe(26);
  expect(stored.find((r) => r.i === 0)!.h).toBe("hash-2");
});

test("other queries run while a large document is written", async () => {
  const ref = uniqRef("inc-interleave");
  const text = doc(Array.from({ length: 60 }, (_, i) => `body ${i}`));
  let done = false;
  const p = upsertSourceDoc("repo", ref, text, emb).finally(() => { done = true; });
  const counts: number[] = [];
  const countRows = async () => (await db.select({ c: sql<number>`count(*)::int` }).from(embeddings)
    .where(and(eq(embeddings.sourceKind, "repo"), eq(embeddings.sourceRef, ref))))[0].c;
  while (!done) {
    counts.push(await countRows());
    await new Promise((r) => setImmediate(r));
  }
  await p;
  const final = await countRows();
  expect(final).toBe(60);
  expect(counts.some((c) => c > 0 && c < final)).toBe(true);
});

test("a document that was cut off while it was written is indexed again", async () => {
  const dir = mkdtempSync(join(tmpdir(), "knowledge-cutoff-"));
  try {
    const ref = uniqRef("inc-cutoff");
    const path = join(dir, "doc.md");
    const parts = Array.from({ length: 30 }, (_, i) => `part ${i} body`);
    writeFileSync(path, doc(parts));
    // One vector of the wrong length in the middle: its insert fails.
    const bad = {
      model: "fake",
      dim: 1024,
      embed: async (texts: string[]) => {
        const v = await emb.embed(texts);
        v[Math.floor(v.length / 2)] = [1, 2, 3];
        return v;
      },
    };
    await expect(reindexFile(path, bad, ref)).rejects.toThrow();
    expect(await reindexFile(path, emb, ref)).toBe(true);
    const stored = await db.select({ id: embeddings.id }).from(embeddings)
      .where(and(eq(embeddings.sourceKind, "vault"), eq(embeddings.sourceRef, ref)));
    expect(stored.length).toBe(30);
    expect(await reindexFile(path, emb, ref)).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a write that the database refuses keeps the old rows, and the next run completes it", async () => {
  const ref = uniqRef("inc-refused");
  const parts = (word: string, from: number, to: number) => Array.from({ length: to - from }, (_, i) => `# H${from + i}\n${word}`);
  const stored = async () => (await rows("repo", ref)).sort((a, b) => a.chunkIndex - b.chunkIndex).map((r) => r.content);
  await upsertSourceDoc("repo", ref, parts("old", 0, 30).join("\n\n"), emb);

  // Shorter, and every part has changed. Part 0 is written last, and its vector has the wrong length.
  const text = parts("new", 0, 15).join("\n\n");
  const bad = { model: "fake", dim: 1024, embed: async (texts: string[]) => [[1, 2, 3], ...(await emb.embed(texts.slice(1)))] };
  await expect(upsertSourceDoc("repo", ref, text, bad)).rejects.toThrow();
  expect(await stored()).toEqual([...parts("old", 0, 10), ...parts("new", 10, 15), ...parts("old", 15, 30)]);

  await upsertSourceDoc("repo", ref, text, emb);
  expect(await stored()).toEqual(parts("new", 0, 15));
});

test("a refused step in the middle of a write keeps the rows of that step", async () => {
  const ref = uniqRef("inc-step");
  const parts = (word: string, from: number, to: number) => Array.from({ length: to - from }, (_, i) => `# H${from + i}\n${word}`);
  await upsertSourceDoc("repo", ref, parts("old", 0, 30).join("\n\n"), emb);
  // Parts 20 to 29 are written first, then 10 to 19, then 0 to 9.
  const bad = { model: "fake", dim: 1024, embed: async (texts: string[]) => (await emb.embed(texts)).map((v, i) => (i === 15 ? [1, 2, 3] : v)) };
  await expect(upsertSourceDoc("repo", ref, parts("new", 0, 30).join("\n\n"), bad)).rejects.toThrow();
  const stored = (await rows("repo", ref)).sort((a, b) => a.chunkIndex - b.chunkIndex).map((r) => r.content);
  expect(stored).toEqual([...parts("old", 0, 20), ...parts("new", 20, 30)]);
});

test("a late write of an older text fails and leaves the newer rows", async () => {
  const ref = uniqRef("inc-late");
  await upsertSourceDoc("session", ref, doc(["first"]), emb);
  // While the older text embeds, the newer one is written.
  const slow = {
    model: "fake",
    dim: 1024,
    embed: async (texts: string[]) => {
      await upsertSourceDoc("session", ref, doc(["newer"]), emb);
      return emb.embed(texts);
    },
  };
  await expect(upsertSourceDoc("session", ref, doc(["older"]), slow)).rejects.toThrow();
  expect((await rows("session", ref)).map((r) => r.content)).toEqual(["# H0\nnewer"]);
});

test.each([["the first part has changed", 0], ["the first part is unchanged", 1]])("a file that goes back to its old text after a refused write is indexed again: %s", async (_which, from) => {
  const dir = mkdtempSync(join(tmpdir(), "knowledge-revert-"));
  try {
    const ref = uniqRef("inc-revert");
    const path = join(dir, "doc.md");
    const old = Array.from({ length: 25 }, (_, i) => `old ${i}`);
    writeFileSync(path, doc(old));
    expect(await reindexFile(path, emb, ref)).toBe(true);

    writeFileSync(path, doc(old.map((s, i) => (i < from ? s : `new ${i}`))));
    // Some parts are written before the one whose vector has the wrong length.
    const bad = {
      model: "fake",
      dim: 1024,
      embed: async (texts: string[]) => {
        const v = await emb.embed(texts);
        v[from ? 12 : 0] = [1, 2, 3];
        return v;
      },
    };
    await expect(reindexFile(path, bad, ref)).rejects.toThrow();

    writeFileSync(path, doc(old));
    expect(await reindexFile(path, emb, ref)).toBe(true);
    const stored = await db.select({ content: embeddings.content }).from(embeddings)
      .where(and(eq(embeddings.sourceKind, "vault"), eq(embeddings.sourceRef, ref))).orderBy(embeddings.chunkIndex);
    expect(stored.map((r) => r.content)).toEqual(old.map((s, i) => `# H${i}\n${s}`));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a write whose reused rows were replaced meanwhile fails, and the next run repairs the document", async () => {
  const dir = mkdtempSync(join(tmpdir(), "knowledge-overlap-"));
  try {
    const ref = uniqRef("inc-overlap");
    const path = join(dir, "doc.md");
    writeFileSync(path, doc(["a", "b", "c"]));
    await reindexFile(path, emb, ref);

    // While the newer text embeds, an older write ends that changes b and drops c.
    writeFileSync(path, doc(["a", "b", "c new"]));
    const slow = {
      model: "fake",
      dim: 1024,
      embed: async (texts: string[]) => {
        await upsertSourceDoc("vault", ref, doc(["a", "b old"]), emb);
        return emb.embed(texts);
      },
    };
    await expect(reindexFile(path, slow, ref)).rejects.toThrow("another write has changed this document");
    expect(await reindexFile(path, emb, ref)).toBe(true);
    const stored = await db.select({ content: embeddings.content }).from(embeddings)
      .where(and(eq(embeddings.sourceKind, "vault"), eq(embeddings.sourceRef, ref))).orderBy(embeddings.chunkIndex);
    expect(stored.map((r) => r.content)).toEqual(["# H0\na", "# H1\nb", "# H2\nc new"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("other queries run while a large append is written", async () => {
  const ref = uniqRef("inc-append-interleave");
  await upsertSourceDoc("session", ref, doc(["first"]), emb);
  const text = doc(Array.from({ length: 60 }, (_, i) => `body ${i}`));
  let done = false;
  const p = appendSourceDoc("session", ref, text, emb).finally(() => { done = true; });
  const counts: number[] = [];
  while (!done) {
    counts.push((await rows("session", ref)).length);
    await new Promise((r) => setImmediate(r));
  }
  await p;
  expect((await rows("session", ref)).length).toBe(61);
  expect(counts.some((c) => c > 1 && c < 61)).toBe(true);
});

test("a failed append leaves no rows behind, so its retry stores every part once", async () => {
  const ref = uniqRef("inc-append-cutoff");
  await upsertSourceDoc("session", ref, doc(["first"]), emb);
  const text = doc(Array.from({ length: 30 }, (_, i) => `part ${i} body`));
  // One vector of the wrong length near the end: its insert fails after others were written.
  const bad = {
    model: "fake",
    dim: 1024,
    embed: async (texts: string[]) => {
      const v = await emb.embed(texts);
      v[v.length - 1] = [1, 2, 3];
      return v;
    },
  };
  await expect(appendSourceDoc("session", ref, text, bad)).rejects.toThrow();
  expect((await rows("session", ref)).map((r) => r.content)).toEqual(["# H0\nfirst"]);
  await appendSourceDoc("session", ref, text, emb);
  const stored = await rows("session", ref);
  expect(stored.length).toBe(31);
  expect(new Set(stored.map((r) => r.chunkIndex)).size).toBe(31);
});

test("a failed append keeps the rows that another append wrote to the same ref", async () => {
  const ref = uniqRef("inc-append-overlap");
  await upsertSourceDoc("session", ref, doc(["first"]), emb);
  // While the first append embeds, a second one takes the same chunk indexes.
  const slow = {
    model: "fake",
    dim: 1024,
    embed: async (texts: string[]) => {
      await appendSourceDoc("session", ref, doc(["other"]), emb);
      return emb.embed(texts);
    },
  };
  await expect(appendSourceDoc("session", ref, doc(["mine"]), slow)).rejects.toThrow();
  expect((await rows("session", ref)).map((r) => r.content).sort()).toEqual(["# H0\nfirst", "# H0\nother"]);
});

test("adding to a document leaves its unchanged parts alone", async () => {
  const ref = uniqRef("inc-grow");
  const parts = Array.from({ length: 30 }, (_, i) => `part ${i} body`);
  await upsertSourceDoc("repo", ref, doc(parts), emb);
  const before = await rowVersions("repo", ref);
  await upsertSourceDoc("repo", ref, `${doc(parts)}\nand more\n\n# H30\nnew part`, emb);
  const after = new Map((await rowVersions("repo", ref)).map((r) => [r.id, r.xmin]));
  expect(after.size).toBe(31);
  // Part 0 gets the new hash; part 29 is replaced; all others keep their row version.
  expect(before.slice(1, 29).filter((r) => after.get(r.id) !== r.xmin)).toEqual([]);
});

test("a document that moves to another project takes all its rows along", async () => {
  const ref = uniqRef("inc-move");
  const parts = Array.from({ length: 15 }, (_, i) => `part ${i} body`);
  const [from, to] = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"];
  await upsertSourceDoc("repo", ref, doc(parts), emb, undefined, from);
  await upsertSourceDoc("repo", ref, doc(parts), emb, undefined, to);
  const stored = await db.select({ p: embeddings.projectId }).from(embeddings)
    .where(and(eq(embeddings.sourceKind, "repo"), eq(embeddings.sourceRef, ref)));
  expect(stored.map((r) => r.p)).toEqual(Array(15).fill(to));
});

test("of two writers at the same time one gets a conflict and the document is whole", async () => {
  const ref = uniqRef("inc-two");
  const base = Array.from({ length: 15 }, (_, i) => `part ${i} body`);
  await upsertSourceDoc("repo", ref, doc(base), emb);
  const slow = {
    model: "fake",
    dim: 1024,
    embed: async (texts: string[]) => {
      await upsertSourceDoc("repo", ref, doc([...base, "theirs"]), emb);
      return emb.embed(texts);
    },
  };
  await expect(upsertSourceDoc("repo", ref, doc(base.map((b, i) => (i === 0 ? "mine" : b))), slow)).rejects.toThrow("another write has changed this document");
  expect((await rows("repo", ref)).sort((a, b) => a.chunkIndex - b.chunkIndex).map((r) => r.content))
    .toEqual([...base, "theirs"].map((s, i) => `# H${i}\n${s}`));
});

test("two prepared writes that both append a new part at the same index: first wins, second gets ConflictError", async () => {
  const ref = uniqRef("inc-two-append");
  const base = ["alpha", "bravo"];
  await upsertSourceDoc("repo", ref, doc(base), emb);

  const p1 = await prepareSourceDoc("repo", ref, doc([...base, "first"]));
  const p2 = await prepareSourceDoc("repo", ref, doc([...base, "second"]));
  const v1 = await emb.embed(p1.newChunks.map((c) => c.content));
  const v2 = await emb.embed(p2.newChunks.map((c) => c.content));

  await expect(writeSourceDoc(p1, v1, emb)).resolves.toBe(1);
  await expect(writeSourceDoc(p2, v2, emb)).rejects.toThrow(ConflictError);

  const stored = (await rows("repo", ref)).sort((a, b) => a.chunkIndex - b.chunkIndex).map((r) => r.content);
  expect(stored).toEqual([...base, "first"].map((s, i) => `# H${i}\n${s}`));
});

import { and, eq } from "drizzle-orm";
import { expect, test, vi } from "vitest";
import { db } from "../src/db/client.js";
import { embeddings } from "../src/db/schema.js";
import { FakeEmbedder, type Embedder } from "../src/knowledge/embedder.js";
import { createActor } from "../src/services/actors.js";
import { countOldRows, searchKnowledge, similarSources } from "../src/services/knowledge.js";
import { saveNote, similarActiveDecisions, sweepUnindexedNotes, updateNote } from "../src/services/notes.js";

const uniq = () => `w${Math.random().toString(36).slice(2, 12)}`;
const rows = (id: string) => db.select({ dim: embeddings.dim, content: embeddings.content }).from(embeddings)
  .where(and(eq(embeddings.sourceKind, "note"), eq(embeddings.sourceRef, id)));
const actorId = async () => (await createActor({ name: uniq(), kind: "agent" })).actor.id;
// The model is not there: a question is refused, a document waits.
const notReady: Embedder = { model: "voyage-4-family", dim: 2048, embed: (_t, as) => as ? Promise.reject(new Error("not ready")) : new Promise(() => {}) };

test("a note is found by its words before the model is ready, and gets its vector later", async () => {
  const word = uniq();
  const note = await saveNote(await actorId(), { body: `We deploy ${word} on Tuesday`, scope: "global" }, notReady);
  expect(note.indexed).toBe(false);
  const [hit] = await searchKnowledge(word, {}, notReady);
  expect(hit).toMatchObject({ sourceRef: note.id, exact: true });
  await sweepUnindexedNotes(new FakeEmbedder());
  expect((await rows(note.id)).map((r) => r.dim)).toEqual([1024]);
});

test("a changed note is found by its new words at once, an unchanged one keeps its vector", async () => {
  const actor = await actorId(), old = uniq(), fresh = uniq();
  const note = await saveNote(actor, { body: `about ${old}`, scope: "global" }, new FakeEmbedder());
  expect(note.indexed).toBe(true);
  void updateNote(actor, note.id, note.version, { body: `about ${fresh}` }, notReady).catch(() => {});
  await vi.waitFor(async () => expect((await rows(note.id)).map((r) => [r.dim, r.content])).toEqual([[0, `about ${fresh}`]]), { timeout: 5_000 });
  const same = await saveNote(actor, { body: `about ${uniq()}`, scope: "global" }, new FakeEmbedder());
  void updateNote(actor, same.id, same.version, { domain: "only-the-domain" }, notReady).catch(() => {});
  await new Promise((r) => setTimeout(r, 300));
  expect((await rows(same.id)).map((r) => r.dim)).toEqual([1024]);
});

test("a note without a vector is similar to nothing and no part of an old space", async () => {
  const actor = await actorId();
  await saveNote(actor, { body: `decision ${uniq()}`, scope: "global", kind: "decision" }, new FakeEmbedder());
  const before = await countOldRows();
  const note = await saveNote(actor, { body: `decision ${uniq()}`, scope: "global", kind: "decision" }, notReady);
  const other = await saveNote(actor, { body: `decision ${uniq()}`, scope: "global", kind: "decision" }, notReady);
  expect(other.id).not.toBe(note.id);
  expect(await similarActiveDecisions(note)).toEqual([]);
  expect(await similarSources("note", note.id)).toEqual([]);
  expect(await countOldRows()).toBe(before);
});

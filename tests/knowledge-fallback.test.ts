import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  FakeEmbedder, VoyageWithLocalFallback, padTo, resetVoyageFallback, type Embedder,
} from "../src/knowledge/embedder.js";
import { SharedVectorEmbedder, withRef } from "./helpers/shared-vector-embedder.js";
import {
  FIRST_ID, fileHash, repairFallbackRows, searchKnowledge, upsertSourceDoc, upsertSourceDocsBatched,
} from "../src/services/knowledge.js";
import { db } from "../src/db/client.js";
import { embeddings } from "../src/db/schema.js";
import { createActor } from "../src/services/actors.js";
import { saveNote } from "../src/services/notes.js";
import { createProject } from "../src/services/projects.js";
import { redactSecrets } from "../src/forge/redact.js";

beforeEach(() => { resetVoyageFallback(); vi.spyOn(console, "warn").mockImplementation(() => {}); });
afterEach(() => { vi.restoreAllMocks(); resetVoyageFallback(); });

// Model names of its own for every test, so that a repair never touches the rows of another one.
function setup() {
  const uniq = randomUUID().slice(0, 8);
  const local = Object.assign(new FakeEmbedder(300), { model: `local-${uniq}` });
  const plain = local.embed.bind(local);
  local.embed = async (texts) => (await plain(texts)).map((v) => padTo(v, 1024));
  const voyage = Object.assign(new SharedVectorEmbedder(1024), { model: `voyage-${uniq}` });
  const real = voyage.embed.bind(voyage);
  // The second parameter is in the signature so that the calls record it.
  const sent = vi.spyOn(voyage as Embedder, "embed").mockImplementation((texts: string[], _background?: boolean) => real(texts));
  const w = new VoyageWithLocalFallback(voyage, () => local);
  const startFallback = async () => {
    sent.mockRejectedValueOnce(new Error("voyage embed failed: 503"));
    await w.embed(["probe"]);
    sent.mockClear();
  };
  return { uniq, local, voyage, real, sent, w, startFallback };
}

const rowsOf = (ref: string) => db.select().from(embeddings).where(eq(embeddings.sourceRef, ref));
const stored = (v: number[]) => v.map(Math.fround);
const byId = async (ref: string) => (await rowsOf(ref)).sort((a, b) => (a.id < b.id ? -1 : 1));

async function newProject(uniq: string) {
  return createProject({ key: `kf-${uniq}`, name: "Fallback" });
}

async function seed(kind: "session" | "chat" | "repo", ref: string, model: string, vecs: number[][], contents: string[] = []) {
  await db.insert(embeddings).values(vecs.map((embedding, i) => ({
    sourceKind: kind, sourceRef: ref, chunkIndex: i, content: contents[i] ?? `${ref} part ${i}`, embedding,
    model, dim: 300, contentHash: fileHash(`${ref} ${i}`),
  })));
}

test("a note saved during the fallback is embedded again after the fallback ends", async () => {
  const { uniq, local, voyage, w, startFallback } = setup();
  const project = await newProject(uniq);
  const { actor } = await createActor({ name: `kf-note-${uniq}`, kind: "agent" });
  const body = "the backup of the database runs each night";
  await startFallback();
  const note = await saveNote(actor.id, { body, scope: "project", refId: project.id }, w);
  const [before] = await rowsOf(note.id);
  expect([before.model, before.dim]).toEqual([local.model, 300]);

  resetVoyageFallback();
  expect(await repairFallbackRows(w)).toBe(1);

  const [after] = await rowsOf(note.id);
  expect(after.id).toBe(before.id);
  expect([after.model, after.dim]).toEqual([voyage.model, 1024]);
  expect(stored(after.embedding)).toEqual(stored((await new FakeEmbedder(1024).embed([body]))[0]));
  const hit = (await searchKnowledge(withRef(body, "x"), { projectId: project.id }, w)).find((h) => h.sourceRef === note.id);
  expect(hit).toBeDefined();
  expect(hit).not.toHaveProperty("exact");
});

test("a repo document embedded during the fallback is not skipped", async () => {
  const { uniq, local, voyage, sent, w, startFallback } = setup();
  const project = await newProject(uniq);
  const ref = `${project.id}:docs/restore.md`;
  const text = "restore the database from the newest copy";
  const index = () => upsertSourceDoc("repo", ref, text, w, undefined, project.id);
  await startFallback();
  await index();
  const [before] = await rowsOf(ref);
  expect([before.model, before.dim]).toEqual([local.model, 300]);

  resetVoyageFallback();
  expect(await repairFallbackRows(w)).toBe(1);

  const [after] = await rowsOf(ref);
  expect(after.id).toBe(before.id);
  expect([after.model, after.dim]).toEqual([voyage.model, 1024]);
  expect(stored(after.embedding)).toEqual(stored((await new FakeEmbedder(1024).embed([text]))[0]));
  sent.mockClear();
  expect(await index()).toBe(0);
  expect(sent).not.toHaveBeenCalled();
  const hit = (await searchKnowledge(withRef(text, "x"), { projectId: project.id }, w)).find((h) => h.sourceRef === ref);
  expect(hit).toBeDefined();
  expect(hit).not.toHaveProperty("exact");
});

test("a search during the fallback finds a note by its exact words", async () => {
  const { uniq, w, startFallback } = setup();
  const project = await newProject(uniq);
  const { actor } = await createActor({ name: `kf-words-${uniq}`, kind: "agent" });
  const name = `restoreTarget${Date.now()}`;
  const note = await saveNote(actor.id, { body: `set ${name} before the run`, scope: "project", refId: project.id }, w);
  await startFallback();

  const hits = await searchKnowledge(`what is ${name}`, { projectId: project.id }, w);
  expect(hits.find((h) => h.sourceRef === note.id)?.exact).toBe(true);
});

test("a Voyage vector under the local label only gets its label back", async () => {
  const { uniq, local, voyage, sent, w } = setup();
  const full = (await new FakeEmbedder(1024).embed([`full ${uniq}`]))[0];
  const [padded] = await local.embed([`padded ${uniq}`]);
  await seed("session", `full-${uniq}`, local.model, [full]);
  await seed("session", `session-${uniq}`, local.model, [padded]);
  await seed("chat", `chat-${uniq}`, local.model, [padded]);

  expect(await repairFallbackRows(w)).toBe(3);

  const [relabelled] = await rowsOf(`full-${uniq}`);
  expect([relabelled.model, relabelled.dim]).toEqual([voyage.model, 1024]);
  expect(stored(relabelled.embedding)).toEqual(stored(full));
  const refs = [`session-${uniq}`, `chat-${uniq}`];
  for (const ref of refs) {
    const [row] = await rowsOf(ref);
    expect([row.model, row.dim]).toEqual([voyage.model, 1024]);
    expect(stored(row.embedding)).toEqual(stored((await new FakeEmbedder(1024).embed([`${ref} part 0`]))[0]));
  }
  expect(sent).toHaveBeenCalledTimes(1);
  expect([...sent.mock.calls[0][0]].sort()).toEqual(refs.map((ref) => `${ref} part 0`).sort());
});

test("a text that Voyage refuses does not keep other rows hidden", async () => {
  const { uniq, local, voyage, real, sent, w } = setup();
  const ref = `refused-${uniq}`;
  // Each row is a request of its own, and the refused one is the first.
  const contents = [1, 2, 3].map((n) => `${"word ".repeat(3_000)}${uniq} ${n}`);
  await seed("repo", ref, local.model, await local.embed(contents), contents);
  const before = (await byId(ref))[0];
  const refused = before.content;
  sent.mockImplementation(async (texts: string[]) => (await real(texts)).map((v, i) => (texts[i] === refused ? [] : v)));

  expect(await repairFallbackRows(w)).toBe(2);

  const rows = await rowsOf(ref);
  expect(rows.filter((r) => r.content !== refused).map((r) => r.model)).toEqual([voyage.model, voyage.model]);
  expect(rows.find((r) => r.content === refused)).toEqual(before);
  expect(sent.mock.calls.map(([texts]) => texts.length)).toEqual([1, 1, 1]);

  sent.mockClear();
  expect(await repairFallbackRows(w)).toBe(0);
  expect(sent.mock.calls.map(([texts]) => texts)).toEqual([[refused]]);
});

test("a run ends when Voyage refuses every text", async () => {
  const { uniq, local, sent, w } = setup();
  const ref = `none-${uniq}`;
  await seed("repo", ref, local.model, await local.embed(Array.from({ length: 40 }, (_, i) => `${uniq} ${i}`)));
  sent.mockImplementation(async (texts: string[]) => texts.map(() => []));

  expect(await repairFallbackRows(w)).toBe(0);
  expect(sent).toHaveBeenCalledTimes(1);
});

test("an outage in the middle ends the repair, and the next run does the rest", async () => {
  const { uniq, local, voyage, real, sent, w } = setup();
  const ref = `many-${uniq}`;
  await seed("repo", ref, local.model, await local.embed(Array.from({ length: 40 }, (_, i) => `${uniq} ${i}`)));
  sent.mockImplementationOnce(real).mockRejectedValueOnce(new Error("voyage embed failed: 503"));
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const next = { id: FIRST_ID, requests: Infinity };

  await expect(repairFallbackRows(w, next)).rejects.toThrow("voyage embed failed: 503");
  expect(next.requests).toBe(Infinity);
  expect(log).toHaveBeenCalledWith("knowledge: 32 parts that the local model had indexed now have Voyage vectors");
  const rows = await rowsOf(ref);
  expect(rows.filter((r) => r.model === voyage.model)).toHaveLength(32);
  const left = rows.filter((r) => r.model === local.model).map((r) => r.content).sort();
  expect(left).toHaveLength(8);

  sent.mockClear();
  expect(await repairFallbackRows(w)).toBe(8);
  expect(sent).toHaveBeenCalledTimes(1);
  expect([...sent.mock.calls[0][0]].sort()).toEqual(left);
  expect(sent.mock.calls[0][1]).toBe(true);
  const done = await db.select({ id: embeddings.id }).from(embeddings)
    .where(and(eq(embeddings.sourceRef, ref), eq(embeddings.model, voyage.model)));
  expect(done).toHaveLength(40);
});

test("a secret in the text is masked before it is sent", async () => {
  const { uniq, local, sent, w } = setup();
  const ref = `secret-${uniq}`;
  const token = "ghp_" + "a1B2".repeat(9);
  const letters = "QWERTYUIOPASDFGHJK".repeat(2);
  // The second secret lies across the cut at 20,000 characters.
  const contents = [`${uniq} use ${token} here`, `${"word ".repeat(3_996)}{"token": "${letters}"}`];
  await seed("repo", ref, local.model, await local.embed(contents), contents);

  expect(await repairFallbackRows(w)).toBe(2);

  const texts = sent.mock.calls.flatMap(([t]) => t);
  expect(texts.sort()).toEqual([redactSecrets(contents[0]), redactSecrets(contents[1]).slice(0, -1_000)].sort());
  expect(texts).toContain(`${uniq} use [redacted] here`);
  expect(texts.join("\n")).not.toContain(letters.slice(0, 8));
});

test("masking that shortens a text does not bring half a secret from its end into the request", async () => {
  const { uniq, local, sent, w } = setup();
  const ref = `half-${uniq}`;
  const key = `-----BEGIN PRIVATE KEY-----\n${"k1K2".repeat(400)}\n-----END PRIVATE KEY-----\n`;
  const token = "ghp_" + "a1B2".repeat(9);
  // The repair reads 21,000 characters, and the token begins 20 before that.
  const content = `${`${key}${uniq} `.padEnd(20_979, "word ")} ${token} end`;
  expect(content.indexOf(token)).toBe(20_980);
  await seed("repo", ref, local.model, await local.embed([content]), [content]);

  expect(await repairFallbackRows(w)).toBe(1);

  const [text] = sent.mock.calls[0][0];
  expect(text).toContain("[redacted]");
  expect(text).toContain("word word");
  expect(text).not.toContain(token.slice(0, 8));
});

test("one request holds at most 20,000 characters", async () => {
  const { uniq, local, sent, w } = setup();
  const ref = `size-${uniq}`;
  const contents = [15_000, 15_000, 15_000, 150_000].map((n, i) => `${uniq} ${i} `.padEnd(n, "word "));
  await seed("repo", ref, local.model, await local.embed(contents), contents);

  expect(await repairFallbackRows(w)).toBe(4);

  expect(sent.mock.calls.map(([t]) => t.length)).toEqual([1, 1, 1, 1]);
  expect(sent.mock.calls.map(([t]) => t[0].length).sort()).toEqual([15_000, 15_000, 15_000, 20_000]);
});

test("after a 429 each run sends one request", async () => {
  const { uniq, local, voyage, sent, w } = setup();
  const ref = `limit-${uniq}`;
  await seed("repo", ref, local.model, await local.embed(Array.from({ length: 70 }, (_, i) => `${uniq} ${i}`)));
  const next = { id: FIRST_ID, requests: Infinity };
  sent.mockRejectedValueOnce(new Error("voyage embed failed: 429"));
  const run = async () => {
    sent.mockClear();
    const done = await repairFallbackRows(w, next);
    return [done, sent.mock.calls.length];
  };
  const repaired = async () => (await byId(ref)).map((r) => r.model === voyage.model);
  const where = (from: number, to: number) => Array.from({ length: 70 }, (_, i) => i >= from && i < to);

  await expect(repairFallbackRows(w, next)).rejects.toThrow("voyage embed failed: 429");
  expect(await run()).toEqual([32, 1]);
  expect(await repaired()).toEqual(where(32, 64));
  expect(await run()).toEqual([6, 1]);
  expect(await repaired()).toEqual(where(32, 70));
  expect(await run()).toEqual([0, 0]);
  expect(await run()).toEqual([32, 1]);
  expect(await repaired()).toEqual(where(0, 70));
});

test("a run starts where the last one stopped", async () => {
  const { uniq, local, voyage, real, sent, w } = setup();
  const ref = `resume-${uniq}`;
  await seed("repo", ref, local.model, await local.embed(Array.from({ length: 40 }, (_, i) => `${uniq} ${i}`)));
  const next = { id: FIRST_ID, requests: Infinity };
  sent.mockImplementation(async (texts: string[]) => texts.map(() => []));

  expect(await repairFallbackRows(w, next)).toBe(0);
  expect(sent).toHaveBeenCalledTimes(1);

  sent.mockImplementation((texts: string[]) => real(texts));
  expect(await repairFallbackRows(w, next)).toBe(8);
  expect((await byId(ref)).map((r) => r.model === voyage.model)).toEqual(Array.from({ length: 40 }, (_, i) => i >= 32));
  expect(await repairFallbackRows(w, next)).toBe(32);
  expect((await byId(ref)).filter((r) => r.model === local.model)).toHaveLength(0);
});

test("nothing is repaired during the fallback or without Voyage", async () => {
  const { uniq, local, sent, w, startFallback } = setup();
  const ref = `waits-${uniq}`;
  await seed("repo", ref, local.model, await local.embed([`${uniq} waits`]));
  const localEmbed = vi.spyOn(local, "embed");
  await startFallback();
  localEmbed.mockClear();

  expect(await repairFallbackRows(w)).toBe(0);
  const plain = new FakeEmbedder(1024);
  const plainEmbed = vi.spyOn(plain, "embed");
  expect(await repairFallbackRows(plain)).toBe(0);
  expect(sent).not.toHaveBeenCalled();
  expect(localEmbed).not.toHaveBeenCalled();
  expect(plainEmbed).not.toHaveBeenCalled();
  expect((await rowsOf(ref))[0].model).toBe(local.model);

  resetVoyageFallback();
  expect(await repairFallbackRows(w)).toBe(1);
});

// The label of a shared embedder can change between the embed and the write.
function relabelling(uniq: string) {
  const fake = new FakeEmbedder(1024);
  return { model: `first-${uniq}`, dim: 1024, embed: (texts: string[]) => fake.embed(texts) };
}

test("every document of a batch gets the label of the embedder that made its vectors", async () => {
  const uniq = randomUUID().slice(0, 8);
  const embedder = relabelling(uniq);
  const refs = [`batch-a-${uniq}`, `batch-b-${uniq}`];

  await upsertSourceDocsBatched("repo", refs.map((ref) => ({ ref, text: `text of ${ref}` })), embedder, 32, {
    onDoc: () => { embedder.model = `second-${uniq}`; embedder.dim = 300; },
  });

  for (const ref of refs) {
    const [row] = await rowsOf(ref);
    expect([row.model, row.dim]).toEqual([`first-${uniq}`, 1024]);
  }
});

test("a note gets the label of the embedder that made its vectors", async () => {
  const uniq = randomUUID().slice(0, 8);
  const embedder = relabelling(uniq);
  const embed = embedder.embed;
  const transaction = db.transaction.bind(db);
  embedder.embed = async (texts) => {
    const vecs = await embed(texts);
    setTimeout(() => { embedder.model = `second-${uniq}`; embedder.dim = 300; }, 0);
    // The write starts after that timer.
    vi.spyOn(db, "transaction").mockImplementationOnce((async (fn: Parameters<typeof transaction>[0]) => {
      await new Promise((r) => setTimeout(r, 5));
      return transaction(fn);
    }) as typeof db.transaction);
    return vecs;
  };
  const { actor } = await createActor({ name: `kf-label-${uniq}`, kind: "agent" });

  const note = await saveNote(actor.id, { body: `label of ${uniq}`, scope: "global" }, embedder);

  expect(embedder.model).toBe(`second-${uniq}`);
  const [row] = await rowsOf(note.id);
  expect([row.model, row.dim]).toEqual([`first-${uniq}`, 1024]);
});

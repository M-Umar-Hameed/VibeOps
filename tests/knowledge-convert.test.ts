import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeEach, expect, test, vi } from "vitest";

// A database of its own: a conversion changes every old row that it finds.
await vi.hoisted(async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  delete process.env.DATABASE_URL;
  process.env.VIBEOPS_TEST_EMBEDDED = "1";
  process.env.VIBEOPS_HOME = mkdtempSync(join(tmpdir(), "vibeops-convert-"));
});

import { eq } from "drizzle-orm";
import { FakeEmbedder, HttpEmbedder, VOYAGE_4, type Embedder } from "../src/knowledge/embedder.js";
import { SharedVectorEmbedder, withRef } from "./helpers/shared-vector-embedder.js";
import { convertOldRows, countOldRows, fileHash, searchKnowledge } from "../src/services/knowledge.js";
import { db, closeDb } from "../src/db/client.js";
import { embeddings, notes } from "../src/db/schema.js";
import { createActor } from "../src/services/actors.js";
import { saveNote } from "../src/services/notes.js";
import { createProject } from "../src/services/projects.js";
import { redactSecrets } from "../src/forge/redact.js";

function setup() {
  const family = Object.assign(new SharedVectorEmbedder(1024), { model: VOYAGE_4.model, dim: VOYAGE_4.dim });
  const real = SharedVectorEmbedder.prototype.embed.bind(new SharedVectorEmbedder(1024));
  const sent = vi.spyOn(family as Embedder, "embed").mockImplementation((texts: string[]) => real(texts));
  return { family, sent, real };
}

beforeEach(async () => {
  await db.delete(embeddings);
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });
afterAll(() => closeDb());

type Kind = "note" | "vault" | "repo" | "chat" | "session";

async function seed(kind: Kind, ref: string, contents: string[], model = "old-model", dim = 384) {
  const vecs = await new FakeEmbedder(1024).embed(contents.map((c) => `old ${c}`));
  await db.insert(embeddings).values(contents.map((content, i) => ({
    sourceKind: kind, sourceRef: ref, chunkIndex: i, content, embedding: vecs[i], model, dim, contentHash: fileHash(`${ref} ${i}`),
  })));
}

const rowsOf = (ref: string) => db.select().from(embeddings).where(eq(embeddings.sourceRef, ref));
const stored = (v: number[]) => v.map(Math.fround);
const vectorOf = async (text: string) => stored((await new FakeEmbedder(1024).embed([text]))[0]);

test("notes and documents come before sessions, and rows of the new space stay as they are", async () => {
  const { family, sent } = setup();
  for (const kind of ["session", "chat", "repo", "vault", "note"] as Kind[]) await seed(kind, kind, [`text of the ${kind}`]);
  await seed("repo", "new", ["already new"], VOYAGE_4.model, 2048);
  const [untouched] = await rowsOf("new");

  expect(await convertOldRows(family)).toBe(5);

  expect(sent.mock.calls.map(([t]) => t)).toEqual(["note", "vault", "repo", "chat", "session"].map((k) => [`text of the ${k}`]));
  for (const kind of ["note", "vault", "repo", "chat", "session"]) {
    const [row] = await rowsOf(kind);
    expect([row.model, row.dim]).toEqual([VOYAGE_4.model, 2048]);
    expect(stored(row.embedding)).toEqual(await vectorOf(`text of the ${kind}`));
  }
  expect((await rowsOf("new"))[0]).toEqual(untouched);
  expect(await convertOldRows(family)).toBe(0);
});

test("countOldRows counts the rows of other spaces when the embedder is of the Voyage 4 space", async () => {
  await seed("repo", "a", ["one", "two"]);
  await seed("session", "b", ["three"], "voyage-4-large", 1024);
  await seed("repo", "c", ["four"], VOYAGE_4.model, 2048);
  vi.stubEnv("EMBED_PROVIDER", "local");
  expect(await countOldRows()).toBe(3);
  vi.stubEnv("EMBED_PROVIDER", "fake");
  expect(await countOldRows()).toBe(0);
});

test("a fake or http embedder changes nothing", async () => {
  await seed("repo", "a", ["one"]);
  const before = await rowsOf("a");
  expect(await convertOldRows(new FakeEmbedder(1024))).toBe(0);
  expect(await convertOldRows(new HttpEmbedder("bge-m3", 1024, "http://127.0.0.1:9"))).toBe(0);
  expect(await rowsOf("a")).toEqual(before);
});

test("a row with a vector of a Voyage 4 API model only gets its label", async () => {
  const { family, sent } = setup();
  await seed("session", "api", ["one"], "voyage-4-large", 1024);
  const [before] = await rowsOf("api");

  expect(await convertOldRows(family)).toBe(1);

  const [after] = await rowsOf("api");
  expect([after.model, after.dim]).toEqual([VOYAGE_4.model, 2048]);
  expect(after.embedding).toEqual(before.embedding);
  expect(sent).not.toHaveBeenCalled();
});

test("an error in the middle keeps what is done, and the next run does the rest", async () => {
  const { family, sent, real } = setup();
  await seed("repo", "many", Array.from({ length: 40 }, (_, i) => `part ${i}`));
  sent.mockImplementationOnce(real).mockRejectedValueOnce(new Error("local embedding failed: boom"));

  await expect(convertOldRows(family)).rejects.toThrow("boom");
  expect(console.log).toHaveBeenCalledWith("knowledge: 32 parts have vectors of the new model");
  expect((await rowsOf("many")).filter((r) => r.dim === 2048)).toHaveLength(32);

  sent.mockClear();
  expect(await convertOldRows(family)).toBe(8);
  expect(sent).toHaveBeenCalledTimes(1);
  expect((await rowsOf("many")).filter((r) => r.dim === 2048)).toHaveLength(40);
});

test("a secret in the text is masked before it is sent", async () => {
  const { family, sent } = setup();
  const token = "ghp_" + "a1B2".repeat(9);
  const letters = "QWERTYUIOPASDFGHJK".repeat(2);
  // The second secret lies across the cut at 20,000 characters.
  const contents = [`use ${token} here`, `${"word ".repeat(3_996)}{"token": "${letters}"}`];
  await seed("repo", "secret", contents);

  expect(await convertOldRows(family)).toBe(2);

  const texts = sent.mock.calls.flatMap(([t]) => t);
  expect([...texts].sort()).toEqual([redactSecrets(contents[0]), redactSecrets(contents[1]).slice(0, -1_000)].sort());
  expect(texts).toContain("use [redacted] here");
  expect(texts.join("\n")).not.toContain(letters.slice(0, 8));
});

test("masking that shortens a text does not bring half a secret from its end into the request", async () => {
  const { family, sent } = setup();
  const key = `-----BEGIN PRIVATE KEY-----\n${"k1K2".repeat(400)}\n-----END PRIVATE KEY-----\n`;
  const token = "ghp_" + "a1B2".repeat(9);
  // The conversion reads 21,000 characters, and the token begins 20 before that.
  const content = `${key.padEnd(20_979, "word ")} ${token} end`;
  expect(content.indexOf(token)).toBe(20_980);
  await seed("repo", "half", [content]);

  expect(await convertOldRows(family)).toBe(1);

  const [text] = sent.mock.calls[0][0];
  expect(text).toContain("[redacted]");
  expect(text).toContain("word word");
  expect(text).not.toContain(token.slice(0, 8));
});

test("a long text is cut to 20,000 characters", async () => {
  const { family, sent } = setup();
  await seed("repo", "size", ["x ".repeat(75_000)]);
  await convertOldRows(family);
  expect(sent.mock.calls[0][0][0]).toHaveLength(20_000);
});

test("a converted note is found by meaning", async () => {
  const { family } = setup();
  const project = await createProject({ key: `kc-${randomUUID().slice(0, 8)}`, name: "Convert" });
  const { actor } = await createActor({ name: `kc-${randomUUID()}`, kind: "agent" });
  const body = "the backup of the database runs each night";
  const note = await saveNote(actor.id, { body, scope: "project", refId: project.id }, { model: "old-model", dim: 384, embed: (t: string[]) => new FakeEmbedder(1024).embed(t) });
  await db.update(notes).set({ indexed: true }).where(eq(notes.id, note.id));
  const [before] = await rowsOf(note.id);

  expect(await convertOldRows(family)).toBe(1);

  const [after] = await rowsOf(note.id);
  expect(after.id).toBe(before.id);
  const hit = (await searchKnowledge(withRef(body, "x"), { projectId: project.id }, family)).find((h) => h.sourceRef === note.id);
  expect(hit).toBeDefined();
  expect(hit).not.toHaveProperty("exact");
});

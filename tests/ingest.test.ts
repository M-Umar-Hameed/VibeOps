import { expect, test, vi } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq, and } from "drizzle-orm";
import { db } from "../src/db/client.js";
import { embeddings } from "../src/db/schema.js";
import { FakeEmbedder } from "../src/knowledge/embedder.js";
import { indexVaultOnce, handleUnlink, reindexFile } from "../src/ingest/watch.js";
import { getKnowledgeSource } from "../src/services/knowledge.js";

const emb = new FakeEmbedder(1024);
const rows = (p: string) =>
  db.select().from(embeddings).where(and(eq(embeddings.sourceKind, "vault"), eq(embeddings.sourceRef, p)));

test("full index, hash-gate skip, re-index on change, delete on unlink", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vault-"));
  const file = join(dir, "doc.md");
  writeFileSync(file, "# Title\nfirst content");

  const r1 = await indexVaultOnce(dir, emb);
  expect(r1.indexed).toBe(1);
  expect((await rows(file)).length).toBeGreaterThan(0);

  const r2 = await indexVaultOnce(dir, emb);         // unchanged -> skipped
  expect(r2.skipped).toBe(1);
  expect(r2.indexed).toBe(0);

  writeFileSync(file, "# Title\nchanged content entirely");
  const r3 = await indexVaultOnce(dir, emb);         // changed -> re-index
  expect(r3.indexed).toBe(1);

  await handleUnlink(file);                            // delete
  expect((await rows(file)).length).toBe(0);

  rmSync(dir, { recursive: true, force: true });
});

test("reindexFile hash-gates a single path", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vault-"));
  const file = join(dir, "doc.md");
  writeFileSync(file, "# Title\nfirst content");

  expect(await reindexFile(file, emb)).toBe(true);          // embedded
  expect(await reindexFile(file, emb)).toBe(false);         // unchanged -> skip

  writeFileSync(file, "# Title\ndifferent content");
  expect(await reindexFile(file, emb)).toBe(true);           // changed -> re-embed

  rmSync(dir, { recursive: true, force: true });
});

test("a failed vault write logs the database's reason, not the file's text", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vault-"));
  const file = join(dir, "doc.md");
  writeFileSync(file, "# Title\nprivate text");
  const short = Object.assign(new FakeEmbedder(1024), { embed: async (texts: string[]) => texts.map(() => [1, 2, 3]) });
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    expect(await indexVaultOnce(dir, short)).toEqual({ indexed: 0, skipped: 0 });
    expect(error.mock.calls).toEqual([[`ingest failed for ${file}:`, "expected 1024 dimensions, not 3"]]);
  } finally {
    error.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a UTF-16 vault file is indexed once, as readable text with its secrets masked", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vault-"));
  const file = join(dir, "doc.md");
  const key = ["sk", "abcdefghij0123456789"].join("-");
  writeFileSync(file, Buffer.from(`\ufeff# Caf\u00e9\r\nthe key \u662f${key}`, "utf16le"));
  try {
    expect(await indexVaultOnce(dir, emb)).toEqual({ indexed: 1, skipped: 0 });
    expect((await rows(file)).map((r) => r.content)).toEqual(["# Caf\u00e9\nthe key \u662f[redacted]"]);
    expect(await indexVaultOnce(dir, emb)).toEqual({ indexed: 0, skipped: 1 });
    expect(await getKnowledgeSource("vault", file)).toBe(`# Caf\u00e9\r\nthe key \u662f${key}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

import { describe, it, expect } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq, inArray } from "drizzle-orm";
import { db } from "../src/db/client.js";
import { embeddings, sessionCursors } from "../src/db/schema.js";
import { sessionKeyOf, pathSessionKey, antigravityKey, keepNewest } from "../src/ingest/sessions/session-key.js";
import { makeClaudeCodeSource } from "../src/ingest/sessions/claude-code.js";
import { ingestSessions } from "../src/ingest/sessions/ingest.js";
import { dedupeSessionRowsOnce } from "../src/ingest/sessions/session-dedupe.js";
import { upsertSourceDoc } from "../src/services/knowledge.js";
import { getSetting, setSetting } from "../src/services/settings.js";
import { FakeEmbedder } from "../src/knowledge/embedder.js";
import type { SessionDoc } from "../src/ingest/sessions/source.js";

describe("session-key", () => {
  it("normalizes Claude Code and Codex jsonl paths to basename", () => {
    expect(sessionKeyOf("C:\\Users\\Admin\\.claude\\projects\\G--Github-tickets\\abc-123.jsonl")).toBe("abc-123");
    expect(sessionKeyOf("/home/u/.codex/sessions/2026/01/rollout-1.jsonl")).toBe("rollout-1");
    expect(pathSessionKey("C:\\x\\y\\abc-123.jsonl")).toBe("abc-123");
  });

  it("normalizes Antigravity paths to root-relative forward-slash keys", () => {
    expect(
      sessionKeyOf("C:\\Users\\Admin\\.gemini\\antigravity-cli\\brain\\conv-1\\.system_generated\\logs\\transcript.jsonl"),
    ).toBe("brain/conv-1/.system_generated/logs/transcript.jsonl");
    expect(
      sessionKeyOf("/home/u/.gemini/antigravity/conversations/notes.txt"),
    ).toBe("conversations/notes.txt");
    expect(
      sessionKeyOf("/home/u/.gemini/antigravity-cli/conversations/notes.txt"),
    ).toBe("conversations/notes.txt");
    expect(
      antigravityKey("C:\\Users\\Admin\\.gemini\\antigravity", "C:\\Users\\Admin\\.gemini\\antigravity\\brain\\c1\\task.md"),
    ).toBe("brain/c1/task.md");
  });

  it("leaves non-path refs unchanged", () => {
    expect(sessionKeyOf("claude-mem#42")).toBe("claude-mem#42");
    expect(sessionKeyOf("abc-123")).toBe("abc-123");
    expect(sessionKeyOf("brain/conv-1/task.md")).toBe("brain/conv-1/task.md");
  });

  it("keepNewest keeps the doc with the newer mtimeMs", () => {
    const map = new Map<string, { doc: SessionDoc; mtimeMs: number }>();
    const older: SessionDoc = { ref: "s1", text: "old", hash: "h1" };
    const newer: SessionDoc = { ref: "s1", text: "new", hash: "h2" };
    keepNewest(map, older, 100);
    keepNewest(map, newer, 200);
    keepNewest(map, older, 150);
    expect(map.get("s1")?.doc.text).toBe("new");
  });

  it("ingesting the same session id from two paths leaves one row set", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sess-dedupe-"));
    const sandbox = join(dir, "sandbox");
    const gDir = join(dir, "G--p");
    const fDir = join(dir, "F--p");
    mkdirSync(gDir, { recursive: true });
    mkdirSync(fDir, { recursive: true });
    const id = `dedupe-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const line = (text: string) => JSON.stringify({ type: "user", message: { content: text } }) + "\n";
    const gPath = join(gDir, `${id}.jsonl`);
    const fPath = join(fDir, `${id}.jsonl`);
    writeFileSync(gPath, line(`first ${id}`));
    writeFileSync(fPath, line(`second ${id}`));
    const t1 = new Date(Date.now() - 2000);
    const t2 = new Date(Date.now() - 1000);
    utimesSync(gPath, t1, t1);
    utimesSync(fPath, t2, t2);

    try {
      const emb = new FakeEmbedder(1024);
      const src = makeClaudeCodeSource(dir, sandbox, { skipDirs: [], resolveProject: async () => null });
      const res = await ingestSessions([src], emb, 30);
      expect(res["claude-code"].failed).toBe(0);

      const rows = await db
        .select({ ref: embeddings.sourceRef, chunkIndex: embeddings.chunkIndex, content: embeddings.content })
        .from(embeddings)
        .where(and(eq(embeddings.sourceKind, "session"), eq(embeddings.sourceRef, id)));
      expect(rows.length).toBeGreaterThan(0);
      expect(rows[0].content).toContain(`second ${id}`);
      const chunks = rows.map((r) => r.chunkIndex);
      expect(new Set(chunks).size).toBe(chunks.length);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("dedupeSessionRowsOnce merges legacy duplicate refs and cursors idempotently", async () => {
    const emb = new FakeEmbedder(1024);
    const id = `legacy-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const gRef = `C:\\Users\\Admin\\.claude\\projects\\G--p\\${id}.jsonl`;
    const fRef = `C:\\Users\\Admin\\.claude\\projects\\F--p\\${id}.jsonl`;

    await upsertSourceDoc("session", gRef, `older content ${id}`, null, emb);
    await upsertSourceDoc("session", fRef, `newer content ${id}`, null, emb);

    const olderDate = new Date(Date.now() - 60_000);
    const newerDate = new Date(Date.now() - 10_000);
    await db.update(embeddings).set({ createdAt: olderDate }).where(and(eq(embeddings.sourceKind, "session"), eq(embeddings.sourceRef, gRef)));
    await db.update(embeddings).set({ createdAt: newerDate }).where(and(eq(embeddings.sourceKind, "session"), eq(embeddings.sourceRef, fRef)));

    await db.insert(sessionCursors).values([
      { sourceRef: gRef, byteOffset: 100, fileSize: 100, updatedAt: olderDate },
      { sourceRef: fRef, byteOffset: 200, fileSize: 200, updatedAt: newerDate },
    ]);

    await setSetting("knowledge.sessionDedupe", "");
    await dedupeSessionRowsOnce();

    const rows = await db
      .select({ ref: embeddings.sourceRef, chunkIndex: embeddings.chunkIndex, content: embeddings.content })
      .from(embeddings)
      .where(and(eq(embeddings.sourceKind, "session"), inArray(embeddings.sourceRef, [id, gRef, fRef])));
    expect(rows).toHaveLength(1);
    expect(rows[0].ref).toBe(id);
    expect(rows[0].content).toContain(`newer content ${id}`);

    const cursors = await db
      .select()
      .from(sessionCursors)
      .where(inArray(sessionCursors.sourceRef, [id, gRef, fRef]));
    expect(cursors).toHaveLength(1);
    expect(cursors[0].sourceRef).toBe(id);
    expect(cursors[0].byteOffset).toBe(200);

    expect(await getSetting("knowledge.sessionDedupe")).toBe("v1");

    // Second call is a no-op
    await dedupeSessionRowsOnce();
    const rowsAfter = await db
      .select({ id: embeddings.id })
      .from(embeddings)
      .where(and(eq(embeddings.sourceKind, "session"), eq(embeddings.sourceRef, id)));
    expect(rowsAfter).toHaveLength(1);
  });
});

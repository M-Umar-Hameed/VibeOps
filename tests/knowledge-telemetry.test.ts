import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "../src/db/client.js";
import { knowledgeQueryLogs } from "../src/db/schema.js";
import { searchKnowledge, upsertVaultFile } from "../src/services/knowledge.js";
import { getEmbedder } from "../src/knowledge/embedder.js";
import { setSetting, deleteSetting } from "../src/services/settings.js";
import { getKnowledgeUsage } from "../src/services/system.js";
import { logKnowledgeQuery, pruneKnowledgeQueryLogs } from "../src/services/usage.js";
import { randomUUID } from "node:crypto";

process.env.EMBED_PROVIDER = "fake";

describe("knowledge retrieval telemetry", () => {
  it("records telemetry on search without storing query text by default", async () => {
    const callerId = `test-caller-${randomUUID()}`;
    const docText = `unique vault content ${randomUUID()}`;
    await upsertVaultFile(`global/test-${randomUUID()}.md`, docText, getEmbedder());
    
    await searchKnowledge(docText, { limit: 20, caller: callerId });
    
    const logs = await db.select().from(knowledgeQueryLogs).where(eq(knowledgeQueryLogs.caller, callerId));
    expect(logs.length).toBe(1);
    
    const row = logs[0];
    expect(row.projectId).toBeNull();
    expect(row.hitCount).toBe(row.hitKinds.length);
    expect(row.hitKinds.includes("vault")).toBe(true);
    expect(row.queryText).toBeNull();
    expect(row.topScore).not.toBeNull();
    expect(row.topScore!).toBeGreaterThan(0);
  });

  it("redacts query text when logging is enabled", async () => {
    const callerId = `test-caller-redact-${randomUUID()}`;
    const marker = `marker-${randomUUID()}`;
    const secret = "sk-" + "a".repeat(20);
    const query = `Here is a ${marker} and a secret ${secret}`;
    
    try {
      await setSetting("knowledge.logQueryText", "true");
      await searchKnowledge(query, { limit: 5, caller: callerId });
      
      const logs = await db.select().from(knowledgeQueryLogs).where(eq(knowledgeQueryLogs.caller, callerId));
      expect(logs.length).toBe(1);
      
      const row = logs[0];
      expect(row.queryText).not.toBeNull();
      expect(row.queryText).toContain(marker);
      expect(row.queryText).not.toContain(secret);
      expect(row.queryText).toContain("[redacted]");
    } finally {
      await deleteSetting("knowledge.logQueryText");
    }
  });

  it("exposes aggregate usage data", async () => {
    const callerId = `test-caller-agg-${randomUUID()}`;
    const docText = `agg vault content ${randomUUID()}`;
    await upsertVaultFile(`global/test-${randomUUID()}.md`, docText, getEmbedder());
    await searchKnowledge(docText, { limit: 5, caller: callerId });
    
    const usage = await getKnowledgeUsage();
    
    const callerRow = usage.byCaller.find(r => r.caller === callerId);
    expect(callerRow).toBeDefined();
    expect(callerRow!.queries).toBeGreaterThanOrEqual(1);
    
    const vaultKind = usage.byKind.find(k => k.kind === "vault");
    expect(vaultKind).toBeDefined();
    expect(vaultKind!.hits).toBeGreaterThanOrEqual(1);
  });

  it("reports documents, chunks and newest time per source kind", async () => {
    const before = (await getKnowledgeUsage()).bySource.find(s => s.kind === "vault");
    const docsBefore = before?.documents ?? 0;
    const chunksBefore = before?.chunks ?? 0;

    await upsertVaultFile(`global/test-${randomUUID()}.md`, `source kind content ${randomUUID()}`, getEmbedder());

    const after = (await getKnowledgeUsage()).bySource.find(s => s.kind === "vault");
    expect(after).toBeDefined();
    expect(after!.documents).toBe(docsBefore + 1);
    expect(after!.chunks).toBeGreaterThan(chunksBefore);
    expect(after!.chunks).toBeGreaterThanOrEqual(after!.documents);
    expect(after!.newest).not.toBeNull();
    expect(Number.isNaN(Date.parse(after!.newest!))).toBe(false);
  });

  it("counts searches with zero hits", async () => {
    const callerId = `test-caller-zero-${randomUUID()}`;
    const before = (await getKnowledgeUsage()).zeroHitSearches;

    try {
      await db.insert(knowledgeQueryLogs).values({ caller: callerId, hitCount: 0, hitKinds: [] });
      const after = (await getKnowledgeUsage()).zeroHitSearches;
      expect(after).toBe(before + 1);
    } finally {
      await db.delete(knowledgeQueryLogs).where(eq(knowledgeQueryLogs.caller, callerId));
    }
  });

  it("a search logs the sources it returned", async () => {
    const callerId = `test-caller-hits-${randomUUID()}`;
    const docText = `hits vault content ${randomUUID()}`;
    await upsertVaultFile(`global/test-${randomUUID()}.md`, docText, getEmbedder());

    const out = await searchKnowledge(docText, { limit: 20, caller: callerId });

    const [row] = await db.select().from(knowledgeQueryLogs).where(eq(knowledgeQueryLogs.caller, callerId));
    expect(out.length).toBeGreaterThan(0);
    expect(row.hits).toEqual(out.slice(0, 10).map((h) => ({ kind: h.sourceKind, ref: h.sourceRef, score: Math.round(h.score * 1e4) / 1e4, ...(h.exact && { exact: true }) })));
    expect(row.runId).toBeNull();
    expect(JSON.stringify(row)).not.toContain(docText);
  });

  it("stores at most 10 hits and the run id", async () => {
    const callerId = `test-caller-cap-${randomUUID()}`;
    const runId = randomUUID();
    const hits = Array.from({ length: 12 }, (_, i) => ({ kind: "vault", ref: `f${i}.md`, score: 0.123456 }));
    await logKnowledgeQuery({ caller: callerId, hitKinds: hits.map((h) => h.kind), queryText: "q", hits, runId });

    const [row] = await db.select().from(knowledgeQueryLogs).where(eq(knowledgeQueryLogs.caller, callerId));
    expect(row.hitCount).toBe(12);
    expect(row.hits).toHaveLength(10);
    expect(row.hits![0]).toEqual({ kind: "vault", ref: "f0.md", score: 0.1235 });
    expect(row.runId).toBe(runId);
  });

  it("a failed query log prints the database's reason, not the search text", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await setSetting("knowledge.logQueryText", "true");
      await logKnowledgeQuery({ caller: "recall", hitKinds: [], queryText: "private\0text" });
      expect(warn.mock.calls).toEqual([["logKnowledgeQuery failed:", 'invalid byte sequence for encoding "UTF8": 0x00']]);
    } finally {
      await deleteSetting("knowledge.logQueryText");
      warn.mockRestore();
    }
  });

  it("old rows are removed", async () => {
    const callerId = `test-caller-prune-${randomUUID()}`;
    const ago = (days: number) => new Date(Date.now() - days * 86_400_000);
    await db.insert(knowledgeQueryLogs).values([91, 89].map((d) => ({ caller: callerId, hitCount: d, hitKinds: [], createdAt: ago(d) })));

    await pruneKnowledgeQueryLogs();

    const rows = await db.select().from(knowledgeQueryLogs).where(eq(knowledgeQueryLogs.caller, callerId));
    expect(rows.map((r) => r.hitCount)).toEqual([89]);
  });
});

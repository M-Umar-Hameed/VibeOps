import { afterEach, expect, test, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { eq, sql as dsql } from "drizzle-orm";
import { db } from "../src/db/client.js";
import { embeddings } from "../src/db/schema.js";
import { createProject } from "../src/services/projects.js";
import { createActor } from "../src/services/actors.js";
import { app } from "../src/api/app.js";
import { searchKnowledge } from "../src/services/knowledge.js";
import { applyVaultProjectMap, reindexFile } from "../src/ingest/watch.js";
import { setOverride } from "../src/services/settings.js";
import { withSettings } from "./helpers/settings.js";
import { SharedVectorEmbedder, withRef } from "./helpers/shared-vector-embedder.js";

const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });

// Writes each rel path under a fresh vault root; content carries a per-file @@ref so
// searchKnowledge does not dedupe identical text. Returns abs path per rel path.
function makeVault(text: string, rels: string[]): { root: string; abs: Record<string, string> } {
  const root = mkdtempSync(join(tmpdir(), "vmap-"));
  roots.push(root);
  const abs: Record<string, string> = {};
  for (const rel of rels) {
    const p = join(root, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, withRef(text, p));
    abs[rel] = p;
  }
  return { root, abs };
}

// Vectors of all chunks of the given refs become the shared query vector, so similarity is exact.
async function align(e: SharedVectorEmbedder, refs: string[], text: string): Promise<void> {
  const [v] = await e.embed([text]);
  const lit = `[${v.join(",")}]`;
  for (const ref of refs) {
    await db.execute(dsql`update embeddings set embedding = ${lit}::vector where source_ref = ${ref}`);
  }
}

function refsOf(hits: { sourceRef: string }[]): string[] {
  return hits.map((h) => h.sourceRef);
}

async function rowsFor(ref: string): Promise<{ pid: string | null }[]> {
  return db.select({ pid: embeddings.projectId }).from(embeddings).where(eq(embeddings.sourceRef, ref));
}

test("a mapped vault folder is found only in its own project", async () => {
  const e = new SharedVectorEmbedder(1024);
  const k = randomUUID();
  const A = await createProject({ key: `vma-${k}`, name: "VMapA" });
  const B = await createProject({ key: `vmb-${k}`, name: "VMapB" });
  const shared = `# Restore ${k}\ndatabase restore from backup`;
  const { root, abs } = makeVault(shared, ["Handbook/a.md"]);
  await withSettings({
    "obsidian.vault_path": root,
    "obsidian.vault_projects": JSON.stringify({ Handbook: A.key }),
  }, async () => {
    await reindexFile(abs["Handbook/a.md"], e);
    await align(e, [abs["Handbook/a.md"]], shared);
    const inA = refsOf(await searchKnowledge(shared, { limit: 20, projectId: A.id }, e));
    const inB = refsOf(await searchKnowledge(shared, { limit: 20, projectId: B.id }, e));
    const unscoped = refsOf(await searchKnowledge(shared, { limit: 20 }, e));
    expect(inA).toContain(abs["Handbook/a.md"]);
    expect(inB).not.toContain(abs["Handbook/a.md"]);
    expect(unscoped).toContain(abs["Handbook/a.md"]);
  });
});

test("an unmapped vault folder is found everywhere", async () => {
  const e = new SharedVectorEmbedder(1024);
  const k = randomUUID();
  const A = await createProject({ key: `vua-${k}`, name: "VUnmapA" });
  const B = await createProject({ key: `vub-${k}`, name: "VUnmapB" });
  const shared = `# Free ${k}\ndatabase restore from backup`;
  const { root, abs } = makeVault(shared, ["Free/b.md"]);
  await withSettings({
    "obsidian.vault_path": root,
    "obsidian.vault_projects": JSON.stringify({ Handbook: A.key }),
  }, async () => {
    await reindexFile(abs["Free/b.md"], e);
    await align(e, [abs["Free/b.md"]], shared);
    const inA = refsOf(await searchKnowledge(shared, { limit: 20, projectId: A.id }, e));
    const inB = refsOf(await searchKnowledge(shared, { limit: 20, projectId: B.id }, e));
    const unscoped = refsOf(await searchKnowledge(shared, { limit: 20 }, e));
    expect(inA).toContain(abs["Free/b.md"]);
    expect(inB).toContain(abs["Free/b.md"]);
    expect(unscoped).toContain(abs["Free/b.md"]);
  });
});

test("saving the map through the settings route moves the indexed files at once", async () => {
  const e = new SharedVectorEmbedder(1024);
  const k = randomUUID();
  const A = await createProject({ key: `vra-${k}`, name: "VRouteA" });
  const { root, abs } = makeVault(`# Route ${k}\nrestore`, ["Handbook/d.md"]);
  const { apiKey } = await createActor({ name: `vm-${k}`, kind: "human", role: "admin" });
  const save = async (value: string) => (await app.request("/settings/obsidian.vault_projects", {
    method: "PATCH", headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" }, body: JSON.stringify({ value }),
  })).json();
  await withSettings({ "obsidian.vault_path": root }, async () => {
    await reindexFile(abs["Handbook/d.md"], e);
    try {
      expect(await save(JSON.stringify({ Handbook: A.key }))).toEqual({ ok: true, moved: 1 });
      expect((await rowsFor(abs["Handbook/d.md"])).every((r) => r.pid === A.id)).toBe(true);
      expect(await save(JSON.stringify({ Handbook: "no-such-project" }))).toEqual({ ok: true, moved: 1 });
      expect((await rowsFor(abs["Handbook/d.md"])).every((r) => r.pid === null)).toBe(true);
    } finally {
      await save("{}");
    }
  });
});

test("changing the map does not call the embedder", async () => {
  const e = new SharedVectorEmbedder(1024);
  const k = randomUUID();
  const A = await createProject({ key: `vca-${k}`, name: "VChangeA" });
  const B = await createProject({ key: `vcb-${k}`, name: "VChangeB" });
  const shared = `# Change ${k}\ndatabase restore from backup`;
  const { root, abs } = makeVault(shared, ["Handbook/c.md"]);
  const p = abs["Handbook/c.md"];
  await withSettings({
    "obsidian.vault_path": root,
    "obsidian.vault_projects": "{}",
  }, async () => {
    await reindexFile(p, e);
    await align(e, [p], shared);
    const before = await rowsFor(p);
    expect(before.length).toBeGreaterThan(0);
    expect(before.every((r) => r.pid === null)).toBe(true);

    const spy = vi.spyOn(e, "embed");
    try {
      setOverride("obsidian.vault_projects", JSON.stringify({ Handbook: A.key }));
      expect(await applyVaultProjectMap()).toBe(1);
      expect(spy).not.toHaveBeenCalled();
      const toA = await rowsFor(p);
      expect(toA.length).toBe(before.length);
      expect(toA.every((r) => r.pid === A.id)).toBe(true);

      setOverride("obsidian.vault_projects", JSON.stringify({ Handbook: B.key }));
      await applyVaultProjectMap();
      expect(spy).not.toHaveBeenCalled();
      const toB = await rowsFor(p);
      expect(toB.length).toBe(before.length);
      expect(toB.every((r) => r.pid === B.id)).toBe(true);

      setOverride("obsidian.vault_projects", "{}");
      await applyVaultProjectMap();
      expect(spy).not.toHaveBeenCalled();
      const cleared = await rowsFor(p);
      expect(cleared.length).toBe(before.length);
      expect(cleared.every((r) => r.pid === null)).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });
});

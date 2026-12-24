import { test, expect, vi } from "vitest";
process.env.EMBED_PROVIDER = "fake";
import fs, { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, relative, sep, dirname } from "node:path";
import { createProject } from "../src/services/projects.js";
import { indexRepoDocs, walkRepoDocs, parseGitignoreDirs, getKnowledgeSource } from "../src/services/knowledge.js";
import { FakeEmbedder } from "../src/knowledge/embedder.js";
import { db } from "../src/db/client.js";
import { projects, embeddings } from "../src/db/schema.js";
import { eq, and, like, sql } from "drizzle-orm";

const parseCases: [string, string[], string[]][] = [
  ["Vibeops-data", ["Vibeops-data"], []],
  ["Vibeops-data/", ["Vibeops-data"], []],
  ["/out", [], ["out"]],
  ["/out/", [], ["out"]],
  ["docs/gen", [], ["docs/gen"]],
  ["/a/b.c_d-e/", [], ["a/b.c_d-e"]],
  ["", [], []],
  ["   ", [], []],
  ["# data", [], []],
  ["!data", [], []],
  ["*.log", [], []],
  ["data*", [], []],
  ["**/tmp", [], []],
  ["dist?", [], []],
  ["[Bb]in", [], []],
  ["a\\b", [], []],
  ["../x", [], []],
  ["a/./b", [], []],
  ["data\r\n/out/\r\n# c\r\n", ["data"], ["out"]],
  ["a\n/b\nc/d\n*.x\n!a\n", ["a"], ["b", "c/d"]],
];

test.each(parseCases)("parseGitignoreDirs %j", (input, any, rooted) => {
  const r = parseGitignoreDirs(input);
  expect([...r.anyDepth].sort()).toEqual(any);
  expect([...r.rooted].sort()).toEqual(rooted);
});

function makeTree(root: string) {
  for (const f of ["README.md", "data/a.md", "docs/data/b.md", "out/c.md", "docs/out/d.md", "docs/keep.md", "node_modules/x.md"]) {
    mkdirSync(dirname(join(root, f)), { recursive: true });
    writeFileSync(join(root, f), "# x");
  }
}
const rels = (root: string) => walkRepoDocs(root).map((f) => relative(root, f).split(sep).join("/")).sort();

test("walkRepoDocs honours .gitignore", () => {
  const root = mkdtempSync(join(tmpdir(), "repo-walk-gi-"));
  try {
    makeTree(root);
    writeFileSync(join(root, ".gitignore"), "# c\ndata/\n/out/\n*.log\n!keep\n");
    expect(rels(root)).toEqual(["README.md", "docs/keep.md", "docs/out/d.md"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("walkRepoDocs without .gitignore changes nothing", () => {
  const root = mkdtempSync(join(tmpdir(), "repo-walk-nogi-"));
  try {
    makeTree(root);
    expect(rels(root)).toEqual(["README.md", "data/a.md", "docs/data/b.md", "docs/keep.md", "docs/out/d.md", "out/c.md"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a nested worktree is not indexed", () => {
  const root = mkdtempSync(join(tmpdir(), "repo-walk-wt-"));
  try {
    writeFileSync(join(root, "README.md"), "# root");
    mkdirSync(join(root, "wt"));
    writeFileSync(join(root, "wt", ".git"), "gitdir: x");
    writeFileSync(join(root, "wt", "README.md"), "# wt");
    mkdirSync(join(root, "clone", ".git"), { recursive: true });
    writeFileSync(join(root, "clone", "README.md"), "# clone");
    expect(rels(root)).toEqual(["README.md"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("paths in .git/info/exclude are skipped", () => {
  const root = mkdtempSync(join(tmpdir(), "repo-walk-exclude-"));
  try {
    makeTree(root);
    mkdirSync(join(root, ".git", "info"), { recursive: true });
    writeFileSync(join(root, ".git", "info", "exclude"), "scratch/\n");
    mkdirSync(join(root, "scratch"));
    writeFileSync(join(root, "scratch", "a.md"), "# a");
    expect(rels(root)).toEqual(["README.md", "data/a.md", "docs/data/b.md", "docs/keep.md", "docs/out/d.md", "out/c.md"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("indexRepoDocs removes rows of newly ignored folders", async () => {
  const root = mkdtempSync(join(tmpdir(), "repo-index-gi-"));
  try {
    mkdirSync(join(root, "data"));
    writeFileSync(join(root, "keep.md"), "# keep\nkeep");
    writeFileSync(join(root, "data", "x.md"), "# x\nx");
    const p = await createProject({ key: `rig-${Date.now()}-${Math.random().toString(36).slice(2)}`, name: "RI GI" });
    await db.update(projects).set({ repoPath: root }).where(eq(projects.id, p.id));
    expect((await indexRepoDocs(p.id)).indexed).toBe(2);

    writeFileSync(join(root, ".gitignore"), "data/\n");
    const res = await indexRepoDocs(p.id);
    expect(res.indexed).toBe(1);
    expect(res.removed).toBe(1);

    const rows = (ref: string) => db.select().from(embeddings)
      .where(and(eq(embeddings.sourceKind, "repo"), eq(embeddings.sourceRef, `${p.id}:${ref}`)));
    expect((await rows("data/x.md")).length).toBe(0);
    expect((await rows("keep.md")).length).toBeGreaterThan(0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("re-indexing an unchanged repo rewrites no rows", async () => {
  const root = mkdtempSync(join(tmpdir(), "repo-index-idem-"));
  try {
    writeFileSync(join(root, "a.md"), "# A\nalpha\n\n# B\nbravo");
    writeFileSync(join(root, "b.md"), "# C\ncharlie");
    const p = await createProject({ key: `ri-idem-${Date.now()}-${Math.random().toString(36).slice(2)}`, name: "RI Idem" });
    await db.update(projects).set({ repoPath: root }).where(eq(projects.id, p.id));
    // xmin changes whenever a row is rewritten, even with identical values.
    const versions = () => db.select({ id: embeddings.id, xmin: sql<string>`xmin::text` }).from(embeddings)
      .where(and(eq(embeddings.sourceKind, "repo"), like(embeddings.sourceRef, `${p.id}:%`)))
      .orderBy(embeddings.sourceRef, embeddings.chunkIndex);
    expect((await indexRepoDocs(p.id)).indexed).toBe(2);
    const before = await versions();
    expect(before.length).toBe(3);
    expect((await indexRepoDocs(p.id)).indexed).toBe(2);
    expect(await versions()).toEqual(before);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("indexes more than 50 docs", async () => {
  const root = mkdtempSync(join(tmpdir(), "repo-index-"));
  try {
    for (let i = 0; i < 60; i++) {
      writeFileSync(join(root, `doc-${i}.md`), `# Doc ${i}\ncontent ${i}`);
    }
    const p = await createProject({ key: `ri-${Date.now()}-${Math.random().toString(36).slice(2)}`, name: "RI" });
    await db.update(projects).set({ repoPath: root }).where(eq(projects.id, p.id));
    const res = await indexRepoDocs(p.id);
    expect(res.indexed).toBe(60);
    expect(res.indexed).toBeGreaterThan(50);
    expect(res.skipped).toBe(0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("200 KB per-file skip still counted", async () => {
  const root = mkdtempSync(join(tmpdir(), "repo-index-skip-"));
  try {
    writeFileSync(join(root, "small1.md"), "small 1");
    writeFileSync(join(root, "small2.md"), "small 2");
    writeFileSync(join(root, "big.md"), "x".repeat(200 * 1024 + 1));
    const p = await createProject({ key: `ri-skip-${Date.now()}-${Math.random().toString(36).slice(2)}`, name: "RI Skip" });
    await db.update(projects).set({ repoPath: root }).where(eq(projects.id, p.id));
    const res = await indexRepoDocs(p.id);
    expect(res.indexed).toBe(2);
    expect(res.skipped).toBe(1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});


test("progress reports reading, embedding and removing stale docs with counts", async () => {
  const root = mkdtempSync(join(tmpdir(), "repo-index-prog-"));
  try {
    for (let i = 0; i < 4; i++) {
      writeFileSync(join(root, `doc-${i}.md`), `# Doc ${i}\ncontent ${i}`);
    }
    const p = await createProject({ key: `rip-${Date.now()}-${Math.random().toString(36).slice(2)}`, name: "RI Prog" });
    await db.update(projects).set({ repoPath: root }).where(eq(projects.id, p.id));

    const log: any[] = [];
    const s: any = {};
    const ctx = {
      cancelled: false,
      progress(update: any) {
        Object.assign(s, update);
        log.push({ ...s });
      },
    };

    const res = await indexRepoDocs(p.id, ctx);
    expect(res.indexed).toBe(4);

    expect(log.some((entry) => entry.phase === "reading docs")).toBe(true);
    expect(log.some((entry) => entry.phase === "embedding docs")).toBe(true);
    expect(log.some((entry) => entry.phase === "removing stale docs")).toBe(true);

    const embedEntries = log.filter((entry) => entry.phase === "embedding docs");
    const lastEmbed = embedEntries[embedEntries.length - 1];
    expect(lastEmbed).toMatchObject({ done: 4, total: 4 });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("cancelled indexRepoDocs does not delete stale rows", async () => {
  const { embeddings } = await import("../src/db/schema.js");
  const { and, like } = await import("drizzle-orm");

  const root = mkdtempSync(join(tmpdir(), "repo-index-cancel-"));
  try {
    for (let i = 0; i < 4; i++) {
      writeFileSync(join(root, `doc-${i}.md`), `# Doc ${i}\ncontent ${i}`);
    }
    const p = await createProject({ key: `ric-${Date.now()}-${Math.random().toString(36).slice(2)}`, name: "RI Cancel" });
    await db.update(projects).set({ repoPath: root }).where(eq(projects.id, p.id));

    const initial = await indexRepoDocs(p.id);
    expect(initial.indexed).toBe(4);

    writeFileSync(join(root, "new.md"), "# New\nnew doc content");

    const res = await indexRepoDocs(p.id, { cancelled: true, progress() {} });
    expect(res.cancelled).toBe(true);
    expect(res.removed).toBe(0);

    const rows = await db.select({ sourceRef: embeddings.sourceRef })
      .from(embeddings)
      .where(and(eq(embeddings.sourceKind, "repo"), like(embeddings.sourceRef, `${p.id}:%`)));
    const distinctRefs = new Set(rows.map((r) => r.sourceRef));
    expect(distinctRefs.size).toBe(4);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test.each([
  ["the embedder fails", async (): Promise<number[][]> => { throw new Error("model is offline"); }, "model is offline"],
  ["the database refuses it", async (texts: string[]) => texts.map(() => [1, 2, 3]), "expected 1024 dimensions, not 3"],
])("a document that could not be saved keeps its old rows, and the reason is logged: %s", async (_when, embedding, reason) => {
  const root = mkdtempSync(join(tmpdir(), "repo-index-fail-"));
  const embed = vi.spyOn(FakeEmbedder.prototype, "embed");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    writeFileSync(join(root, "a.md"), "# A\nalpha");
    writeFileSync(join(root, "b.md"), "# B\nbravo");
    const p = await createProject({ key: `ri-fail-${Date.now()}-${Math.random().toString(36).slice(2)}`, name: "RI Fail" });
    await db.update(projects).set({ repoPath: root }).where(eq(projects.id, p.id));
    expect((await indexRepoDocs(p.id)).indexed).toBe(2);

    writeFileSync(join(root, "b.md"), "# B\nchanged");
    embed.mockImplementation(embedding);
    expect(await indexRepoDocs(p.id)).toEqual({ indexed: 1, skipped: 0, removed: 0, failed: 1 });
    const rows = await db.select({ content: embeddings.content }).from(embeddings)
      .where(and(eq(embeddings.sourceKind, "repo"), eq(embeddings.sourceRef, `${p.id}:b.md`)));
    expect(rows).toEqual([{ content: "# B\nbravo" }]);
    expect(warn.mock.calls).toEqual([[`doc ${p.id}:b.md failed: ${reason}`]]);
  } finally {
    embed.mockRestore();
    warn.mockRestore();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a binary readme is skipped, UTF-16 text is indexed", async () => {
  const root = mkdtempSync(join(tmpdir(), "repo-index-bin-"));
  try {
    writeFileSync(join(root, "readme-banner.png"), Buffer.from("89504e470d0a1a0a0000000d49484452", "hex"));
    writeFileSync(join(root, "README.md"), Buffer.from("\ufeff# Title\r\nwritten by PowerShell", "utf16le"));
    // What PowerShell 5.1 leaves when it appends with >> to a UTF-8 file.
    writeFileSync(join(root, "notes.md"), Buffer.concat([Buffer.from("# Notes\n"), Buffer.from("added by PowerShell", "utf16le")]));
    const p = await createProject({ key: `ri-bin-${Date.now()}-${Math.random().toString(36).slice(2)}`, name: "RI Bin" });
    await db.update(projects).set({ repoPath: root }).where(eq(projects.id, p.id));
    expect(await indexRepoDocs(p.id)).toEqual({ indexed: 2, skipped: 1, removed: 0 });
    const rows = await db.select({ ref: embeddings.sourceRef, content: embeddings.content }).from(embeddings)
      .where(and(eq(embeddings.sourceKind, "repo"), like(embeddings.sourceRef, `${p.id}:%`)));
    expect(rows.sort((a, b) => (a.ref < b.ref ? -1 : 1))).toEqual([
      { ref: `${p.id}:README.md`, content: "# Title\nwritten by PowerShell" },
      { ref: `${p.id}:notes.md`, content: "# Notes\nadded by PowerShell" },
    ]);
    expect(await getKnowledgeSource("repo", `${p.id}:README.md`)).toBe("# Title\r\nwritten by PowerShell");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a document that cannot be read keeps its old rows, and the reason is logged", async () => {
  const root = mkdtempSync(join(tmpdir(), "repo-index-read-"));
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    writeFileSync(join(root, "a.md"), "# A\nalpha");
    writeFileSync(join(root, "b.md"), "# B\nbravo");
    const p = await createProject({ key: `ri-read-${Date.now()}-${Math.random().toString(36).slice(2)}`, name: "RI Read" });
    await db.update(projects).set({ repoPath: root }).where(eq(projects.id, p.id));
    expect((await indexRepoDocs(p.id)).indexed).toBe(2);

    // Found by the walk, but the read fails: a folder has taken the name.
    const progress = (u: { phase?: string }) => {
      if (u.phase !== "reading docs") return;
      rmSync(join(root, "b.md"));
      mkdirSync(join(root, "b.md"));
    };
    expect(await indexRepoDocs(p.id, { cancelled: false, progress })).toEqual({ indexed: 1, skipped: 0, removed: 0, failed: 1 });
    const rows = await db.select({ content: embeddings.content }).from(embeddings)
      .where(and(eq(embeddings.sourceKind, "repo"), eq(embeddings.sourceRef, `${p.id}:b.md`)));
    expect(rows).toEqual([{ content: "# B\nbravo" }]);
    expect(warn.mock.calls).toEqual([[expect.stringMatching(`^doc ${p.id}:b.md failed: EISDIR`)]]);
  } finally {
    warn.mockRestore();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a repository folder that is gone or cannot be read keeps its rows", async () => {
  const root = mkdtempSync(join(tmpdir(), "repo-index-gone-"));
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    writeFileSync(join(root, "a.md"), "# A\nalpha");
    const p = await createProject({ key: `ri-gone-${Date.now()}-${Math.random().toString(36).slice(2)}`, name: "RI Gone" });
    await db.update(projects).set({ repoPath: root }).where(eq(projects.id, p.id));
    expect((await indexRepoDocs(p.id)).indexed).toBe(1);

    // The drive is unplugged after the walk.
    const progress = (u: { phase?: string }) => { if (u.phase === "reading docs") rmSync(root, { recursive: true, force: true }); };
    expect(await indexRepoDocs(p.id, { cancelled: false, progress })).toEqual({ indexed: 0, skipped: 0, removed: 0, failed: 1 });
    expect(warn.mock.calls).toEqual([[expect.stringMatching(`^doc ${p.id}:a.md failed: ENOENT`)]]);

    await expect(indexRepoDocs(p.id)).rejects.toThrow("repository folder cannot be read: ENOENT");
    writeFileSync(root, "a file has taken the name");
    await expect(indexRepoDocs(p.id)).rejects.toThrow("repository folder cannot be read: ENOTDIR");
    const rows = await db.select({ content: embeddings.content }).from(embeddings)
      .where(and(eq(embeddings.sourceKind, "repo"), eq(embeddings.sourceRef, `${p.id}:a.md`)));
    expect(rows).toEqual([{ content: "# A\nalpha" }]);
  } finally {
    warn.mockRestore();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a folder that cannot be listed keeps the rows below it, and only those", async () => {
  const root = mkdtempSync(join(tmpdir(), "repo-index-list-"));
  const real = fs.readdirSync;
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    for (const f of ["a.md", "docs/b.md", "docs-old/c.md"]) {
      mkdirSync(dirname(join(root, f)), { recursive: true });
      writeFileSync(join(root, f), `# ${f}`);
    }
    const p = await createProject({ key: `ri-list-${Date.now()}-${Math.random().toString(36).slice(2)}`, name: "RI List" });
    await db.update(projects).set({ repoPath: root }).where(eq(projects.id, p.id));
    expect((await indexRepoDocs(p.id)).indexed).toBe(3);

    rmSync(join(root, "a.md"));
    rmSync(join(root, "docs-old/c.md"));
    fs.readdirSync = ((dir: string, opts: any) => {
      if (dir === join(root, "docs")) throw new Error("EPERM: operation not permitted, scandir 'docs'");
      return real(dir, opts);
    }) as any;
    syncBuiltinESMExports();
    expect(await indexRepoDocs(p.id)).toEqual({ indexed: 0, skipped: 0, removed: 2, failed: 1 });
    const rows = await db.select({ ref: embeddings.sourceRef }).from(embeddings)
      .where(and(eq(embeddings.sourceKind, "repo"), like(embeddings.sourceRef, `${p.id}:%`)));
    expect(rows).toEqual([{ ref: `${p.id}:docs/b.md` }]);
    expect(warn.mock.calls).toEqual([["repo index: EPERM: operation not permitted, scandir 'docs'"]]);
  } finally {
    fs.readdirSync = real;
    syncBuiltinESMExports();
    warn.mockRestore();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a link whose target is gone loses its rows", async () => {
  const root = mkdtempSync(join(tmpdir(), "repo-index-link-"));
  try {
    writeFileSync(join(root, "a.md"), "# A\nalpha");
    writeFileSync(join(root, "b.md"), "# B\nbravo");
    const p = await createProject({ key: `ri-link-${Date.now()}-${Math.random().toString(36).slice(2)}`, name: "RI Link" });
    await db.update(projects).set({ repoPath: root }).where(eq(projects.id, p.id));
    expect((await indexRepoDocs(p.id)).indexed).toBe(2);

    rmSync(join(root, "b.md"));
    // A junction needs no special right on Windows; elsewhere the type is ignored.
    symlinkSync(join(root, "missing"), join(root, "b.md"), "junction");
    expect(await indexRepoDocs(p.id)).toEqual({ indexed: 1, skipped: 0, removed: 1 });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

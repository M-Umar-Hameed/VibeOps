import { createHash } from "node:crypto";
import { statSync, readdirSync, readFileSync, existsSync } from "node:fs";
import { readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { resolveProjectVaultPath } from "../ingest/vault-path.js";
import { and, eq, isNull, inArray, like, ne, notInArray, or, sql as dsql } from "drizzle-orm";
import { db } from "../db/client.js";
import { embeddings, embeddingTerms, notes, projects, tickets } from "../db/schema.js";
import { ConflictError, NotFoundError } from "./errors.js";

type Executor = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];
import { CHUNKER_VERSION, chunkMarkdown } from "../knowledge/chunker.js";
import { getEmbedder, type Embedder } from "../knowledge/embedder.js";
import type { JobCtx } from "./jobs.js";
import { redactSecrets } from "../forge/redact.js";
import { logKnowledgeQuery } from "./usage.js";
import { bump } from "../services/metrics.js";
import { noteIndexText } from "./note-index-text.js";

// vault sourceRef is either a legacy absolute path (global vault) or
// "<projectId>:<relPosix>" for a project vault; map the latter back to disk.
async function resolveVaultRefPath(ref: string): Promise<string> {
  const m = /^([0-9a-fA-F-]{36}):(.+)$/.exec(ref);
  if (!m) return ref;
  return join(await resolveProjectVaultPath(m[1]), m[2]);
}

// project_id for a source_ref: repo/vault/chat carry a "<uuid>:" prefix -> that
// uuid; session and legacy-bare (global) refs -> null. Mirrors resolveVaultRefPath's
// prefix regex so the scope column and vault-path resolution agree on "a prefix".
function refProjectId(ref: string): string | null {
  const m = /^([0-9a-fA-F-]{36}):/.exec(ref);
  return m ? m[1] : null;
}

// A note's project: scope 'project' -> refId is the project; scope 'ticket' -> the
// ticket's project; anything else is global. Mirrors drizzle/0019's backfill CASE.
async function noteScopeProjectId(noteId: string): Promise<string | null> {
  // notes.id is a uuid column; a non-uuid ref (synthetic test refs, legacy rows)
  // would make Postgres throw on the cast rather than simply not match.
  if (!/^[0-9a-fA-F-]{36}$/.test(noteId)) return null;
  const [n] = await db.select({ scope: notes.scope, refId: notes.refId })
    .from(notes).where(eq(notes.id, noteId)).limit(1);
  if (!n || !n.refId) return null;
  if (n.scope === "project") return n.refId;
  if (n.scope === "ticket") {
    const [t] = await db.select({ projectId: tickets.projectId })
      .from(tickets).where(eq(tickets.id, n.refId)).limit(1);
    return t?.projectId ?? null;
  }
  return null;
}

// One-time backfill of embeddings.project_id from the legacy source_ref convention.
// Re-runnable: the `project_id IS NULL` guards make a second run a no-op. Exported so
// tests can seed legacy (null-projectId) rows and assert idempotency; the migration
// runs the identical statements against production data.
export async function backfillEmbeddingProjectIds(exec: Executor = db): Promise<void> {
  await exec.execute(dsql`
    UPDATE "embeddings"
    SET "project_id" = substring("source_ref" from 1 for 36)::uuid
    WHERE "source_kind" IN ('repo','vault','chat')
      AND "source_ref" ~ '^[0-9a-fA-F-]{36}:'
      AND "project_id" IS NULL`);
  await exec.execute(dsql`
    UPDATE "embeddings" e
    SET "project_id" = sub.pid
    FROM (
      SELECT n.id::text AS ref,
             CASE WHEN n.scope = 'project' THEN n.ref_id
                  WHEN n.scope = 'ticket'  THEN t.project_id
                  ELSE NULL END AS pid
      FROM notes n
      LEFT JOIN tickets t ON t.id = n.ref_id
      WHERE n.deleted_at IS NULL
    ) sub
    WHERE e.source_kind = 'note' AND e.source_ref = sub.ref
      AND e.project_id IS NULL`);
}

// The chunker version is part of the hash, so a chunker change re-indexes unchanged files.
export function fileHash(text: string): string {
  return createHash("sha256").update(`chunker:${CHUNKER_VERSION}\0`).update(text).digest("hex");
}

export function fileHashBytes(buf: Buffer): string {
  return createHash("sha256").update(`chunker:${CHUNKER_VERSION}\0`).update(buf).digest("hex");
}

function vecLiteral(v: number[]): string {
  return `[${v.join(",")}]`;
}

export async function prepareSourceDoc(
  kind: "vault" | "note" | "session" | "repo" | "chat",
  ref: string,
  text: string,
  contentHash?: string,
  projectId?: string | null,
): Promise<{
  kind: string;
  ref: string;
  hash: string;
  scopeId: string | null;
  newChunks: { index: number; content: string }[];
  reuseIds: string[];
  deadIds: string[];
}> {
  const chunks = chunkMarkdown(text);
  const hash = contentHash ?? fileHash(text);
  // Incremental diff: reuse a stored row when an incoming chunk at the SAME index has
  // identical redacted content — only new/changed chunks are embedded. Chat re-ingests
  // the whole transcript every turn; append-mostly transcripts drop from O(n^2) to
  // O(new). Key on content equality (not a hash): both strings are already in memory,
  // so equality is exact and cheaper than sha256.
  // ponytail: match is position+content, so a prepend/reorder re-embeds the shifted
  // tail; append and in-place edits (the common paths) reuse. Add an LCS diff only if
  // reorder-heavy docs ever dominate.
  // Compare md5 digests, not content: a large session's chunks read back in one
  // SELECT pass embedded PGlite's ~16 MiB result limit and fault the database.
  const existing = await db.select({ id: embeddings.id, chunkIndex: embeddings.chunkIndex, digest: dsql<string>`md5(${embeddings.content})` })
    .from(embeddings)
    .where(and(eq(embeddings.sourceKind, kind), eq(embeddings.sourceRef, ref)));
  const existingByIndex = new Map(existing.map((r) => [r.chunkIndex, r]));
  const md5 = (s: string) => createHash("md5").update(s, "utf8").digest("hex");

  const incoming = chunks.map((c) => ({ index: c.index, content: redactSecrets(c.content) }));
  const reuseIds: string[] = [];
  const reusedIndexes = new Set<number>();
  const newChunks: { index: number; content: string }[] = [];
  for (const c of incoming) {
    const prev = existingByIndex.get(c.index);
    if (prev && prev.digest === md5(c.content)) { reuseIds.push(prev.id); reusedIndexes.add(c.index); }
    else newChunks.push(c);
  }
  const deadIds = existing.filter((r) => !reusedIndexes.has(r.chunkIndex)).map((r) => r.id);

  // S5 moved scope from query-time (the old predicate resolved notes via a subquery
  // on every read, so it was right no matter who wrote the row) to WRITE time, which
  // is only right if every writer sets it. A note ref carries no "<uuid>:" prefix, so
  // resolve it from the notes table exactly as the backfill migration does; otherwise a
  // note indexed through this generic path lands unscoped and survives clearProjectKnowledge.
  const scopeId = projectId !== undefined ? projectId : (kind === "note" ? await noteScopeProjectId(ref) : refProjectId(ref));

  return { kind, ref, hash, scopeId, newChunks, reuseIds, deadIds };
}

// Rows per write statement. Each row written costs an HNSW insert, and embedded
// PGlite holds the event loop until the statement returns, so this caps one stall
// (it also keeps a statement inside PGlite's WASM memory).
export const WRITE_BATCH = 10;

export async function writeSourceDoc(
  prep: {
    kind: string;
    ref: string;
    hash: string;
    scopeId: string | null;
    newChunks: { index: number; content: string }[];
    reuseIds: string[];
    deadIds: string[];
  },
  vecs: number[][],
  embedder: Embedder,
): Promise<number> {
  const rows = prep.newChunks.map((c, i) => ({
    sourceKind: prep.kind as "vault" | "note" | "session" | "repo" | "chat",
    sourceRef: prep.ref,
    chunkIndex: c.index,
    content: c.content,
    embedding: vecs[i],
    model: embedder.model,
    dim: embedder.dim,
    contentHash: prep.hash,
    projectId: prep.scopeId,
  }));
  // Not one transaction: embedded PGlite blocks every other query until it ends, so a
  // whole document would stall reads. Each statement is at most WRITE_BATCH rows. Chunk 0
  // is written last, and the "already indexed" checks read chunk 0, so a write cut off
  // halfway is indexed again by the next run.
  // Delete dead rows first; reused rows get this hash and scope. Reused rows that already
  // carry both are skipped by the update guard: rewriting an unchanged row re-inserts its
  // vector into the HNSW index.
  const slices = <T>(xs: T[]) => {
    const out: T[][] = [];
    for (let i = 0; i < xs.length; i += WRITE_BATCH) out.push(xs.slice(i, i + WRITE_BATCH));
    return out;
  };
  const runUpdate = (ids: string[]) => db.update(embeddings).set({ contentHash: prep.hash, projectId: prep.scopeId }).where(and(
    inArray(embeddings.id, ids),
    or(ne(embeddings.contentHash, prep.hash), dsql`${embeddings.projectId} is distinct from ${prep.scopeId}`),
  ));
  // newChunks and reuseIds are in chunk order, so chunk 0 is the first entry of whichever
  // list holds it. It goes into the last statement: reversed slices, first slice last.
  for (const ids of slices(prep.deadIds)) await db.delete(embeddings).where(inArray(embeddings.id, ids));
  const updates = slices(prep.reuseIds);
  const inserts = slices(rows);
  if (prep.newChunks[0]?.index === 0) {
    for (const ids of updates) await runUpdate(ids);
    for (const slice of inserts.reverse()) await db.insert(embeddings).values(slice);
  } else {
    for (const slice of inserts) await db.insert(embeddings).values(slice);
    for (const ids of updates.reverse()) await runUpdate(ids);
  }
  bump("embed.chunks", vecs.length);
  return vecs.length;
}

export async function upsertSourceDoc(
  kind: "vault" | "note" | "session" | "repo" | "chat",
  ref: string,
  text: string,
  embedder: Embedder,
  contentHash?: string,
  projectId?: string | null,
): Promise<number> {
  const prep = await prepareSourceDoc(kind, ref, text, contentHash, projectId);
  const vecs = prep.newChunks.length ? await embedder.embed(prep.newChunks.map((c) => c.content)) : [];
  return writeSourceDoc(prep, vecs, embedder);
}

// Append-only write for growing transcripts: new chunks continue after the ref's max chunkIndex;
// existing rows for the ref are never updated or deleted.
export async function appendSourceDoc(
  kind: "vault" | "note" | "session" | "repo" | "chat",
  ref: string,
  text: string,
  embedder: Embedder,
  contentHash?: string,
  projectId?: string | null,
): Promise<number> {
  const contents = chunkMarkdown(text).map((c) => redactSecrets(c.content)).filter((c) => c.trim());
  if (!contents.length) return 0;
  const [{ max }] = await db.select({ max: dsql<number | null>`max(${embeddings.chunkIndex})` })
    .from(embeddings)
    .where(and(eq(embeddings.sourceKind, kind), eq(embeddings.sourceRef, ref)));
  const base = max === null || max === undefined ? 0 : Number(max) + 1;
  const vecs = await embedder.embed(contents);
  const hash = contentHash ?? fileHash(text);
  const scopeId = projectId !== undefined ? projectId : refProjectId(ref);
  const rows = contents.map((content, i) => ({
    sourceKind: kind, sourceRef: ref, chunkIndex: base + i, content, embedding: vecs[i],
    model: embedder.model, dim: embedder.dim, contentHash: hash, projectId: scopeId,
  }));
  await db.transaction(async (tx) => {
    for (let i = 0; i < rows.length; i += WRITE_BATCH) await tx.insert(embeddings).values(rows.slice(i, i + WRITE_BATCH));
  });
  bump("embed.chunks", vecs.length);
  return vecs.length;
}

export const EMBED_BATCH = 32;

export async function upsertSourceDocsBatched(
  kind: "vault" | "note" | "session" | "repo" | "chat",
  docs: { ref: string; text: string; contentHash?: string; projectId?: string | null }[],
  embedder: Embedder,
  batch = EMBED_BATCH,
  hooks: { onDoc?: (done: number) => void; isCancelled?: () => boolean } = {},
): Promise<{ ref: string; ok: boolean; error?: string }[]> {
  const results: { ref: string; ok: boolean; error?: string }[] = [];
  const pending: { prep: Awaited<ReturnType<typeof prepareSourceDoc>>; docIndex: number }[] = [];
  let pendingChunks = 0;
  let settled = 0;
  const settle = (i: number, r: { ref: string; ok: boolean; error?: string }) => {
    results[i] = r;
    hooks.onDoc?.(++settled);
  };

  const flush = async () => {
    if (pending.length === 0) return;
    const allChunks = pending.flatMap((p) => p.prep.newChunks.map((c) => c.content));
    try {
      const allVecs = await embedder.embed(allChunks);
      let offset = 0;
      for (const { prep, docIndex } of pending) {
        const vecs = allVecs.slice(offset, offset + prep.newChunks.length);
        offset += prep.newChunks.length;
        try {
          await writeSourceDoc(prep, vecs, embedder);
          settle(docIndex, { ref: prep.ref, ok: true });
        } catch (e) {
          settle(docIndex, { ref: prep.ref, ok: false, error: (e as Error).message });
        }
      }
    } catch (e) {
      // Batch embed failed, fall back to one-by-one
      for (const { prep, docIndex } of pending) {
        try {
          const vecs = prep.newChunks.length ? await embedder.embed(prep.newChunks.map((c) => c.content)) : [];
          await writeSourceDoc(prep, vecs, embedder);
          settle(docIndex, { ref: prep.ref, ok: true });
        } catch (err) {
          settle(docIndex, { ref: prep.ref, ok: false, error: (err as Error).message });
        }
      }
    }
    pending.length = 0;
    pendingChunks = 0;
  };

  for (let i = 0; i < docs.length; i++) {
    if (hooks.isCancelled?.()) break;
    const doc = docs[i];
    try {
      const prep = await prepareSourceDoc(kind, doc.ref, doc.text, doc.contentHash, doc.projectId);
      if (prep.newChunks.length === 0) {
        // No new chunks, just write metadata update
        await writeSourceDoc(prep, [], embedder);
        settle(i, { ref: doc.ref, ok: true });
      } else {
        pending.push({ prep, docIndex: i });
        pendingChunks += prep.newChunks.length;
        if (pendingChunks >= batch) {
          await flush();
        }
      }
    } catch (e) {
      settle(i, { ref: doc.ref, ok: false, error: (e as Error).message });
    }
  }

  await flush();
  return results.filter(Boolean);
}

export async function upsertVaultFile(path: string, text: string, embedder: Embedder, contentHash?: string, projectId?: string | null): Promise<number> {
  return upsertSourceDoc("vault", path, text, embedder, contentHash, projectId);
}

export async function deleteVaultFile(path: string): Promise<void> {
  await db.delete(embeddings)
    .where(and(eq(embeddings.sourceKind, "vault"), eq(embeddings.sourceRef, path)));
}

export async function deleteChatDoc(ref: string): Promise<void> {
  await db.delete(embeddings)
    .where(and(eq(embeddings.sourceKind, "chat"), eq(embeddings.sourceRef, ref)));
}

export async function insertNoteEmbedding(noteId: string, body: string, embedder: Embedder): Promise<boolean> {
  // Redact before chunking so a PEM block is never split across chunks; the embedder only sees this.
  const safe = redactSecrets(body);
  const chunks = chunkMarkdown(safe);
  const hash = fileHash(body);
  const parts = chunks.length ? chunks : [{ index: 0, content: safe }];
  const vecs = await embedder.embed(parts.map((c) => c.content));
  // All writers (save, update, sweep) route through here with a body they read
  // earlier. Verify it is STILL the note's body inside the write transaction —
  // otherwise a slow sweep clobbers a fresh re-embed with a stale snapshot.
  return db.transaction(async (tx) => {
    const [current] = await tx.select({
      body: notes.body, kind: notes.kind, rationale: notes.rationale,
      deletedAt: notes.deletedAt, scope: notes.scope, refId: notes.refId,
    }).from(notes).where(eq(notes.id, noteId)).limit(1);
    // Compare against noteIndexText's output (decisions embed body+rationale),
    // not the raw body column, so a stale writer is detected correctly.
    const currentIndexText = current ? noteIndexText(current) : undefined;
    if (!current || current.deletedAt || currentIndexText !== body) return false; // stale writer: no-op
    await tx.delete(embeddings)
      .where(and(eq(embeddings.sourceKind, "note"), eq(embeddings.sourceRef, noteId)));
    let noteProjectId: string | null = null;
    if (current.scope === "project") noteProjectId = current.refId ?? null;
    else if (current.scope === "ticket" && current.refId) {
      const [tk] = await tx.select({ projectId: tickets.projectId })
        .from(tickets).where(eq(tickets.id, current.refId)).limit(1);
      noteProjectId = tk?.projectId ?? null;
    }
    await tx.insert(embeddings).values(parts.map((c, i) => ({
      sourceKind: "note" as const, sourceRef: noteId, chunkIndex: c.index,
      content: c.content, embedding: vecs[i], model: embedder.model, dim: embedder.dim,
      contentHash: hash, projectId: noteProjectId,
    })));
    return true;
  });
}

export type GitignoreDirs = { anyDepth: Set<string>; rooted: Set<string> };

const GITIGNORE_DIR_RE = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;

// Plain dir names / literal paths only; wildcards, classes, negations ignored.
export function parseGitignoreDirs(text: string): GitignoreDirs {
  const out: GitignoreDirs = { anyDepth: new Set(), rooted: new Set() };
  for (const raw of text.split(/\r?\n/)) {
    let line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith("!")) continue;
    const anchored = line.startsWith("/");
    if (anchored) line = line.slice(1);
    if (line.endsWith("/")) line = line.slice(0, -1);
    if (!GITIGNORE_DIR_RE.test(line)) continue;
    const segs = line.split("/");
    if (segs.some((s) => s === "." || s === "..")) continue;
    if (!anchored && segs.length === 1) out.anyDepth.add(line);
    else out.rooted.add(line);
  }
  return out;
}

function readGitignoreDirs(root: string): GitignoreDirs {
  const out: GitignoreDirs = { anyDepth: new Set(), rooted: new Set() };
  for (const file of [join(root, ".gitignore"), join(root, ".git", "info", "exclude")]) {
    try {
      const parsed = parseGitignoreDirs(readFileSync(file, "utf-8"));
      parsed.anyDepth.forEach((d) => out.anyDepth.add(d));
      parsed.rooted.forEach((d) => out.rooted.add(d));
    } catch {
      // missing file, or .git is a file (worktree): nothing to read
    }
  }
  return out;
}

export function walkRepoDocs(
  root: string,
  currentDir = root,
  depth = 0,
  files: string[] = [],
  ignore: GitignoreDirs = readGitignoreDirs(root),
): string[] {
  if (depth > 4) return files;
  try {
    const entries = readdirSync(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      const name = entry.name;
      if (entry.isDirectory()) {
        if (name === "node_modules" || name === ".git" || name === "coverage" || name === "build" || /^dist/.test(name)) continue;
        if (existsSync(join(currentDir, name, ".git"))) continue; // nested worktree, submodule or clone
        if (ignore.anyDepth.has(name)) continue;
        if (ignore.rooted.size && ignore.rooted.has(relative(root, join(currentDir, name)).split(sep).join("/"))) continue;
        walkRepoDocs(root, join(currentDir, name), depth + 1, files, ignore);
      } else {
        if (/\.md$/i.test(name) || /^readme/i.test(name) || name === "CLAUDE.md" || name === "AGENTS.md") {
          files.push(join(currentDir, name));
        }
      }
    }
  } catch (e) {
    // skip unreadable
  }
  return files;
}

export async function indexRepoDocs(
  projectId: string,
  ctx?: JobCtx,
): Promise<{ indexed: number; skipped: number; removed: number; cancelled?: boolean }> {
  const [p] = await db.select().from(projects).where(eq(projects.id, projectId));
  if (!p) throw new NotFoundError(`project not found: ${projectId}`);
  if (!p.repoPath) throw new ConflictError("project has no repoPath set");
  const root = p.repoPath;
  const embedder = getEmbedder();
  const files = walkRepoDocs(root);
  ctx?.progress({ phase: "reading docs", done: 0, total: files.length });
  let skipped = 0;
  const items: { ref: string; text: string }[] = [];

  for (let i = 0; i < files.length; i++) {
    if (ctx?.cancelled) break;
    const file = files[i];
    try {
      const stat = statSync(file);
      if (stat.size > 200 * 1024) {
        skipped++;
        continue;
      }
      const text = await readFile(file, "utf-8");
      const relPosix = relative(root, file).split(sep).join("/");
      const ref = `${projectId}:${relPosix}`;
      items.push({ ref, text });
    } catch (e) {
      // skip unreadable file
    } finally {
      ctx?.progress({ done: i + 1 });
    }
  }

  ctx?.progress({ phase: "embedding docs", done: 0, total: items.length });
  const results = await upsertSourceDocsBatched("repo", items, embedder, EMBED_BATCH, {
    onDoc: (n) => ctx?.progress({ done: n }),
    isCancelled: () => !!ctx?.cancelled,
  });
  const indexed = results.filter((r) => r.ok).length;
  const kept = results.filter((r) => r.ok).map((r) => r.ref);

  if (ctx?.cancelled) {
    // A partial kept list would delete docs that were never processed.
    return { indexed, skipped, removed: 0, cancelled: true };
  }

  ctx?.progress({ phase: "removing stale docs" });
  const removedRows = await db.delete(embeddings)
    .where(and(
      eq(embeddings.sourceKind, "repo"),
      like(embeddings.sourceRef, `${projectId}:%`),
      kept.length ? notInArray(embeddings.sourceRef, kept) : undefined
    ))
    .returning({ ref: embeddings.sourceRef });
  const removed = new Set(removedRows.map(r => r.ref)).size;
  // upsertSourceDoc diffs per chunk, so re-indexing only embeds changed/new chunks;
  // unchanged repo docs cost one content compare (no embeds). No per-file gate needed.
  return { indexed, skipped, removed };
}

export async function repoIndexed(projectId: string): Promise<boolean> {
  const [row] = await db.select({ id: embeddings.id }).from(embeddings)
    .where(and(eq(embeddings.sourceKind, "repo"), like(embeddings.sourceRef, `${projectId}:%`)))
    .limit(1);
  return !!row;
}

// Column-indexed scope (S5). project_id = P is project-only, so clearProjectKnowledge
// deletes exactly this project's rows and knowledgeGraph keeps project/global disjoint.
export function projectScopeWhere(projectId: string) {
  return dsql`(project_id = ${projectId}::uuid)`;
}

// Global = curated shared knowledge visible in EVERY project: global-scope notes,
// rules and decisions, the legacy shared vault (no "<uuid>:" prefix), project-less chat.
// Unattributed SESSIONS (project_id NULL, source_kind 'session') are NOT global: they
// appear only in the unscoped view. Flip this one predicate to change that.
function globalScopeWhere() {
  return dsql`(project_id IS NULL AND source_kind <> 'session')`;
}

// Rows visible in project P. searchKnowledge uses it; knowledgeGraph budgets its two
// halves (projectScopeWhere, globalScopeWhere) as separate groups.
export type Provenance = "owner" | "agent" | "auto";

export const PROVENANCE_WEIGHT: Record<Provenance, number> = {
  owner: 1.2,
  agent: 1.0,
  auto: 0.8,
};

export const SESSION_WEIGHT = 0.7;

export function projectVisibleWhere(projectId: string) {
  return dsql`(${projectScopeWhere(projectId)} OR ${globalScopeWhere()})`;
}

// ponytail: fixed floor, not per-embedder (unmeasured for both all-MiniLM-L6-v2 and voyage-code-3; tune on real data). Ceiling: a different embedder shifts the scale. Upgrade: calibrate per embedder.model and store it in settings.
export const MIN_SCORE = 0.35;

const STOP_WORDS = new Set(("a an and are as at be by can did do does for from has have how i if in into is it its of on or our " +
  "out so than that the their them then there this to was we what when where which while who why will with you your my me not no yes").split(" "));
// Above this many matching chunks the words pick nothing out.
const TEXT_MATCH_CAP = 200;

// tsquery text for exact-word search: identifiers if the query has any, else all its words.
export function termQuery(query: string): string | null {
  const words = [...new Set(query.match(/[A-Za-z0-9_][A-Za-z0-9_./:-]*[A-Za-z0-9_]|[A-Za-z0-9]+/g) ?? [])]
    .filter((w) => /[A-Za-z0-9]/.test(w) && !STOP_WORDS.has(w.toLowerCase()));
  const ids = words.filter((w) => /[a-z0-9][A-Z]|[A-Za-z0-9][_./][A-Za-z0-9]/.test(w) || (w.length >= 6 && /\d/.test(w) && /[A-Za-z]/.test(w)));
  const terms = (ids.length ? ids : words).slice(0, 16).map((w) => {
    const parts = w.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[^A-Za-z0-9]+/g, " ").trim().toLowerCase().split(" ");
    return `(${parts.join(" <-> ")})`;
  });
  return terms.length ? terms.join(ids.length ? " | " : " & ") : null;
}

export async function searchKnowledge(
  query: string,
  opts: { limit?: number; projectId?: string; caller?: string; minScore?: number } = {},
  embedder: Embedder = getEmbedder(),
): Promise<{ content: string; sourceKind: string; sourceRef: string; score: number; citation: string; createdAt: string }[]> {
  const [qv] = await embedder.embed([query]);
  const limit = opts.limit ?? 5;
  const minScore = opts.minScore ?? MIN_SCORE;
  const lit = vecLiteral(qv);
  const scope = opts.projectId
    ? dsql`AND ${projectVisibleWhere(opts.projectId)}`
    : dsql`AND (project_id IS NULL OR project_id NOT IN (select id from projects where left(key, 7) = 'replay-'))`;
  // Source and provenance weight of a candidate row c (joined to its note n).
  const weight = dsql`(case
                when c.source_kind = 'session'
                  then (1.0 / (1.0 + extract(epoch from (now() - c.created_at)) / (86400.0 * 90)))
                else 1.0::float8 end)
           * (case
                when c.source_kind = 'session' then ${SESSION_WEIGHT}::float8
                when c.source_kind = 'note' then (case n.provenance
                  when 'owner' then ${PROVENANCE_WEIGHT.owner}::float8
                  when 'auto'  then ${PROVENANCE_WEIGHT.auto}::float8
                  else ${PROVENANCE_WEIGHT.agent}::float8 end)
                else 1.0::float8 end)`;
  const score = dsql`(1 - c.cosine_distance) * ${weight}`;
  // Cosine distance; filter to active dim so mixed-dim rows never compare.
  // SET LOCAL needs the same connection as the query, hence the transaction.
  // ef_search 100 (default 40): the dim filter runs AFTER the ANN scan, so
  // mixed-dim/mixed-source indexes need a wider candidate pool or exact
  // matches fall out of the top-k as the table grows.
  // Inner query does the ANN scan (cheap, index-assisted) over a wider
  // candidate pool; outer query re-ranks that pool by score, applying the
  // recency decay to session chunks only (repo/vault/note keep their rank),
  // so the HNSW index is never asked to order by anything but distance.
  const res: unknown = await db.transaction(async (tx) => {
    await tx.execute(dsql`set local hnsw.ef_search = 200`);
    return tx.execute(dsql`
    select c.source_kind, c.source_ref, c.content, c.created_at,
           ${score} as score
    from (
      select source_kind, source_ref, content, created_at,
             embedding <=> ${lit}::vector as cosine_distance
      from embeddings
      where dim = ${embedder.dim}
      ${scope}
      order by embedding <=> ${lit}::vector
      limit ${limit * 4}
    ) c
    left join notes n on c.source_kind = 'note' and n.id::text = c.source_ref
    where 1 - c.cosine_distance >= ${minScore}
    order by score desc
    limit ${limit * 2}`);
  });
  // Exact words, which vector search misses for identifiers. No minScore: a row that has them is relevant.
  let textRes: unknown = [];
  // ponytail: a phrase whose parts are common but rarely adjacent is rechecked row by row (about 0.35 ms each);
  // a stored tsvector would remove that, at the price of a table rewrite.
  const terms = termQuery(query);
  if (terms) {
    try {
      textRes = await db.transaction(async (tx) => {
        // No statistics in the embedded database: a sequential scan would compute the words of every row.
        await tx.execute(dsql`set local enable_seqscan = off`);
        return tx.execute(dsql`
        with m as materialized (
          select id from embeddings
          where ${embeddingTerms} @@ ${terms}::tsquery and is_document_kind(source_kind) and dim = ${embedder.dim}
          ${scope}
          limit ${TEXT_MATCH_CAP + 1}
        )
        select c.source_kind, c.source_ref, c.content, c.created_at, ${score} as score
        from (
          select source_kind, source_ref, content, created_at,
                 embedding <=> ${lit}::vector as cosine_distance
          from embeddings
          where id in (select id from m) and (select count(*) from m) <= ${TEXT_MATCH_CAP}
        ) c
        left join notes n on c.source_kind = 'note' and n.id::text = c.source_ref
        order by ts_rank_cd(${embeddingTerms}, ${terms}::tsquery, 1) * ${weight} desc
        limit ${limit * 2}`);
      });
    } catch (e) {
      console.warn(`knowledge: text search failed: ${(e as Error).message}`);
    }
  }
  // Merge both lists by reciprocal rank; a chunk found by both rises.
  const merged = new Map<string, { row: any; points: number }>();
  for (const list of [res, textRes]) {
    const seen = new Set<string>();
    for (const row of (Array.isArray(list) ? list : (list as { rows: unknown[] }).rows) as any[]) {
      const h = fileHash(row.content);
      if (seen.has(h)) continue;
      seen.add(h);
      const m = merged.get(h) ?? { row, points: 0 };
      m.points += 1 / (60 + seen.size);
      merged.set(h, m);
    }
  }
  const out = [...merged.values()]
    .sort((a, b) => b.points - a.points)
    .slice(0, limit)
    .map(({ row: r }) => ({
      content: r.content, sourceKind: r.source_kind, sourceRef: r.source_ref,
      score: Number(r.score), citation: r.source_ref,
      createdAt: new Date(r.created_at).toISOString(),
    }));
  await logKnowledgeQuery({
    caller: opts.caller ?? "unknown",
    projectId: opts.projectId,
    hitKinds: out.map((h) => h.sourceKind),
    topScore: out.length ? Math.max(...out.map((h) => h.score)) : undefined,
    queryText: query,
  });
  return out;
}

// Removes exactly the project's indexed chunks — repo docs, project-vault files,
// project-mapped sessions, and project/ticket note chunks — as defined by the shared
// scoping predicate. Leaves global sources (legacy shared vault, unmatched sessions)
// and every notes row itself. Takes an executor so deleteProject can call it inside its transaction.
export async function clearProjectKnowledge(projectId: string, executor: Executor = db): Promise<number> {
  const rows = await executor.delete(embeddings)
    .where(projectScopeWhere(projectId))
    .returning({ id: embeddings.id });
  return rows.length;
}

export async function listSessionDocs(limit = 50, projectId?: string): Promise<{ ref: string; chunkCount: number; created_at: string; excerpt: string }[]> {
  const scope = projectId ? dsql`AND ${projectScopeWhere(projectId)}` : dsql``;
  const rows: unknown = await db.execute(dsql`
    SELECT source_ref, count(id) as chunk_count, max(created_at) as created_at
    FROM embeddings
    WHERE source_kind = 'session' ${scope}
    GROUP BY source_ref
    ORDER BY created_at DESC
    LIMIT ${limit}
  `);
  
  const aggRows = (Array.isArray(rows) ? rows : (rows as { rows: unknown[] }).rows) as any[];
  if (!aggRows.length) return [];
  
  const refs = aggRows.map(r => String(r.source_ref));
  const chunkRows = await db.select({ sourceRef: embeddings.sourceRef, content: embeddings.content })
    .from(embeddings)
    .where(and(eq(embeddings.sourceKind, "session"), eq(embeddings.chunkIndex, 0), inArray(embeddings.sourceRef, refs)));
    
  const chunkMap = new Map(chunkRows.map(c => [c.sourceRef, c.content]));
  
  return aggRows.map(r => ({
    ref: r.source_ref,
    chunkCount: Number(r.chunk_count),
    created_at: new Date(r.created_at).toISOString(),
    excerpt: (chunkMap.get(r.source_ref) || "").slice(0, 200)
  }));
}

// Indexed chunks reassembled in order; null when the ref is not indexed. Paged:
// an appended session can grow past embedded PGlite's ~16 MiB result limit.
async function indexedText(kind: "session" | "chat" | "repo", ref: string): Promise<string | null> {
  const parts: string[] = [];
  for (let offset = 0; ; offset += 1000) {
    const rows = await db.select({ content: embeddings.content })
      .from(embeddings)
      .where(and(eq(embeddings.sourceKind, kind), eq(embeddings.sourceRef, ref)))
      .orderBy(embeddings.chunkIndex, embeddings.id)
      .limit(1000).offset(offset);
    parts.push(...rows.map((r) => r.content));
    if (rows.length < 1000) break;
  }
  return parts.length ? parts.join("\n\n") : null;
}

export async function getKnowledgeSource(kind: string, ref: string): Promise<string> {
  if (kind === "vault") {
    // Only serve refs that exist in the knowledge index (exact sourceRef match).
    // Without this check the endpoint is an arbitrary file read for any actor.
    const [indexed] = await db.select({ id: embeddings.id }).from(embeddings)
      .where(and(eq(embeddings.sourceKind, "vault"), eq(embeddings.sourceRef, ref))).limit(1);
    if (!indexed) return `Error: ${ref} is not an indexed vault source.`;
    try {
      return await readFile(await resolveVaultRefPath(ref), "utf-8");
    } catch (e) {
      return `Error: Could not read vault file ${ref}.`;
    }
  } else if (kind === "note") {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(ref)) return `Error: Note ${ref} not found.`;
    const [noteRow] = await db.select({ body: notes.body }).from(notes).where(and(eq(notes.id, ref), isNull(notes.deletedAt))).limit(1);
    return noteRow ? noteRow.body : `Error: Note ${ref} not found.`;
  } else if (kind === "session") {
    return (await indexedText("session", ref)) ?? `Error: Session ${ref} not found in the index.`;
  } else if (kind === "chat") {
    return (await indexedText("chat", ref)) ?? `Error: Chat ${ref} not found in the index.`;
  } else if (kind === "repo") {
    // Same exact-sourceRef gate as vault: never an arbitrary file read.
    const chunks = await indexedText("repo", ref);
    if (chunks === null) return `Error: ${ref} is not an indexed repo source.`;
    const m = /^([0-9a-fA-F-]{36}):(.+)$/.exec(ref);
    if (!m) return `Error: ${ref} is not a valid repo source ref.`;
    const [p] = await db.select({ repoPath: projects.repoPath }).from(projects).where(eq(projects.id, m[1])).limit(1);
    if (!p?.repoPath) return chunks; // repo moved/unset: indexed text is still the source
    const inside = (root: string, file: string) => {
      const rel = relative(root, file);
      return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
    };
    const file = join(p.repoPath, m[2]);
    if (!inside(p.repoPath, file)) return `Error: ${ref} resolves outside the project repo.`;
    let realFile: string;
    try {
      realFile = await realpath(file);
    } catch {
      return chunks; // file gone: fall back to indexed chunks
    }
    let realRoot: string;
    try { realRoot = await realpath(p.repoPath); } catch { return chunks; }
    // Symlinks/junctions: compare canonical paths (repoPath itself may be a junction).
    if (!inside(realRoot, realFile)) return `Error: ${ref} resolves outside the project repo.`;
    try {
      return await readFile(realFile, "utf-8");
    } catch {
      return chunks;
    }
  }
  return `Error: Unknown source kind ${kind}`;
}

// Round-robin fair-share: each kind present in `rows` drafts its newest unused
// row in turn until the budget fills; unused capacity spills to kinds with more
// rows. Rows must arrive grouped per kind, newest-first within each kind.
// Guarantees every present kind appears when limit >= number of kinds.
function budgetByKind(rows: any[], limit: number): any[] {
  const byKind = new Map<string, any[]>();
  for (const r of rows) {
    const k = String(r.source_kind);
    let arr = byKind.get(k);
    if (!arr) { arr = []; byKind.set(k, arr); }
    arr.push(r);
  }
  const kinds = [...byKind.keys()];
  const cursor = new Map(kinds.map((k) => [k, 0]));
  const out: any[] = [];
  let progress = true;
  while (out.length < limit && progress) {
    progress = false;
    for (const k of kinds) {
      if (out.length >= limit) break;
      const arr = byKind.get(k)!;
      const i = cursor.get(k)!;
      if (i < arr.length) {
        out.push(arr[i]);
        cursor.set(k, i + 1);
        progress = true;
      }
    }
  }
  return out;
}

export const GRAPH_MAX_LIMIT = 1000;

// ponytail: edge building is O(n^2) in JS, ~500k cosine pairs at the 1000 cap.
export function clampGraphLimit(raw: unknown, fallback = 60): number {
  const n = Math.floor(Number(raw));
  return Number.isFinite(n) && n > 0 ? Math.min(n, GRAPH_MAX_LIMIT) : fallback;
}

export async function knowledgeGraph(limit = 60, projectId?: string, refs?: string[]): Promise<{ nodes: { id: string; kind: string; chunks: number; createdAt: string }[]; edges: { a: string; b: string; w: number }[] }> {
  limit = clampGraphLimit(limit);
  // repo nodes carry a "<projectId>:" sourceRef prefix. Sessions with a project_id
  // are project rows; sessions with no project_id (unmatched) are excluded from a
  // project view and shown only unscoped.
  // note nodes map to a project via scope+refId; global-scope notes are global.
  // the legacy vault (no project prefix) and project-less chat are global.
  const unwrap = (r: unknown) => (Array.isArray(r) ? r : (r as { rows: unknown[] }).rows) as any[];
  const perKindQuery = (where: ReturnType<typeof dsql>) => db.execute(dsql`
    SELECT source_ref, source_kind, chunk_count, created_at FROM (
      SELECT source_ref, source_kind, count(id) AS chunk_count, max(created_at) AS created_at,
        row_number() OVER (PARTITION BY source_kind ORDER BY max(created_at) DESC) AS rn
      FROM embeddings
      ${where}
      GROUP BY source_ref, source_kind
    ) sub
    WHERE rn <= ${limit}
    ORDER BY source_kind ASC, rn ASC
  `);

  // Test-only scoping: restrict candidates to caller-supplied refs so a test can
  // assert against exactly its own seeded rows without truncating the shared table.
  const refWhere = refs && refs.length ? inArray(embeddings.sourceRef, refs) : null;
  let rows: any[];
  if (projectId) {
    // Budget the node list so a project's own nodes are never crowded out by the
    // globally-shared, always-newer session/vault stream. Project-scoped nodes
    // (repo docs + this project's sessions + this project's project/ticket notes)
    // are selected FIRST, then remaining slots fill with global nodes (vault +
    // global-scope notes + project-less chat), newest-first within each group.
    // The two groups are disjoint (project_id = P vs NULL) so no dedup is needed.
    const projectWhere = refWhere
      ? dsql`WHERE ${projectScopeWhere(projectId)} AND ${refWhere}`
      : dsql`WHERE ${projectScopeWhere(projectId)}`;
    const globalWhere = refWhere
      ? dsql`WHERE ${globalScopeWhere()} AND ${refWhere}`
      : dsql`WHERE ${globalScopeWhere()}`;
    // Fair-share by kind within each group (round-robin) so repo docs and
    // project-vault files always appear next to notes even when notes are newer.
    const projectRows = budgetByKind(unwrap(await perKindQuery(projectWhere)), limit);
    const globalRows = budgetByKind(unwrap(await perKindQuery(globalWhere)), limit);
    // Reserve a floor for global (shared vault/note/chat) nodes so shared knowledge
    // stays visible even when a project has more than `limit` nodes; project-first
    // for the remaining budget, newest-first within each group.
    const GLOBAL_FLOOR = Math.floor(limit * 0.25);
    const reservedGlobal = globalRows.slice(0, GLOBAL_FLOOR);
    const projectTake = projectRows.slice(0, limit - reservedGlobal.length);
    const extraGlobal = globalRows.slice(reservedGlobal.length, limit - projectTake.length);
    rows = [...projectTake, ...reservedGlobal, ...extraGlobal].slice(0, limit);
  } else {
    // Fair-share the budget across kinds so the high-volume, always-newest
    // session stream can't starve vault/note/repo (which plain newest-first-
    // across-all-kinds would drop entirely). Fetch top-`limit` per kind, then
    // round-robin. Total node count still bounded by `limit`.
    rows = budgetByKind(unwrap(await perKindQuery(refWhere ? dsql`WHERE ${refWhere}` : dsql``)), limit);
  }
  if (!rows.length) return { nodes: [], edges: [] };

  const rowRefs = rows.map(r => String(r.source_ref));
  const chunkRows = await db.select({ sourceRef: embeddings.sourceRef, embedding: dsql<string>`${embeddings.embedding}::text` })
    .from(embeddings)
    .where(and(eq(embeddings.chunkIndex, 0), inArray(embeddings.sourceRef, rowRefs)));

  const embMap = new Map(chunkRows.map(c => {
    let arr: number[] = [];
    try {
      arr = JSON.parse(c.embedding);
    } catch (e) {
      // In case the pgvector format is [1,2,3] string instead of array
      const s = c.embedding.trim();
      if (s.startsWith('[') && s.endsWith(']')) {
        arr = s.slice(1, -1).split(',').map(Number);
      }
    }
    return [c.sourceRef, arr];
  }));

  const nodes = rows.map(r => ({
    id: String(r.source_ref),
    kind: String(r.source_kind),
    chunks: Number(r.chunk_count),
    createdAt: new Date(r.created_at).toISOString()
  }));

  function dot(a: number[], b: number[]) {
    let sum = 0;
    for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
    return sum;
  }
  function mag(a: number[]) {
    let sum = 0;
    for (let i = 0; i < a.length; i++) sum += a[i] * a[i];
    return Math.sqrt(sum);
  }
  function cosine(a: number[], b: number[]) {
    const mA = mag(a);
    const mB = mag(b);
    if (mA === 0 || mB === 0) return 0;
    return dot(a, b) / (mA * mB);
  }

  // ponytail: edges cost O(n²) in JS. At the 1000 cap that is about 500k cosine
  // pairs per request. Leave this comment at the clamp.
  const edges: { a: string; b: string; w: number }[] = [];
  for (let i = 0; i < nodes.length; i++) {
    for (let j = i + 1; j < nodes.length; j++) {
      const eA = embMap.get(nodes[i].id);
      const eB = embMap.get(nodes[j].id);
      if (eA && eB && eA.length > 0 && eA.length === eB.length) {
        const w = cosine(eA, eB);
        if (w >= 0.45) {
          edges.push({ a: nodes[i].id, b: nodes[j].id, w });
        }
      }
    }
  }

  edges.sort((a, b) => b.w - a.w);
  
  return { nodes, edges: edges.slice(0, 200) };
}

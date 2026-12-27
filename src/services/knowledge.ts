import { createHash, randomUUID } from "node:crypto";
import { statSync, readdirSync, readFileSync, existsSync } from "node:fs";
import { readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { resolveProjectVaultPath } from "../ingest/vault-path.js";
import { and, eq, gt, isNull, inArray, like, ne, notInArray, or, sql as dsql } from "drizzle-orm";
import { db } from "../db/client.js";
import { embeddings, embeddingTerms, notes, projects, sessionNames, tickets } from "../db/schema.js";
import { ConflictError, NotFoundError, errorReason } from "./errors.js";
import { relatives } from "./projects.js";
import { getSetting, setSetting } from "./settings.js";

type Executor = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];
import { CHUNKER_VERSION, chunkMarkdown } from "../knowledge/chunker.js";
import { getEmbedder, VOYAGE_4, VOYAGE_MODELS, type Embedder } from "../knowledge/embedder.js";
import type { JobCtx } from "./jobs.js";
import { redactSecrets } from "../forge/redact.js";
import { logKnowledgeQuery } from "./usage.js";
import { bump } from "../services/metrics.js";
import { noteIndexText } from "./note-index-text.js";
import { decodeText } from "../ingest/sessions/tail.js";
import { IMAGE_NOTE } from "../ingest/sessions/source.js";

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

// Postgres text cannot hold a zero byte. Four or more that alternate with characters are UTF-16 read as
// UTF-8: they go, and the run becomes a word of its own. Any other separates words (environ, find -print0)
// and becomes a space, because redactSecrets needs the word boundary. Before chunking, so that it sees whole words.
// ponytail: a key at the start or end of big-endian text stays unmasked if other text comes right before that text.
export const noZeroBytes = (text: string) => text
  .replace(/(?:[^\0]\0){4,}|(?:\0[^\0]){4,}/g, (run, at: number) =>
    `${/\w/.test(text.charAt(at - 1)) ? " " : ""}${run.replaceAll("\0", "")} `)
  .replaceAll("\0", " ");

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
  newChunks: { index: number; content: string; oldId?: string }[];
  reuseIds: string[];
  staleIds: string[];
  deadIds: string[];
}> {
  const chunks = chunkMarkdown(noZeroBytes(text));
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
  const existing = await db.select({ id: embeddings.id, chunkIndex: embeddings.chunkIndex, digest: dsql<string>`md5(${embeddings.content})`, hash: embeddings.contentHash, projectId: embeddings.projectId })
    .from(embeddings)
    .where(and(eq(embeddings.sourceKind, kind), eq(embeddings.sourceRef, ref)));
  const existingByIndex = new Map(existing.map((r) => [r.chunkIndex, r]));
  const md5 = (s: string) => createHash("md5").update(s, "utf8").digest("hex");

  const incoming = chunks.map((c) => ({ index: c.index, content: redactSecrets(c.content) }));
  const reused: typeof existing = [];
  const newChunks: { index: number; content: string; oldId?: string }[] = [];
  for (const c of incoming) {
    const prev = existingByIndex.get(c.index);
    existingByIndex.delete(c.index);
    if (prev && prev.digest === md5(c.content)) reused.push(prev);
    else newChunks.push({ ...c, oldId: prev?.id });
  }
  // What is left lies past the new end.
  const deadIds = [...existingByIndex.values()].map((r) => r.id);

  // S5 moved scope from query-time (the old predicate resolved notes via a subquery
  // on every read, so it was right no matter who wrote the row) to WRITE time, which
  // is only right if every writer sets it. A note ref carries no "<uuid>:" prefix, so
  // resolve it from the notes table exactly as the backfill migration does; otherwise a
  // note indexed through this generic path lands unscoped and survives clearProjectKnowledge.
  const scopeId = projectId !== undefined ? projectId : (kind === "note" ? await noteScopeProjectId(ref) : refProjectId(ref));

  // Reused rows that must be written. Only chunk 0 carries the current hash (the "already indexed" checks
  // read it), because each rewritten row puts its vector into the HNSW index again and leaves a dead entry.
  const reuseIds = reused.map((r) => r.id);
  const staleIds = reused
    .filter((r) => r.projectId !== scopeId || (r.chunkIndex === 0 && (r.hash !== hash || newChunks.length > 0)))
    .map((r) => r.id);

  return { kind, ref, hash, scopeId, newChunks, reuseIds, staleIds, deadIds };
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
    newChunks: { index: number; content: string; oldId?: string }[];
    reuseIds: string[];
    staleIds: string[];
    deadIds: string[];
  },
  vecs: number[][],
  label: Pick<Embedder, "model" | "dim">,
): Promise<number> {
  const rows = prep.newChunks.map((c, i) => ({
    id: randomUUID(),
    sourceKind: prep.kind as "vault" | "note" | "session" | "repo" | "chat",
    sourceRef: prep.ref,
    chunkIndex: c.index,
    content: c.content,
    embedding: vecs[i],
    model: label.model,
    dim: label.dim,
    contentHash: prep.hash,
    projectId: prep.scopeId,
  }));
  // Not one transaction: embedded PGlite blocks every other query until it ends, so a
  // whole document would stall reads. Each step writes at most WRITE_BATCH rows and deletes
  // the rows they replace in the same transaction, so a step that the database refuses leaves
  // the old rows. By id: when another write has replaced them meanwhile, the unique index
  // refuses this one. The "already indexed" checks read the hash of chunk 0. If parts are new,
  // it goes before the first of several steps and comes back in the last one, so a write cut off
  // halfway is indexed again by the next run, also when the document has its old text again.
  const slices = <T>(xs: T[]) => {
    const out: T[][] = [];
    for (let i = 0; i < xs.length; i += WRITE_BATCH) out.push(xs.slice(i, i + WRITE_BATCH));
    return out;
  };
  const oldIds = slices(prep.newChunks.map((c) => c.oldId));
  const inserts = slices(rows).map((slice, i) => async (tx: Executor) => {
    await tx.delete(embeddings).where(inArray(embeddings.id, oldIds[i].flatMap((id) => id ?? [])));
    await tx.insert(embeddings).values(slice);
  });
  // The guard skips a row that already carries both, so that its vector is not inserted again.
  const updates = slices(prep.staleIds).map((ids) => async (tx: Executor) => {
    await tx.update(embeddings).set({ contentHash: prep.hash, projectId: prep.scopeId }).where(and(
      inArray(embeddings.id, ids),
      or(and(eq(embeddings.chunkIndex, 0), ne(embeddings.contentHash, prep.hash)), dsql`${embeddings.projectId} is distinct from ${prep.scopeId}`),
    ));
  });
  // newChunks and staleIds are in chunk order, so chunk 0 is in the first slice of whichever list holds it.
  const steps = prep.newChunks[0]?.index === 0 ? [...updates, ...inserts.reverse()] : [...inserts, ...updates.reverse()];
  const last = steps.pop();
  const ofDoc = and(eq(embeddings.sourceKind, prep.kind as any), eq(embeddings.sourceRef, prep.ref));
  try {
    if (steps.length && rows.length) await db.update(embeddings).set({ contentHash: "" }).where(and(ofDoc, eq(embeddings.chunkIndex, 0)));
    for (const step of steps) await db.transaction(step);
    await db.transaction(async (tx) => {
      await tx.delete(embeddings).where(inArray(embeddings.id, prep.deadIds));
      await last?.(tx);
      // Another write has added or replaced rows meanwhile, or chunk 0 carries another text's hash.
      const stored = await tx.select({ id: embeddings.id, chunkIndex: embeddings.chunkIndex, hash: embeddings.contentHash }).from(embeddings).where(ofDoc);
      const mine = new Set([...prep.reuseIds, ...rows.map((r) => r.id)]);
      if (stored.length !== mine.size || stored.some((r) => !mine.has(r.id) || (r.chunkIndex === 0 && r.hash !== prep.hash)))
        throw new ConflictError("another write has changed this document");
    });
  } catch (e) {
    // drizzle wraps the driver's error; the pg code is on the error or its cause.
    const err = e as { code?: unknown; cause?: { code?: unknown } } | null;
    if (err?.code === "23505" || err?.cause?.code === "23505") throw new ConflictError("another write has changed this document");
    throw e;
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
  const contents = chunkMarkdown(noZeroBytes(text)).map((c) => redactSecrets(c.content)).filter((c) => c.trim());
  if (!contents.length) return 0;
  const [{ max }] = await db.select({ max: dsql<number | null>`max(${embeddings.chunkIndex})` })
    .from(embeddings)
    .where(and(eq(embeddings.sourceKind, kind), eq(embeddings.sourceRef, ref)));
  const base = max === null || max === undefined ? 0 : Number(max) + 1;
  const vecs = await embedder.embed(contents);
  const hash = contentHash ?? fileHash(text);
  const scopeId = projectId !== undefined ? projectId : refProjectId(ref);
  const rows = contents.map((content, i) => ({
    id: randomUUID(), sourceKind: kind, sourceRef: ref, chunkIndex: base + i, content, embedding: vecs[i],
    model: embedder.model, dim: embedder.dim, contentHash: hash, projectId: scopeId,
  }));
  // Not one transaction, for the reason given in writeSourceDoc. A failed append removes what it
  // wrote, because the caller appends the same text again on its next run. By id: a second append
  // to the same ref can run after a cancelled job, and its rows must stay.
  try {
    for (let i = 0; i < rows.length; i += WRITE_BATCH) await db.insert(embeddings).values(rows.slice(i, i + WRITE_BATCH));
  } catch (e) {
    await db.delete(embeddings).where(inArray(embeddings.id, rows.map((r) => r.id)));
    throw e;
  }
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
      const label = { model: embedder.model, dim: embedder.dim };
      let offset = 0;
      for (const { prep, docIndex } of pending) {
        const vecs = allVecs.slice(offset, offset + prep.newChunks.length);
        offset += prep.newChunks.length;
        try {
          await writeSourceDoc(prep, vecs, label);
          settle(docIndex, { ref: prep.ref, ok: true });
        } catch (e) {
          settle(docIndex, { ref: prep.ref, ok: false, error: errorReason(e) });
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
          settle(docIndex, { ref: prep.ref, ok: false, error: errorReason(err) });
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
      settle(i, { ref: doc.ref, ok: false, error: errorReason(e) });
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

export async function deleteSessionDocs(refs: string[]): Promise<void> {
  if (!refs.length) return;
  await db.delete(embeddings).where(and(eq(embeddings.sourceKind, "session"), inArray(embeddings.sourceRef, refs)));
  await db.delete(sessionNames).where(inArray(sessionNames.sourceRef, refs));
}

const FORGOTTEN_SESSIONS = "knowledge.forgottenSessions";

export async function forgottenSessions(): Promise<Set<string>> {
  try {
    const list: unknown = JSON.parse((await getSetting(FORGOTTEN_SESSIONS)) ?? "[]");
    return new Set(Array.isArray(list) ? list.filter((r): r is string => typeof r === "string") : []);
  } catch {
    return new Set();
  }
}

// Takes one session out and remembers its ref, so the next reading of the session files does not bring it back.
export async function forgetSession(ref: string): Promise<number> {
  const where = and(eq(embeddings.sourceKind, "session"), eq(embeddings.sourceRef, ref));
  const [{ n }] = await db.select({ n: dsql<number>`count(*)::int` }).from(embeddings).where(where);
  if (!n) return 0;
  await deleteSessionDocs([ref]);
  await setSetting(FORGOTTEN_SESSIONS, JSON.stringify([...(await forgottenSessions()).add(ref)]));
  return n;
}

export async function deleteChatDoc(ref: string, executor: Executor = db): Promise<void> {
  await executor.delete(embeddings)
    .where(and(eq(embeddings.sourceKind, "chat"), eq(embeddings.sourceRef, ref)));
}

// The chat changed project: its document goes with it. Nothing under the old name: it is there already.
export async function moveChatDoc(from: string, to: string, executor: Executor = db): Promise<void> {
  const old = and(eq(embeddings.sourceKind, "chat"), eq(embeddings.sourceRef, from));
  if (from === to || !(await executor.select({ id: embeddings.id }).from(embeddings).where(old).limit(1)).length) return;
  await deleteChatDoc(to, executor);
  await executor.update(embeddings).set({ sourceRef: to, projectId: refProjectId(to) }).where(old);
}

export async function insertNoteEmbedding(noteId: string, body: string, embedder: Embedder): Promise<boolean> {
  // The words at once: the vectors wait for the model, which the first start downloads.
  if (!(await putNoteParts(noteId, body))) return false;
  const parts = noteParts(body);
  const vecs = await embedder.embed(parts.map((c) => c.content));
  return putNoteParts(noteId, body, { vecs, model: embedder.model, dim: embedder.dim });
}

function noteParts(body: string) {
  // Redact before chunking so a PEM block is never split across chunks; the embedder only sees this.
  const safe = redactSecrets(body);
  const chunks = chunkMarkdown(safe);
  return chunks.length ? chunks : [{ index: 0, content: safe }];
}

// Without vectors the parts are found by their words only: dim 0, and the vector index leaves out a vector of zeros.
async function putNoteParts(noteId: string, body: string, done?: { vecs: number[][]; model: string; dim: number }): Promise<boolean> {
  const hash = fileHash(body);
  // All writers (save, update, sweep) route through here with a body they read
  // earlier. Verify it is STILL the note's body inside the write transaction —
  // otherwise a slow sweep clobbers a fresh re-embed with a stale snapshot.
  return db.transaction(async (tx) => {
    const [current] = await tx.select({
      title: notes.title, body: notes.body, kind: notes.kind, rationale: notes.rationale,
      status: notes.status, deletedAt: notes.deletedAt, scope: notes.scope, refId: notes.refId,
    }).from(notes).where(eq(notes.id, noteId)).limit(1);
    // Compare against noteIndexText's output (decisions embed body+rationale),
    // not the raw body column, so a stale writer is detected correctly.
    const currentIndexText = current ? noteIndexText(current) : undefined;
    if (!current || current.deletedAt || current.status === "proposed" || currentIndexText !== body) return false; // stale writer or proposal: no-op
    const mine = and(eq(embeddings.sourceKind, "note"), eq(embeddings.sourceRef, noteId));
    // Vectors of this same text stay until the new ones are there.
    if (!done && (await tx.select({ id: embeddings.id }).from(embeddings).where(and(mine, eq(embeddings.contentHash, hash))).limit(1)).length) return true;
    await tx.delete(embeddings).where(mine);
    let noteProjectId: string | null = null;
    if (current.scope === "project") noteProjectId = current.refId ?? null;
    else if (current.scope === "ticket" && current.refId) {
      const [tk] = await tx.select({ projectId: tickets.projectId })
        .from(tickets).where(eq(tickets.id, current.refId)).limit(1);
      noteProjectId = tk?.projectId ?? null;
    }
    await tx.insert(embeddings).values(noteParts(body).map((c, i) => ({
      sourceKind: "note" as const, sourceRef: noteId, chunkIndex: c.index, content: c.content,
      embedding: done?.vecs[i] ?? new Array<number>(1024).fill(0), model: done?.model ?? "none", dim: done?.dim ?? 0,
      contentHash: hash, projectId: noteProjectId,
    })));
    return true;
  });
}

// Characters of one part that are sent. The longest text that a model reads is far shorter.
const REPAIR_CHARS = 20_000;
const oldSpace = dsql`${embeddings.dim} <> 2048 and ${embeddings.dim} <> 0`;

export async function countOldRows(): Promise<number> {
  if (getEmbedder().dim !== VOYAGE_4.dim) return 0;
  const [{ n }] = await db.select({ n: dsql<number>`count(*)::int` }).from(embeddings).where(oldSpace);
  return n;
}

// Rows of another vector space (an older Voyage model, or the local model before December 2026) are found only by their exact
// words. They get new vectors here, notes and documents before sessions.
export async function convertOldRows(embedder: Embedder = getEmbedder()): Promise<number> {
  if (embedder.dim !== VOYAGE_4.dim) return 0;
  // 1,000 characters more than are sent: a secret is masked only when its end is there too.
  const content = dsql<string>`left(${embeddings.content}, ${REPAIR_CHARS + 1000}::int)`;
  let done = 0;
  try {
    for (const kind of ["note", "vault", "repo", "chat", "session"] as const) {
      let after = "00000000-0000-0000-0000-000000000000";
      for (;;) {
        const rows = await db.select({ id: embeddings.id, content, model: embeddings.model }).from(embeddings)
          .where(and(eq(embeddings.sourceKind, kind), oldSpace, gt(embeddings.id, after)))
          .orderBy(embeddings.id).limit(EMBED_BATCH);
        if (!rows.length) break;
        after = rows[rows.length - 1].id;
        // An earlier version saved vectors of the Voyage 4 API models with dim 1024: they need only the label.
        const stale = rows.filter((r) => !VOYAGE_MODELS.includes(r.model));
        const texts = stale.map((r) => {
          const safe = redactSecrets(r.content);
          // The end of a text that was cut can hold half a secret, and masking moves that end forward.
          return r.content.length > REPAIR_CHARS ? safe.slice(0, Math.min(REPAIR_CHARS, safe.length - 1000)) : safe;
        });
        const vecs = texts.length ? await embedder.embed(texts) : [];
        // One row per statement: each one writes to the vector index (see WRITE_BATCH).
        for (const r of rows) {
          const embedding = VOYAGE_MODELS.includes(r.model) ? undefined : vecs.shift()!;
          await db.update(embeddings).set({ model: embedder.model, dim: embedder.dim, embedding }).where(eq(embeddings.id, r.id));
          done++;
        }
      }
    }
  } finally {
    if (done) console.log(`knowledge: ${done} parts have vectors of the new model`);
  }
  return done;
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
  unlisted: string[] = [],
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
        walkRepoDocs(root, join(currentDir, name), depth + 1, files, ignore, unlisted);
      } else {
        if (/\.md$/i.test(name) || /^readme/i.test(name) || name === "CLAUDE.md" || name === "AGENTS.md") {
          files.push(join(currentDir, name));
        }
      }
    }
  } catch (e) {
    const why = (e as Error).message;
    if (depth === 0) throw new ConflictError(`repository folder cannot be read: ${why}`);
    console.warn(`repo index: ${why}`);
    unlisted.push(currentDir);
  }
  return files;
}

export async function indexRepoDocs(
  projectId: string,
  ctx?: JobCtx,
): Promise<{ indexed: number; skipped: number; removed: number; failed?: number; cancelled?: boolean }> {
  const [p] = await db.select().from(projects).where(eq(projects.id, projectId));
  if (!p) throw new NotFoundError(`project not found: ${projectId}`);
  if (!p.repoPath) throw new ConflictError("project has no repoPath set");
  const root = p.repoPath;
  const embedder = getEmbedder();
  const unlisted: string[] = [];
  const files = walkRepoDocs(root, root, 0, [], undefined, unlisted);
  const refOf = (path: string) => `${projectId}:${relative(root, path).split(sep).join("/")}`;
  ctx?.progress({ phase: "reading docs", done: 0, total: files.length });
  let skipped = 0;
  const items: { ref: string; text: string }[] = [];
  const results: { ref: string; ok: boolean; error?: string }[] = [];

  for (let i = 0; i < files.length; i++) {
    if (ctx?.cancelled) break;
    const file = files[i];
    const ref = refOf(file);
    try {
      const stat = statSync(file);
      if (stat.size > 200 * 1024) {
        skipped++;
        continue;
      }
      const text = decodeText(await readFile(file));
      // The walk takes readme.png for its name. A zero byte means that it is not text.
      if (text.includes("\0") && !/\.md$/i.test(file)) {
        skipped++;
        continue;
      }
      items.push({ ref, text });
    } catch (e) {
      // Deleted since the walk, or a link without a target. Without the repository folder nothing is known.
      if ((e as NodeJS.ErrnoException).code === "ENOENT" && existsSync(root)) continue;
      results.push({ ref, ok: false, error: errorReason(e) });
    } finally {
      ctx?.progress({ done: i + 1 });
    }
  }

  ctx?.progress({ phase: "embedding docs", done: 0, total: items.length });
  results.push(...await upsertSourceDocsBatched("repo", items, embedder, EMBED_BATCH, {
    onDoc: (n) => ctx?.progress({ done: n }),
    isCancelled: () => !!ctx?.cancelled,
  }));
  const indexed = results.filter((r) => r.ok).length;
  const failed = results.length - indexed + unlisted.length;
  // A document that could not be read or saved still exists: its rows are not stale.
  const kept = results.map((r) => r.ref);
  for (const r of results) if (!r.ok) console.warn(`doc ${r.ref} failed: ${r.error}`);

  if (ctx?.cancelled) {
    // A partial kept list would delete docs that were never processed.
    return { indexed, skipped, removed: 0, cancelled: true };
  }

  ctx?.progress({ phase: "removing stale docs" });
  const removedRows = await db.delete(embeddings)
    .where(and(
      eq(embeddings.sourceKind, "repo"),
      like(embeddings.sourceRef, `${projectId}:%`),
      kept.length ? notInArray(embeddings.sourceRef, kept) : undefined,
      // What is below a folder that could not be listed is not known, so its rows stay.
      ...unlisted.map((dir) => dsql`not starts_with(${embeddings.sourceRef}, ${`${refOf(dir)}/`}::text)`),
    ))
    .returning({ ref: embeddings.sourceRef });
  const removed = new Set(removedRows.map(r => r.ref)).size;
  // upsertSourceDoc diffs per chunk, so re-indexing only embeds changed/new chunks;
  // unchanged repo docs cost one content compare (no embeds). No per-file gate needed.
  return { indexed, skipped, removed, ...(failed && { failed }) };
}

export async function repoIndexed(projectId: string): Promise<boolean> {
  const [row] = await db.select({ id: embeddings.id }).from(embeddings)
    .where(and(eq(embeddings.sourceKind, "repo"), like(embeddings.sourceRef, `${projectId}:%`)))
    .limit(1);
  return !!row;
}

// Column-indexed scope (S5). project_id = P is project-only, so clearProjectKnowledge
// deletes exactly this project's rows.
export function projectScopeWhere(projectId: string) {
  return dsql`(project_id = ${projectId}::uuid)`;
}

// Global = curated shared knowledge visible in EVERY project: global-scope notes,
// rules and decisions, the legacy shared vault (no "<uuid>:" prefix).
// Unattributed SESSIONS (project_id NULL, source_kind 'session') are NOT global: they
// and project-less chats are NOT global: they appear only in the unscoped view.
function globalScopeWhere() {
  return dsql`(project_id IS NULL AND source_kind NOT IN ('session','chat'))`;
}

export type Provenance = "owner" | "agent" | "auto";

export const PROVENANCE_WEIGHT: Record<Provenance, number> = {
  owner: 1.2,
  agent: 1.0,
  auto: 0.8,
};

export const SESSION_WEIGHT = 0.7;

// Rows visible in project P.
export function projectVisibleWhere(projectId: string) {
  return dsql`(${projectScopeWhere(projectId)} OR ${globalScopeWhere()})`;
}

// Search only: the rows of the working copies of P's repository count too, but not their repository
// documents (each copy has its own version of the files). Every other view stays strict.
export function relativesVisibleWhere(projectId: string) {
  return dsql`(${projectScopeWhere(projectId)} OR (project_id IN ${relatives(projectId)} AND source_kind <> 'repo') OR ${globalScopeWhere()})`;
}

// Rows a reader sees: one project's view, or everything but the replay (benchmark) projects.
function readableWhere(projectId?: string) {
  return projectId ? projectVisibleWhere(projectId)
    : dsql`(project_id IS NULL OR project_id NOT IN (select id from projects where left(key, 7) = 'replay-'))`;
}

// Measured with voyage-4-nano on 577 questions: 99% of the right texts have more than 0.35, a wrong
// text in the first place about 0.55.
export const MIN_SCORE = 0.3;

export const STOP_WORDS = new Set(("a an and are as at be by can did do does for from has have how i if in into is it its of on or our " +
  "out so than that the their them then there this to was we what when where which while who why will with you your my me not no yes " +
  "e.g i.e etc vs").split(" "));
// An identifier (or the whole word list) with more matching chunks than this picks nothing out.
const TEXT_MATCH_CAP = 200;

function queryWords(query: string): string[] {
  return [...new Set(query.match(/[\p{L}\p{M}\p{N}_][\p{L}\p{M}\p{N}_./:-]*[\p{L}\p{M}\p{N}_]|[\p{L}\p{N}]+/gu) ?? [])]
    .filter((w) => /[\p{L}\p{N}]/u.test(w) && !STOP_WORDS.has(w.toLowerCase()));
}

function isIdentifier(w: string): boolean {
  return /[a-z0-9][A-Z]/.test(w)
    || (/\p{L}/u.test(w) && (/[^._/]{2}[._/][^._/]{2}/.test(w) || (w.length >= 6 && /\d/.test(w))));
}

export function identifiers(query: string): string[] {
  return queryWords(query).filter(isIdentifier);
}

// tsquery text for exact-word search: identifiers (joined with |) if the query has any, else all its words.
export function termQuery(query: string): string | null {
  const words = queryWords(query);
  const ids = words.filter(isIdentifier);
  // Two spellings of one name are one term; twice, it would reach the cap at half the matches.
  const terms = [...new Set((ids.length ? ids : words).map((w) => {
    // Only ASCII is lowercased here; to_tsquery folds the rest the same way the index does.
    const parts = w.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim()
      .replace(/[A-Z]+/g, (s) => s.toLowerCase()).split(" ");
    return `(${parts.join(" <-> ")})`;
  }))].slice(0, ids.length ? 8 : 16);
  return terms.length ? terms.join(ids.length ? " | " : " & ") : null;
}

// A hit as one text: its title first. A note's first part begins with the title already.
export function titled({ title, content }: { title?: string; content: string }): string {
  if (!title) return content;
  if (content.startsWith(`${title}\n`)) return `${title}: ${content.slice(title.length + 1)}`;
  return content.startsWith(title) ? content : `${title}: ${content}`;
}

// For an agent: an empty answer proves nothing when the question got no vector.
export function searchCaveat(hits: { wordsOnly?: true }): string | undefined {
  if (!hits.wordsOnly) return;
  return "The question got no vector (the search model is loading or the computer is busy): only exact words were compared, a missing hit does not mean that nothing is stored";
}

export async function searchKnowledge(
  query: string,
  opts: { limit?: number; projectId?: string; caller?: string; minScore?: number; runId?: string; waitMs?: number } = {},
  embedder: Embedder = getEmbedder(),
): Promise<{ content: string; title?: string; sourceKind: string; sourceRef: string; score: number; citation: string; createdAt: string; exact?: true; part?: string }[] & { wordsOnly?: true }> {
  let qv: number[] | undefined;
  try {
    [qv] = await embedder.embed([query], "query", opts.waitMs ?? 10_000);
  } catch (e) {
    console.warn(`knowledge: the question has no vector: ${errorReason(e)}`);
  }
  const { dim } = embedder;
  const limit = opts.limit ?? 5;
  const minScore = opts.minScore ?? MIN_SCORE;
  const lit = qv ? vecLiteral(qv) : null;
  // A distance to a row of another space means nothing: score 0.
  const distance = lit ? dsql`case when dim = ${dim} then embedding <=> ${lit}::vector else 1::float8 end` : dsql`1::float8`;
  const view = opts.projectId ? relativesVisibleWhere(opts.projectId) : readableWhere();
  const scope = dsql`AND ${view}`;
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
  const titleJoins = dsql`left join notes n on c.source_kind = 'note' and n.id::text = c.source_ref
    left join chat_sessions s on c.source_kind = 'chat' and s.id::text = right(c.source_ref, 36)
    left join session_names sn on c.source_kind = 'session' and sn.source_ref = c.source_ref`;
  const hitTitle = dsql`coalesce(nullif(n.title, ''), nullif(s.title, ''), nullif(sn.title, ''))`;
  // Cosine distance; filter to active dim so mixed-dim rows never compare.
  // SET LOCAL needs the same connection as the query, hence the transaction.
  // ef_search 200 (default 40): the dim and scope filters run AFTER the ANN scan, so
  // mixed-dim/mixed-source indexes need a wider candidate pool or exact
  // matches fall out of the top-k as the table grows. The iterative scan goes on when
  // the filters leave too few rows, as in a small project beside a large one.
  // Inner query does the ANN scan (cheap, index-assisted) over a wider
  // candidate pool; outer query re-ranks that pool by score, applying the
  // recency decay to session chunks only (repo/vault/note keep their rank),
  // so the HNSW index is never asked to order by anything but distance.
  const res: unknown = !lit ? [] : await db.transaction(async (tx) => {
    await tx.execute(dsql`set local hnsw.ef_search = 200`);
    await tx.execute(dsql`set local hnsw.iterative_scan = 'relaxed_order'`);
    return tx.execute(dsql`
    select c.source_kind, c.source_ref, c.chunk_index, c.content, c.created_at,
           ${hitTitle} as title, ${score} as score
    from (
      select source_kind, source_ref, chunk_index, content, created_at,
             embedding <=> ${lit}::vector as cosine_distance
      from embeddings
      where dim = ${dim}
      ${scope}
      order by embedding <=> ${lit}::vector
      limit ${limit * 4}
    ) c
    ${titleJoins}
    where 1 - c.cosine_distance >= ${minScore}
    order by score desc
    limit ${limit * 2}`);
  });
  // Exact words, which vector search misses for identifiers. No minScore: a row that has them is relevant.
  // Words do not depend on the model, so rows of every dim count: a row the vector part skips is still found.
  let textRes: unknown = [];
  // ponytail: a phrase whose parts are common but rarely adjacent is rechecked row by row (about 0.35 ms each);
  // a stored tsvector would remove that, at the price of a table rewrite.
  const terms = termQuery(query);
  if (terms) {
    // Each identifier is counted on its own, so a common one does not switch off a rare one.
    const each = dsql.join(terms.split(" | ").map((t) => dsql`(${t}::text)`), dsql`, `);
    try {
      textRes = await db.transaction(async (tx) => {
        // No statistics in the embedded database: a sequential scan would compute the words of every row.
        await tx.execute(dsql`set local enable_seqscan = off`);
        return tx.execute(dsql`
        with hit as materialized (
          select t.q, e.id
          from (values ${each}) t(q)
          cross join lateral (
            -- offset 0 keeps the scope out of the scan: without statistics the planner takes the project index
            -- and computes the words of every row of the project.
            select id from (
              select id, project_id, source_kind from embeddings
              where ${embeddingTerms} @@ to_tsquery('simple', t.q) and is_document_kind(source_kind)
              offset 0
            ) w
            where ${view}
            limit ${TEXT_MATCH_CAP + 1}
          ) e
        ), rare as (
          select q, id from hit where q in (select q from hit group by q having count(*) <= ${TEXT_MATCH_CAP})
        )
        select c.source_kind, c.source_ref, c.chunk_index, c.content, c.created_at, ${hitTitle} as title, ${score} as score
        from (
          select source_kind, source_ref, chunk_index, content, created_at,
                 ${distance} as cosine_distance
          from embeddings
          where id in (select id from rare)
        ) c
        ${titleJoins}
        order by ts_rank_cd(${embeddingTerms}, to_tsquery('simple', (select string_agg(distinct q, ' | ') from rare)), 1) * ${weight} desc
        limit ${limit * 2}`);
      });
    } catch (e) {
      console.warn(`knowledge: text search failed: ${errorReason(e)}`);
    }
  }
  // Merge both lists by reciprocal rank; a chunk found by both rises.
  const merged = new Map<string, { row: any; points: number; exact?: true }>();
  for (const list of [res, textRes]) {
    const seen = new Set<string>();
    for (const row of (Array.isArray(list) ? list : (list as { rows: unknown[] }).rows) as any[]) {
      const h = fileHash(row.content);
      if (seen.has(h)) continue;
      seen.add(h);
      const m = merged.get(h) ?? { row, points: 0 };
      m.points += 1 / (60 + seen.size);
      if (list === textRes) m.exact = true;
      merged.set(h, m);
    }
  }
  const best = [...merged.values()]
    .sort((a, b) => b.points - a.points || Number(!!b.exact) - Number(!!a.exact))
    .slice(0, limit);
  // How many parts the documents of the hits have: a hit can be one of many.
  const counts = best.length ? await db.select({ kind: embeddings.sourceKind, ref: embeddings.sourceRef, n: dsql<number>`count(*)::int` })
    .from(embeddings)
    .where(or(...best.map(({ row }) => and(eq(embeddings.sourceKind, row.source_kind), eq(embeddings.sourceRef, row.source_ref)))))
    .groupBy(embeddings.sourceKind, embeddings.sourceRef) : [];
  const parts = new Map(counts.map((c) => [`${c.kind} ${c.ref}`, c.n]));
  const partOf = (r: any) => {
    const n = parts.get(`${r.source_kind} ${r.source_ref}`) ?? 1;
    return n > 1 ? { part: `${Number(r.chunk_index) + 1} of ${n}` } : {};
  };
  const out = best.map(({ row: r, exact }) => ({
      content: r.content, ...(r.title && { title: redactSecrets(r.title) }), sourceKind: r.source_kind, sourceRef: r.source_ref,
      score: Number(r.score) || 0, citation: r.source_ref, // NaN when a stored vector is all zeros
      createdAt: new Date(r.created_at).toISOString(),
      ...(exact && { exact }),
      ...partOf(r),
    }));
  // Nothing found without a vector is no proof of a gap in what is stored.
  if (qv || out.length) await logKnowledgeQuery({
    caller: opts.caller ?? "unknown",
    projectId: opts.projectId,
    hitKinds: out.map((h) => h.sourceKind),
    topScore: out.length ? Math.max(...out.map((h) => h.score)) : undefined,
    queryText: query,
    hits: out.map((h) => ({ kind: h.sourceKind, ref: h.sourceRef, score: h.score, exact: h.exact })),
    runId: opts.runId,
  });
  return qv ? out : Object.assign(out, { wordsOnly: true as const });
}

// Removes exactly the project's indexed chunks — repo docs, project-vault files,
// project-mapped sessions, and project/ticket note chunks — as defined by the shared
// scoping predicate. Leaves global sources (legacy shared vault, unmatched sessions)
// and every notes row itself. Takes an executor so deleteProject can call it inside its transaction.
export async function clearProjectKnowledge(projectId: string, executor: Executor = db): Promise<number> {
  const rows = await executor.delete(embeddings)
    .where(projectScopeWhere(projectId))
    .returning({ id: embeddings.id });
  await executor.execute(dsql`delete from session_names sn where not exists
    (select 1 from embeddings e where e.source_kind = 'session' and e.source_ref = sn.source_ref)`);
  return rows.length;
}

export async function listSessionDocs(limit = 50, projectId?: string): Promise<{ ref: string; title: string | null; chunkCount: number; created_at: string; excerpt: string }[]> {
  const rows: unknown = await db.execute(dsql`
    SELECT source_ref, count(id) as chunk_count, max(created_at) as created_at
    FROM embeddings
    WHERE source_kind = 'session' AND ${readableWhere(projectId)}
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
  const titles = new Map((await db.select({ ref: sessionNames.sourceRef, title: sessionNames.title })
    .from(sessionNames).where(inArray(sessionNames.sourceRef, refs))).map((t) => [t.ref, t.title]));

  return aggRows.map(r => ({
    ref: r.source_ref,
    title: titles.get(r.source_ref) ?? null,
    chunkCount: Number(r.chunk_count),
    created_at: new Date(r.created_at).toISOString(),
    excerpt: (chunkMap.get(r.source_ref) || "").replace(IMAGE_NOTE, "").trim().slice(0, 200)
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
      return decodeText(await readFile(await resolveVaultRefPath(ref)));
    } catch (e) {
      return `Error: Could not read vault file ${ref}.`;
    }
  } else if (kind === "note") {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(ref)) return `Error: Note ${ref} not found.`;
    const [noteRow] = await db.select({ body: notes.body }).from(notes).where(and(eq(notes.id, ref), isNull(notes.deletedAt), ne(notes.status, "proposed"))).limit(1);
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
      return decodeText(await readFile(realFile));
    } catch {
      return chunks;
    }
  }
  return `Error: Unknown source kind ${kind}`;
}

// Joined after the caller has grouped, so grouping and ordering stay on embeddings alone.
function withTitles(sources: ReturnType<typeof dsql>, order: ReturnType<typeof dsql>) {
  return dsql`
    select s.*, coalesce(nullif(n.title, ''), left(n.body, 200), c.title, nullif(sn.title, '')) as title
    from (${sources}) s
    left join notes n on s.source_kind = 'note' and n.id::text = s.source_ref
    left join session_names sn on s.source_kind = 'session' and sn.source_ref = s.source_ref
    left join chat_sessions c on s.source_kind = 'chat' and c.id::text = right(s.source_ref, 36)
    order by ${order}`;
}

export const rowsOf = (r: unknown) => (Array.isArray(r) ? r : (r as { rows: unknown[] }).rows) as any[];

// ponytail: the page filters and pages this list in the browser, so only the newest 5000 sources are
// reachable there. Past that, filter and page on the server.
export const SOURCE_LIST_MAX = 5000;

export async function listSources(projectId?: string): Promise<{ kind: string; ref: string; title: string | null; chunks: number; indexedAt: string }[]> {
  const res = await db.execute(withTitles(dsql`
    select source_kind, source_ref, count(*) as chunks, max(created_at) as indexed_at
    from embeddings where ${readableWhere(projectId)}
    group by source_kind, source_ref
    order by indexed_at desc
    limit ${SOURCE_LIST_MAX}`, dsql`s.indexed_at desc`));
  return rowsOf(res).map((r) => ({
    kind: r.source_kind, ref: r.source_ref, title: r.title,
    chunks: Number(r.chunks), indexedAt: new Date(r.indexed_at).toISOString(),
  }));
}

export async function similarSources(kind: string, ref: string, projectId?: string): Promise<{ kind: string; ref: string; title: string | null; score: number; indexedAt: string }[]> {
  const known = embeddings.sourceKind.enumValues.find((k) => k === kind);
  if (!known) return [];
  const [own] = await db.select({ embedding: embeddings.embedding, dim: embeddings.dim }).from(embeddings)
    .where(and(eq(embeddings.sourceKind, known), eq(embeddings.sourceRef, ref), eq(embeddings.chunkIndex, 0)))
    .limit(1);
  if (!own?.dim) return [];
  const lit = vecLiteral(own.embedding);
  const res = await db.transaction(async (tx) => {
    await tx.execute(dsql`set local hnsw.ef_search = 200`);
    await tx.execute(dsql`set local hnsw.iterative_scan = 'relaxed_order'`);
    return tx.execute(withTitles(dsql`
      select source_kind, source_ref, max(1 - distance) as score, max(created_at) as indexed_at
      from (
        select source_kind, source_ref, created_at, embedding <=> ${lit}::vector as distance
        from embeddings
        where dim = ${own.dim} and not (source_kind = ${known} and source_ref = ${ref}) and ${readableWhere(projectId)}
        order by embedding <=> ${lit}::vector
        limit 200
      ) c
      group by source_kind, source_ref
      having max(1 - distance) >= 0.45
      order by score desc
      limit 5`, dsql`s.score desc`));
  });
  return rowsOf(res).map((r) => ({ kind: r.source_kind, ref: r.source_ref, title: r.title, score: Number(r.score), indexedAt: new Date(r.indexed_at).toISOString() }));
}

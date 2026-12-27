import { and, cosineDistance, desc, eq, gte, inArray, isNull, lt, ne, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { notes, events, tickets, projects, embeddings, actors, type Note } from "../db/schema.js";
import { ConflictError, ForbiddenError, NotFoundError, StaleVersionError, ValidationError } from "./errors.js";
import { insertNoteEmbedding, type Provenance } from "./knowledge.js";
import { getEmbedder, type Embedder } from "../knowledge/embedder.js";
export { noteIndexText } from "./note-index-text.js";
import { noteIndexText } from "./note-index-text.js";

export const NOTE_KINDS = ["note", "decision", "rule", "handoff"] as const;
export const NOTE_STATUSES = ["active", "superseded", "rejected", "proposed"] as const;
export type NoteKind = (typeof NOTE_KINDS)[number];
export type NoteSource = "manual" | "auto";
export type NoteStatus = (typeof NOTE_STATUSES)[number];
// Bounded so a page of notes stays far below PGlite's 16 MiB result ceiling:
// a few multi-MB bodies made every GET /notes fault the embedded database.
export const NOTE_BODY_MAX = 64_000;
export const NOTE_TITLE_MAX = 500;

type Executor = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];

function assertNoteSize(body: unknown, title: unknown): void {
  if (typeof body === "string" && body.length > NOTE_BODY_MAX) throw new ValidationError(`body exceeds ${NOTE_BODY_MAX} characters`);
  if (typeof title === "string" && title.length > NOTE_TITLE_MAX) throw new ValidationError(`title exceeds ${NOTE_TITLE_MAX} characters`);
}

const RULE_CONTENT_FIELDS = ["title", "body", "domain", "rationale", "scope", "refId"] as const;

export function isHumanAdmin(actor: { kind?: string | null; role?: string | null } | undefined): boolean {
  return actor?.kind === "human" && actor?.role === "admin";
}

// An owner-written note may be changed by its author or an admin; other members save a new note instead.
async function assertMayChange(tx: Executor, actorId: string, note: Note): Promise<void> {
  if (note.provenance !== "owner" || note.actorId === actorId) return;
  const [actor] = await tx.select({ role: actors.role }).from(actors).where(eq(actors.id, actorId)).limit(1);
  if (actor?.role !== "admin") throw new ForbiddenError("only the owner can change this note; save a new note instead");
}

export async function saveNote(
  actorId: string,
  input: {
    body: string; scope: "global" | "project" | "ticket"; refId?: string; title?: string;
    kind?: NoteKind; domain?: string; rationale?: string; source?: NoteSource;
    status?: NoteStatus; confidence?: number; provenance?: Provenance; supersedesId?: string;
  },
  embedder: Embedder = getEmbedder(),
): Promise<Note> {
  assertNoteSize(input.body, input.title);
  if (input.scope !== "global") {
    if (!input.refId) throw new ValidationError(`refId required for scope ${input.scope}`);
    const tbl = input.scope === "project" ? projects : tickets;
    const [row] = await db.select({ id: tbl.id }).from(tbl).where(eq(tbl.id, input.refId)).limit(1);
    if (!row) throw new NotFoundError(`${input.scope} ${input.refId}`);
  }

  const provenance = input.provenance
    ?? (input.source === "auto" ? "auto"
      : ((await db.select({ kind: actors.kind }).from(actors).where(eq(actors.id, actorId)).limit(1))[0]?.kind === "human" ? "owner" : "agent"));

  const note = await db.transaction(async (tx) => {
    if (input.supersedesId) {
      const [old] = await tx.select().from(notes).where(and(eq(notes.id, input.supersedesId), isNull(notes.deletedAt))).limit(1);
      if (old) {
        await assertMayChange(tx, actorId, old);
        await tx.update(notes)
          .set({ status: "superseded", version: old.version + 1 })
          .where(and(eq(notes.id, old.id), eq(notes.version, old.version)));
        await tx.insert(events).values({ actorId, noteId: old.id, action: "note.superseded" });
      }
    }
    const [n] = await tx.insert(notes).values({
      actorId, body: input.body, scope: input.scope, refId: input.refId, title: input.title, indexed: false,
      kind: input.kind ?? "note",
      domain: input.domain ? input.domain.trim().toLowerCase() : null,
      rationale: input.rationale ?? null,
      source: input.source ?? "manual",
      status: input.status ?? "active",
      confidence: input.confidence ?? (input.source === "auto" ? 0.5 : 1.0),
      provenance,
    }).returning();
    await tx.insert(events).values({ actorId, noteId: n.id, action: "note.saved" });
    return n;
  });

  if (note.status === "proposed") return note;

  return indexSoon(note, embedder);
}

// A person or an agent waits for the saved note. While the model is downloaded or busy, the note is returned after this
// time and the indexing goes on.
const INDEX_WAIT_MS = 1_000;

function soon(note: Note, index: () => Promise<Note>): Promise<Note> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(note), INDEX_WAIT_MS);
    void index()
      .catch(() => note) // truth kept; sweep will re-index
      .then((n) => { clearTimeout(timer); resolve(n); });
  });
}

function indexSoon(note: Note, embedder: Embedder): Promise<Note> {
  return soon(note, async () => {
    if (!await insertNoteEmbedding(note.id, noteIndexText(note), embedder)) {
      return note; // embedding skipped (stale/deleted); sweep will retry
    }
    const [indexed] = await db.update(notes).set({ indexed: true })
      .where(and(eq(notes.id, note.id), isNull(notes.deletedAt)))
      .returning();
    if (!indexed) {
      // Deleted during the embed window — our chunks are stale, remove them.
      await db.delete(embeddings)
        .where(and(eq(embeddings.sourceKind, "note"), eq(embeddings.sourceRef, note.id)));
      return note;
    }
    return indexed;
  });
}

// 0.70 with voyage-code-3; 0.62 gives the same number of similar pairs with
// voyage-4 vectors (measured on 998 notes).
const SIMILAR_DECISION_MIN = 0.62;

// Active decisions with the same scope and refId that are close to this one. Compares the stored vectors,
// so it costs no embedding call and other kinds of documents cannot take the places.
export async function similarActiveDecisions(note: Note, limit = 3): Promise<{ id: string; text: string; date: Date }[]> {
  const [own] = await db.select({ vector: embeddings.embedding, model: embeddings.model, dim: embeddings.dim }).from(embeddings)
    .where(and(eq(embeddings.sourceKind, "note"), eq(embeddings.sourceRef, note.id))).orderBy(embeddings.chunkIndex).limit(1);
  if (!own?.dim) return [];
  const similarity = sql<number>`1 - min(${cosineDistance(embeddings.embedding, own.vector)})`;
  return db.select({ id: notes.id, text: sql<string>`left(${notes.body}, 200)`, date: notes.createdAt }).from(notes)
    .innerJoin(embeddings, and(eq(embeddings.sourceKind, "note"), eq(embeddings.sourceRef, sql`${notes.id}::text`), eq(embeddings.model, own.model)))
    .where(and(
      ne(notes.id, note.id), eq(notes.kind, "decision"), eq(notes.status, "active"), isNull(notes.deletedAt),
      eq(notes.scope, note.scope), note.refId ? eq(notes.refId, note.refId) : isNull(notes.refId),
    ))
    .groupBy(notes.id).having(gte(similarity, SIMILAR_DECISION_MIN)).orderBy(desc(similarity)).limit(limit);
}

export async function sweepUnindexedNotes(embedder: Embedder = getEmbedder()): Promise<number> {
  // The ids first: the bodies of many notes in one result pass embedded PGlite's ~16 MiB limit.
  const pending = await db.select({ id: notes.id }).from(notes).where(and(eq(notes.indexed, false), ne(notes.status, "proposed"), isNull(notes.deletedAt)));
  let done = 0;
  for (const { id } of pending) {
    try {
      const [n] = await db.select().from(notes).where(eq(notes.id, id));
      // Flip only when the embedding actually wrote — a stale-body no-op must
      // leave indexed=false so a later sweep retries with fresh data.
      if (await insertNoteEmbedding(n.id, noteIndexText(n), embedder)) {
        await db.update(notes).set({ indexed: true }).where(eq(notes.id, n.id));
        done++;
      }
    } catch { /* leave for next sweep */ }
  }
  return done;
}

export async function updateNote(
  actorId: string,
  id: string,
  expectedVersion: number,
  patch: { title?: string; body?: string; kind?: NoteKind; domain?: string | null; rationale?: string; status?: NoteStatus },
  embedder: Embedder = getEmbedder(),
): Promise<Note> {
  assertNoteSize(patch.body, patch.title);
  if (patch.kind !== undefined && !NOTE_KINDS.includes(patch.kind)) {
    throw new Error(`invalid note kind: ${patch.kind}; must be one of ${NOTE_KINDS.join(", ")}`);
  }

  const note = await db.transaction(async (tx) => {
    const [current] = await tx.select().from(notes).where(eq(notes.id, id)).limit(1);
    if (!current || current.deletedAt) throw new NotFoundError(`note ${id}`);
    await assertMayChange(tx, actorId, current);
    if (current.version !== expectedVersion) throw new StaleVersionError(expectedVersion, current.version);

    const ALLOWED = ["title", "body", "kind", "domain", "rationale", "status", "confidence"] as const;
    const clean: Record<string, unknown> = Object.fromEntries(
      Object.entries(patch).filter(([k, v]) => (ALLOWED as readonly string[]).includes(k) && v !== undefined),
    );
    // Same normalisation as saveNote: trimmed/lowercased, null clears it.
    if ("domain" in clean) clean.domain = clean.domain ? String(clean.domain).trim().toLowerCase() : null;
    if (Object.keys(clean).length === 0) return current;
    const changes: Record<string, { from: unknown; to: unknown }> = {};
    for (const [k, v] of Object.entries(clean)) {
      if ((current as Record<string, unknown>)[k] !== v) changes[k] = { from: (current as Record<string, unknown>)[k], to: v };
    }

    const [actor] = await tx.select({ kind: actors.kind, role: actors.role }).from(actors).where(eq(actors.id, actorId)).limit(1);
    const finalKind = (clean.kind ?? current.kind) as NoteKind;
    const contentChanged = RULE_CONTENT_FIELDS.some((k) => k in changes);
    const activating = changes.status?.to === "active";
    const becomingRule = current.kind !== "rule" && finalKind === "rule";
    const needsProposal = !isHumanAdmin(actor) && finalKind === "rule" && (contentChanged || activating || becomingRule);

    if (needsProposal && current.kind === "rule" && current.status === "active" && !becomingRule && !(changes.status && changes.status.to !== "active")) {
      const body = typeof clean.body === "string" ? clean.body : current.body;
      assertNoteSize(body, (clean.title as string | undefined) ?? current.title);
      const [proposal] = await tx.insert(notes).values({
        actorId,
        title: (clean.title as string | undefined) ?? current.title,
        body,
        scope: current.scope,
        refId: current.refId,
        kind: "rule",
        domain: "domain" in clean ? (clean.domain as string | null) : current.domain,
        rationale: (clean.rationale as string | undefined) ?? current.rationale,
        source: current.source,
        status: "proposed",
        confidence: current.confidence,
        provenance: "agent",
        indexed: false,
      }).returning();
      await tx.insert(events).values({ actorId, noteId: proposal.id, action: "note.saved", changes: { replaces: { from: null, to: current.id } } });
      return proposal;
    }

    if (needsProposal) {
      clean.status = "proposed";
      clean.provenance = "agent";
      for (const k of ["status", "provenance"] as const) {
        if ((current as Record<string, unknown>)[k] !== clean[k]) {
          changes[k] = { from: (current as Record<string, unknown>)[k], to: clean[k] };
        }
      }
    }

    const [updated] = await tx.update(notes)
      .set({ ...clean, version: current.version + 1, indexed: false })
      .where(and(eq(notes.id, id), eq(notes.version, expectedVersion)))
      .returning();
    if (!updated) throw new StaleVersionError(expectedVersion, current.version);
    await tx.insert(events).values({ actorId, noteId: id, action: "note.updated", changes });
    if (updated.status === "proposed") {
      await tx.delete(embeddings).where(and(eq(embeddings.sourceKind, "note"), eq(embeddings.sourceRef, id)));
    }
    return updated;
  });

  if (note.version === expectedVersion || note.status === "proposed") return note; // no-op patch or proposal: nothing to re-embed

  return indexSoon(note, embedder);
}

export async function deleteNote(actorId: string, id: string, expectedVersion: number): Promise<void> {
  await db.transaction(async (tx) => {
    const [current] = await tx.select().from(notes).where(eq(notes.id, id)).limit(1);
    if (!current || current.deletedAt) throw new NotFoundError(`note ${id}`);
    await assertMayChange(tx, actorId, current);
    if (current.version !== expectedVersion) throw new StaleVersionError(expectedVersion, current.version);
    const [updated] = await tx.update(notes)
      .set({ deletedAt: new Date(), version: current.version + 1 })
      .where(and(eq(notes.id, id), eq(notes.version, expectedVersion)))
      .returning();
    if (!updated) throw new StaleVersionError(expectedVersion, current.version);
    await tx.insert(events).values({ actorId, noteId: id, action: "note.deleted" });
    // Deleted docs must leave the index (same transaction: no window where search serves a deleted note).
    await tx.delete(embeddings).where(and(eq(embeddings.sourceKind, "note"), eq(embeddings.sourceRef, id)));
  });
}

// The active rule that a proposal takes the place of. The link stands in the event the server wrote, never in text an agent can change.
export async function rulesReplacedBy(ids: string[], executor: Pick<typeof db, "select"> = db): Promise<Map<string, { id: string; body: string }>> {
  if (!ids.length) return new Map();
  const old = sql<string>`${events.changes} #>> '{replaces,to}'`;
  const rows = await executor.select({ proposal: events.noteId, id: notes.id, body: notes.body }).from(events)
    .innerJoin(notes, sql`${notes.id}::text = ${old}`)
    .where(and(inArray(events.noteId, ids), eq(events.action, "note.saved"), eq(notes.kind, "rule"), eq(notes.status, "active"), isNull(notes.deletedAt)));
  return new Map(rows.map((r) => [r.proposal!, { id: r.id, body: r.body }]));
}

export async function acceptNote(
  actorId: string,
  id: string,
  expectedVersion: number,
  embedder: Embedder = getEmbedder(),
): Promise<Note> {
  const note = await db.transaction(async (tx) => {
    const [actor] = await tx.select({ kind: actors.kind, role: actors.role }).from(actors).where(eq(actors.id, actorId)).limit(1);
    if (!isHumanAdmin(actor)) throw new ForbiddenError("only the owner can accept a rule");
    const [current] = await tx.select().from(notes).where(eq(notes.id, id)).limit(1);
    if (!current || current.deletedAt) throw new NotFoundError(`note ${id}`);
    if (current.kind !== "rule" || current.status !== "proposed") throw new ConflictError("only a proposed rule can be accepted");
    if (current.version !== expectedVersion) throw new StaleVersionError(expectedVersion, current.version);
    const [updated] = await tx.update(notes)
      .set({ actorId, status: "active", provenance: "owner", version: current.version + 1, indexed: false })
      .where(and(eq(notes.id, id), eq(notes.version, expectedVersion)))
      .returning();
    if (!updated) throw new StaleVersionError(expectedVersion, current.version);
    await tx.insert(events).values({
      actorId,
      noteId: id,
      action: "note.accepted",
      changes: {
        actorId: { from: current.actorId, to: actorId },
        status: { from: current.status, to: "active" },
        provenance: { from: current.provenance, to: "owner" },
      },
    });
    const old = (await rulesReplacedBy([id], tx)).get(id);
    if (old) {
      await tx.update(notes).set({ status: "superseded", version: sql`${notes.version} + 1` }).where(eq(notes.id, old.id));
      await tx.insert(events).values({ actorId, noteId: old.id, action: "note.superseded" });
    }
    return updated;
  });

  return indexSoon(note, embedder);
}

export async function listNotes(
  filter: { scope?: "global" | "project" | "ticket"; refId?: string; title?: string; actorIds?: string[]; kind?: NoteKind; status?: NoteStatus; source?: NoteSource; limit?: number; before?: Date } = {},
): Promise<Note[]> {
  if (filter.actorIds && !filter.actorIds.length) return [];
  const conds = [isNull(notes.deletedAt)];
  if (filter.scope) conds.push(eq(notes.scope, filter.scope));
  if (filter.refId) conds.push(eq(notes.refId, filter.refId));
  if (filter.title) conds.push(eq(notes.title, filter.title));
  if (filter.actorIds) conds.push(inArray(notes.actorId, filter.actorIds));
  if (filter.kind) conds.push(eq(notes.kind, filter.kind));
  if (filter.status) conds.push(eq(notes.status, filter.status));
  if (filter.source) conds.push(eq(notes.source, filter.source));
  if (filter.before) conds.push(lt(notes.createdAt, filter.before));
  return db.select().from(notes).where(and(...conds))
    .orderBy(desc(notes.createdAt)).limit(filter.limit ?? 50);
}

export async function getNote(id: string): Promise<Note> {
  const [row] = await db.select().from(notes).where(and(eq(notes.id, id), isNull(notes.deletedAt))).limit(1);
  if (!row) throw new NotFoundError(`note ${id}`);
  return row;
}

import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, statSync, writeFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { gunzipSync, gzip } from "node:zlib";
import { gt, inArray, sql } from "drizzle-orm";
import type { PgDatabase } from "drizzle-orm/pg-core";
import { db } from "../db/client.js";
import { PAGE, pageAll, rowsPerPage } from "../db/page-all.js";
import { vibeopsHome } from "../runtime/home.js";
import * as schema from "../db/schema.js";
import { isSecretSetting } from "./settings.js";
import { projects, actors, tickets, notes, comments, events, settings, chatSessions, chatMessages, chatSchedules, syncLinks, syncCommentLinks, projectSettings, ticketBlockers } from "../db/schema.js";

// Cross-driver handle: app db is PostgresJs, embedded/tests are PGlite; both
// extend PgDatabase. Any-typed so either assigns without `as never` at callsites.
export type Db = PgDatabase<any, typeof schema, any>;

// Durable tables only. Embeddings are EXCLUDED on purpose: derived, rebuildable
// by re-indexing, and ~99% of the bytes. The other non-listed tables (forge_runs,
// ai_usage_logs, agent_sessions) are out of scope for this backup by ticket definition.
const MCP_SERVERS = "chat.mcp_servers"; // its connections can carry tokens

export const DURABLE = ["projects", "actors", "tickets", "notes", "comments", "events", "settings", "chatSessions", "chatMessages", "chatSchedules", "syncLinks", "syncCommentLinks", "projectSettings", "ticketBlockers"] as const;
export type Counts = Record<(typeof DURABLE)[number], number>;

export type Dump = {
  projects: (typeof projects.$inferSelect)[];
  actors: (typeof actors.$inferSelect)[];
  tickets: (typeof tickets.$inferSelect)[];
  notes: (typeof notes.$inferSelect)[];
  comments: (typeof comments.$inferSelect)[];
  events: (typeof events.$inferSelect)[];
  settings: (typeof settings.$inferSelect)[];
  // absent in exports written before chats were included
  chatSessions?: (typeof chatSessions.$inferSelect)[];
  chatMessages?: (typeof chatMessages.$inferSelect)[];
  chatSchedules?: (typeof chatSchedules.$inferSelect)[];
  // absent in exports written before the links to GitHub were included
  syncLinks?: (typeof syncLinks.$inferSelect)[];
  syncCommentLinks?: (typeof syncCommentLinks.$inferSelect)[];
  projectSettings?: (typeof projectSettings.$inferSelect)[];
  // absent in exports written before ticket blockers were included
  ticketBlockers?: (typeof ticketBlockers.$inferSelect)[];
};

// Whole tables outgrow one PGlite result (see page-all.ts). Keyset pages on the
// primary key never read a row twice and hold no lock between pages, so the
// periodic export does not stall API requests the way one long snapshot would.
async function readAll<T>(source: Db, table: any, field: string, size = PAGE): Promise<T[]> {
  const rows: T[] = [];
  for (;;) {
    const last = rows.at(-1) as Record<string, unknown> | undefined;
    const page = await source.select().from(table)
      .where(last ? gt(table[field], last[field]) : undefined)
      .orderBy(table[field]).limit(size) as T[];
    rows.push(...page);
    if (page.length < size) return rows;
  }
}

export async function dumpDurable(source: Db = db): Promise<Dump> {
  return {
    projects: await readAll(source, projects, "id"),
    actors: await readAll(source, actors, "id"),
    tickets: await readAll(source, tickets, "id", await rowsPerPage(source, tickets, tickets.body)),
    notes: await readAll(source, notes, "id", await rowsPerPage(source, notes, notes.body)),
    comments: await readAll(source, comments, "id", await rowsPerPage(source, comments, comments.body)),
    events: await readAll(source, events, "id", await rowsPerPage(source, events, events.changes)),
    // A copy of an export may lie on another drive or in a cloud folder: no key goes along.
    settings: (await readAll<typeof settings.$inferSelect>(source, settings, "key")).filter((s) => !isSecretSetting(s.key) && s.key !== MCP_SERVERS),
    chatSessions: await readAll(source, chatSessions, "id"),
    // one reply can be 300,000 characters: see page-all.ts
    // tool results would let the file grow until no export can be written at all
    chatMessages: (await readAll<typeof chatMessages.$inferSelect>(source, chatMessages, "id", 10)).map((m) => ({
      ...m,
      toolCalls: null,
      meta: m.meta?.steps ? { ...m.meta, steps: m.meta.steps.map(({ result: _result, ...step }) => step) } : m.meta,
    })),
    chatSchedules: await readAll(source, chatSchedules, "id"),
    syncLinks: await readAll(source, syncLinks, "id"),
    syncCommentLinks: await readAll(source, syncCommentLinks, "id"),
    projectSettings: await pageAll(source, (tx, limit, offset) => tx.select().from(projectSettings)
      .orderBy(projectSettings.projectId, projectSettings.key).limit(limit).offset(offset)),
    ticketBlockers: await pageAll(source, (tx, limit, offset) => tx.select().from(ticketBlockers)
      .orderBy(ticketBlockers.ticketId, ticketBlockers.blockedById).limit(limit).offset(offset)),
  };
}

export function countDump(d: Dump): Counts {
  return {
    projects: d.projects.length, actors: d.actors.length, tickets: d.tickets.length,
    notes: d.notes.length, comments: d.comments.length, events: d.events.length,
    settings: d.settings.length,
    chatSessions: d.chatSessions?.length ?? 0, chatMessages: d.chatMessages?.length ?? 0, chatSchedules: d.chatSchedules?.length ?? 0,
    syncLinks: d.syncLinks?.length ?? 0, syncCommentLinks: d.syncCommentLinks?.length ?? 0,
    projectSettings: d.projectSettings?.length ?? 0,
    ticketBlockers: d.ticketBlockers?.length ?? 0,
  };
}

export async function countTables(d: Db = db): Promise<Counts> {
  const one = async (t: any) => {
    const [r] = await d.select({ n: sql<number>`count(*)::int` }).from(t);
    return r.n;
  };
  return {
    projects: await one(projects), actors: await one(actors), tickets: await one(tickets),
    notes: await one(notes), comments: await one(comments), events: await one(events),
    settings: await one(settings),
    chatSessions: await one(chatSessions), chatMessages: await one(chatMessages), chatSchedules: await one(chatSchedules),
    syncLinks: await one(syncLinks), syncCommentLinks: await one(syncCommentLinks),
    projectSettings: await one(projectSettings),
    ticketBlockers: await one(ticketBlockers),
  };
}

// Restore with id remapping. Projects remap by `key`, actors by `name`; a
// pre-existing row (e.g. bootstrap owner, or an Inbox project) is reused and its
// dumped id is rewritten across all FKs — dumped ids are never assumed to survive.
// PGlite rejects one statement above 32,767 bind parameters; 500 rows keeps the widest table well under it.
const BATCH = 500;

async function insertBatched(tx: Db, table: any, rows: any[], size = BATCH, skipExisting = false): Promise<void> {
  for (let i = 0; i < rows.length; i += size) {
    const insert = tx.insert(table).values(rows.slice(i, i + size));
    await (skipExisting ? insert.onConflictDoNothing() : insert);
  }
}

// They describe the old database: what was swept and cleaned in it, and a process that ran beside it.
const NOT_RESTORED = new Set(["sessions.lastSweepAt", "db.lastCleanup", "local-engine-pid"]);

// A damaged database, or a row written while the export ran, leaves rows whose parent is not in the export.
// They are left out and reported, because one of them would otherwise stop the whole restore.
function withParents<T>(table: string, rows: T[], hasParents: (row: T) => boolean): T[] {
  const kept = rows.filter(hasParents);
  if (kept.length < rows.length) {
    console.warn(`restore: left out ${rows.length - kept.length} of ${rows.length} ${table}: the rows they belong to were not restored`);
  }
  return kept;
}

// One transaction: a failure rolls the whole restore back, leaving the target unchanged.
export async function restoreDurable(target: Db, dump: Dump): Promise<Counts> {
  return target.transaction(async (tx) => {
    const projectIdMap = new Map<string, string>();
    const actorIdMap = new Map<string, string>();

    const liveActors = await tx.select({ id: actors.id, name: actors.name }).from(actors);
    const liveActorByName = new Map(liveActors.map((a) => [a.name, a.id]));
    const actorRows = [];
    for (const a of dump.actors) {
      const live = liveActorByName.get(a.name);
      if (live) { actorIdMap.set(a.id, live); continue; }
      actorIdMap.set(a.id, a.id);
      actorRows.push({ ...a, createdAt: new Date(a.createdAt) });
    }
    await insertBatched(tx as unknown as Db, actors, actorRows);

    const liveProjects = await tx.select({ id: projects.id, key: projects.key }).from(projects);
    const liveProjectByKey = new Map(liveProjects.map((p) => [p.key, p.id]));
    const projectRows = [];
    for (const p of dump.projects) {
      const live = liveProjectByKey.get(p.key);
      if (live) { projectIdMap.set(p.id, live); continue; }
      projectIdMap.set(p.id, p.id);
      projectRows.push({ ...p, createdAt: new Date(p.createdAt) });
    }
    await insertBatched(tx as unknown as Db, projects, projectRows);

    const mapActor = (id: string) => actorIdMap.get(id) ?? id;
    const mapProject = (id: string) => projectIdMap.get(id) ?? id;
    const idsOf = async (table: any) => new Set<string>((await tx.select({ id: table.id }).from(table)).map((r) => r.id as string));
    const actorIds = await idsOf(actors);
    const projectIds = await idsOf(projects);

    // Tickets/notes/comments/events keep their dumped ids (no natural key), so
    // their child FKs stay valid; only project/actor FKs are remapped.
    const lostAssignees = dump.tickets.filter((t) => t.assigneeId && !actorIds.has(mapActor(t.assigneeId))).length;
    if (lostAssignees) console.warn(`restore: ${lostAssignees} tickets lost their assignee: the actor is not in the export`);
    const ticketRows = dump.tickets.map((t) => ({
      ...t,
      projectId: mapProject(t.projectId),
      assigneeId: t.assigneeId && actorIds.has(mapActor(t.assigneeId)) ? mapActor(t.assigneeId) : null,
      createdAt: new Date(t.createdAt),
      updatedAt: new Date(t.updatedAt),
    }));
    await insertBatched(tx as unknown as Db, tickets, withParents("tickets", ticketRows, (t) => projectIds.has(t.projectId)));
    const ticketIds = await idsOf(tickets);
    const blockerRows = (dump.ticketBlockers ?? []).map((b) => ({
      ...b, createdAt: new Date(b.createdAt),
    }));
    await insertBatched(
      tx as unknown as Db,
      ticketBlockers,
      withParents("ticket blockers", blockerRows, (b) => b.ticketId !== b.blockedById && ticketIds.has(b.ticketId) && ticketIds.has(b.blockedById)),
      BATCH,
      true,
    );

    const noteRows = dump.notes.map((n) => ({
      ...n,
      actorId: mapActor(n.actorId),
      refId: n.scope === "project" && n.refId ? mapProject(n.refId) : n.refId,
      // The index is not in the export: the sweep builds it.
      indexed: false,
      createdAt: new Date(n.createdAt),
      deletedAt: n.deletedAt ? new Date(n.deletedAt) : null,
    }));
    await insertBatched(tx as unknown as Db, notes, withParents("notes", noteRows, (n) => actorIds.has(n.actorId)));
    const noteIds = await idsOf(notes);

    const commentRows = dump.comments.map((c) => ({
      ...c, authorId: mapActor(c.authorId), createdAt: new Date(c.createdAt),
    }));
    await insertBatched(tx as unknown as Db, comments, withParents("comments", commentRows, (c) => ticketIds.has(c.ticketId) && actorIds.has(c.authorId)));

    const eventRows = dump.events.map((e) => ({
      ...e, actorId: mapActor(e.actorId), at: new Date(e.at),
    }));
    await insertBatched(tx as unknown as Db, events, withParents("events", eventRows, (e) =>
      actorIds.has(e.actorId) && (!e.ticketId || ticketIds.has(e.ticketId)) && (!e.noteId || noteIds.has(e.noteId))));

    for (const s of dump.settings.filter((s) => !NOT_RESTORED.has(s.key))) {
      await tx.insert(settings).values(s).onConflictDoNothing();
    }

    const sessionRows = (dump.chatSessions ?? []).map((s) => ({
      ...s,
      projectId: s.projectId && projectIds.has(mapProject(s.projectId)) ? mapProject(s.projectId) : null,
      createdAt: new Date(s.createdAt),
      updatedAt: new Date(s.updatedAt ?? s.createdAt),
    }));
    await insertBatched(tx as unknown as Db, chatSessions, sessionRows);
    const sessionIds = await idsOf(chatSessions);
    const messageRows = (dump.chatMessages ?? []).map((m) => ({ ...m, createdAt: new Date(m.createdAt) }));
    await insertBatched(tx as unknown as Db, chatMessages, withParents("chat messages", messageRows, (m) => sessionIds.has(m.sessionId)), 10);
    // Restored plans are off: a computer that gets a backup must not begin to work by itself.
    const planRows = (dump.chatSchedules ?? []).map((p) => ({
      ...p, enabled: false, nextAt: null, projectId: p.projectId && projectIds.has(mapProject(p.projectId)) ? mapProject(p.projectId) : null,
      lastRunAt: p.lastRunAt ? new Date(p.lastRunAt) : null, createdAt: new Date(p.createdAt), updatedAt: new Date(p.updatedAt),
    }));
    await insertBatched(tx as unknown as Db, chatSchedules, withParents("planned messages", planRows, (p) => sessionIds.has(p.sessionId)));

    const own = (dump.projectSettings ?? []).map((s) => ({ ...s, projectId: mapProject(s.projectId) }));
    await insertBatched(tx as unknown as Db, projectSettings, withParents("project settings", own, (s) => projectIds.has(s.projectId)), BATCH, true);
    const links = (dump.syncLinks ?? []).map((l) => ({
      ...l, createdAt: new Date(l.createdAt), externalUpdatedAt: l.externalUpdatedAt ? new Date(l.externalUpdatedAt) : null,
    }));
    await insertBatched(tx as unknown as Db, syncLinks, withParents("issue links", links, (l) => ticketIds.has(l.ticketId)), BATCH, true);
    const commentIds = await idsOf(comments);
    const commentLinks = (dump.syncCommentLinks ?? []).map((l) => ({ ...l, createdAt: new Date(l.createdAt) }));
    await insertBatched(tx as unknown as Db, syncCommentLinks, withParents("comment links", commentLinks, (l) => commentIds.has(l.commentId)), BATCH, true);

    if (!dump.syncLinks) {
      const github = ["github.repo", "github.token"];
      const bound = await tx.select({ key: settings.key }).from(settings).where(inArray(settings.key, github)).limit(1);
      const boundProject = await tx.select({ key: projectSettings.key }).from(projectSettings).where(inArray(projectSettings.key, github)).limit(1);
      if (bound.length || boundProject.length) {
        console.warn("restore: this export holds no links to GitHub issues: the next sync would create every ticket again. Remove the binding of the project or link the issues first.");
      }
    }

    return countTables(tx as unknown as Db);
  });
}

export type Tiers = { recent: number; days: number; weeks: number };
// Local disk is tight (C: ~14 GB free); offsite keeps months.
export const LOCAL_TIERS: Tiers = { recent: 10, days: 7, weeks: 4 };
export const OFFSITE_TIERS: Tiers = { recent: 24, days: 30, weeks: 26 };

export const EXPORT_RE = /^export-(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z\.json(?:\.gz)?$/;

const gzipAsync = promisify(gzip);

// Files of versions before the packed ones end with .json.
export function readExport(path: string): Dump {
  const raw = readFileSync(path);
  return JSON.parse((path.endsWith(".gz") ? gunzipSync(raw) : raw).toString("utf8")) as Dump;
}

function exportTime(name: string): number | null {
  const m = EXPORT_RE.exec(name);
  if (!m) return null;
  const t = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6], +m[7]);
  return Number.isNaN(t) ? null : t;
}

// ISO-8601 week key (UTC), e.g. "2026-W53". The Thursday of the week decides its year.
export function isoWeekKey(t: number): string {
  const d = new Date(t);
  const day = (d.getUTCDay() + 6) % 7; // Mon=0..Sun=6
  const thu = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - day + 3);
  const y = new Date(thu).getUTCFullYear();
  const week = Math.floor((thu - Date.UTC(y, 0, 1)) / 86_400_000 / 7) + 1;
  return `${y}-W${String(week).padStart(2, "0")}`;
}

// Pure. Returns the export names to KEEP, newest first. Non-matching names are
// never returned. Files dated after `now` (clock skew) are always kept and
// excluded from tier counting.
export function selectExportsToKeep(names: string[], now: number, tiers: Tiers): string[] {
  const parsed = names
    .map((n) => ({ n, t: exportTime(n) }))
    .filter((x): x is { n: string; t: number } => x.t !== null)
    .sort((a, b) => b.t - a.t || (a.n < b.n ? 1 : -1));
  const keep = new Set<string>();
  const past = parsed.filter((x) => { if (x.t > now) { keep.add(x.n); return false; } return true; });
  past.slice(0, Math.max(0, tiers.recent)).forEach((x) => keep.add(x.n));
  const newestPer = (key: (t: number) => string, limit: number) => {
    const seen = new Set<string>();
    for (const x of past) {
      const k = key(x.t);
      if (seen.has(k)) continue;
      if (seen.size >= limit) break;
      seen.add(k); keep.add(x.n);
    }
  };
  newestPer((t) => new Date(t).toISOString().slice(0, 10), Math.max(0, tiers.days));
  newestPer(isoWeekKey, Math.max(0, tiers.weeks));
  return parsed.filter((x) => keep.has(x.n)).map((x) => x.n);
}

export function backupDir(): string {
  return join(vibeopsHome(), ".vibeops", "backups");
}

const GUARDED = ["tickets", "notes", "comments"] as const;
type Guarded = Pick<Counts, (typeof GUARDED)[number]>;

// The export this server wrote last: reading a file of many megabytes back would hold up every request.
let written: { path: string; counts: Counts } | null = null;

// Counts of the newest export file named before `name`; null when none or unreadable.
function newestEarlierCounts(dir: string, name: string): Guarded | null {
  const prev = readdirSync(dir).filter((f) => EXPORT_RE.test(f) && f < name).sort().at(-1);
  if (!prev) return null;
  if (written?.path === join(dir, prev)) return written.counts;
  try {
    const j = readExport(join(dir, prev));
    const c = {} as Guarded;
    for (const k of GUARDED) {
      if (!Array.isArray(j?.[k])) return null;
      c[k] = j[k].length;
    }
    return c;
  } catch { return null; }
}

export async function writeBackup(
  now: string, source: Db = db, dir = backupDir(), tiers: Tiers = LOCAL_TIERS,
): Promise<{ path: string; counts: Counts; offsite: import("./offsite.js").OffsiteExportResult }> {
  const { afterLocalExport, updateBackupStatus } = await import("./offsite.js");
  const name = `export-${now}.json.gz`;
  const path = join(dir, name);
  const tmp = `${path}.tmp`;
  let counts: Counts;
  let prev: Guarded | null;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const dump = await dumpDurable(source);
    counts = countDump(dump);
    prev = newestEarlierCounts(dir, name);
    // Packed before the file is opened: the asynchronous call leaves the server free to answer meanwhile.
    const packed = await gzipAsync(JSON.stringify(dump));
    // Never a half written file under an export's name.
    const fd = openSync(tmp, "w", 0o600);
    try {
      writeFileSync(fd, packed);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
    written = { path, counts };
  } catch (e) {
    try { rmSync(tmp, { force: true }); } catch { /* the failure below is the one to report */ }
    updateBackupStatus({ lastExportError: { at: new Date().toISOString(), error: e instanceof Error ? e.message : String(e) } });
    throw e;
  }
  updateBackupStatus({ lastExportError: null });
  // A chat is content too.
  const empty = GUARDED.every((k) => counts[k] === 0) && counts.chatMessages === 0;
  const shrunk = prev !== null && GUARDED.some((k) => counts[k] < prev[k] / 2);
  const suspicious = empty || shrunk;
  if (suspicious) {
    console.warn(`backup ${name}: pruning skipped, suspicious export. new tickets/notes/comments=${counts.tickets}/${counts.notes}/${counts.comments}; earlier=${prev ? `${prev.tickets}/${prev.notes}/${prev.comments}` : "none"}`);
  } else pruneBackups(dir, tiers);
  // Never throws: offsite failures are recorded in backup-status.json, not raised.
  const offsite = await afterLocalExport(path, !suspicious);
  return { path, counts, offsite };
}

// Deletes only files matching EXPORT_RE and not selected by the tiers.
export function pruneBackups(dir: string, tiers: Tiers, now = Date.now()): void {
  // An empty file is no export: it must not be the one that is kept for its day.
  const names = readdirSync(dir).filter((f) => {
    // Left by a server that was killed while it wrote.
    if (/^export-.*\.json(?:\.gz)?\.tmp$/.test(f) && now - statSync(join(dir, f)).mtimeMs > 3_600_000) rmSync(join(dir, f));
    if (!EXPORT_RE.test(f)) return false;
    if (statSync(join(dir, f)).size > 0) return true;
    rmSync(join(dir, f));
    return false;
  });
  const keep = new Set(selectExportsToKeep(names, now, tiers));
  for (const f of names) if (!keep.has(f)) rmSync(join(dir, f));
}

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { desc, eq, inArray, sql as dsql } from "drizzle-orm";
import { db } from "../db/client.js";
import { sessionNames, tickets } from "../db/schema.js";
import { rowsOf } from "./knowledge.js";
import { normalizePath } from "./projects.js";

export const MAP_KINDS = ["decision", "rule", "note", "handoff", "session", "repo", "vault", "ticket", "chat"] as const;
export type MapKind = (typeof MAP_KINDS)[number];
export type MapEntry = { kind: MapKind; ref: string; title: string | null; date: string };
export type Brain = {
  projectId: string | null; name: string; documents: number; kinds: Record<MapKind, number>; newest: string | null;
  copyOf?: string; // the project whose git worktree this one is
};
export type MapLink = { a: string; b: string; strength: number; kind: "main" | "similar" | "copy" };
export type KnowledgeMap = { brains: Brain[]; links: MapLink[]; empty: number };

const TTL = 10 * 60_000;
const RECHECK = 60_000;
const VECTORS_PER_PROJECT = 300;
const MIN_DOCS = 5;
const PER_KIND = 6;
const NO_LOG_STRENGTH = 0.2;
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const iso = (d: unknown) => new Date(d as string).toISOString();
const emptyKinds = () => Object.fromEntries(MAP_KINDS.map((k) => [k, 0])) as Record<MapKind, number>;
export const scope = (id: string | null) => (id ? dsql`e.project_id = ${id}` : dsql`e.project_id is null`);

// The join on notes goes over their key: comparing n.id::text instead reads all notes for every row (4 s for 22,000).
export const noteId = dsql`case when e.source_kind = 'note' and e.source_ref ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' then e.source_ref::uuid end`;

// One row per source with its map kind: a note counts as what it is (decision, rule, ...).
export const kindRows = (id: string | null) => dsql`
  select case when e.source_kind = 'note' and n.kind in ('decision', 'rule', 'handoff') then n.kind else e.source_kind::text end as kind,
    e.source_ref as ref, e.d
  from (select e.source_kind, e.source_ref, max(e.created_at) as d from embeddings e where ${scope(id)} group by 1, 2 offset 0) e
  left join notes n on n.id = ${noteId}`;

async function countBrain(id: string | null, name: string): Promise<Brain> {
  const kinds = emptyKinds();
  let newest: Date | null = null;
  const res = await db.execute(dsql`select kind, count(*) as c, max(d) as d from (${kindRows(id)}) k group by kind`);
  for (const r of rowsOf(res)) {
    kinds[r.kind as MapKind] = Number(r.c);
    if (!newest || new Date(r.d) > newest) newest = new Date(r.d);
  }
  if (id) {
    const [t] = await db.select({ c: dsql<number>`count(*)`, d: dsql<Date | null>`max(${tickets.createdAt})` })
      .from(tickets).where(eq(tickets.projectId, id));
    kinds.ticket = Number(t.c);
    if (t.d && (!newest || new Date(t.d) > newest)) newest = new Date(t.d);
  }
  const documents = MAP_KINDS.reduce((s, k) => s + kinds[k], 0);
  return { projectId: id, name, documents, kinds, newest: newest ? newest.toISOString() : null };
}

export type Vec = { kind: MapKind; ref: string; title: string | null; v: number[] };

// Notes, decisions, rules, handoffs and vault documents: the first chunk of the newest ones.
export async function vectorsOf(id: string | null, limit = VECTORS_PER_PROJECT, offset = 0, dim?: number): Promise<Vec[]> {
  const dimCond = dim !== undefined ? dsql`and e.dim = ${dim}` : dsql``;
  const res = await db.execute(dsql`
    select case when e.source_kind = 'note' and n.kind in ('decision', 'rule', 'handoff') then n.kind else e.source_kind::text end as kind,
      e.source_ref as ref, coalesce(nullif(n.title, ''), left(n.body, 200)) as title, e.embedding::text as v
    from embeddings e left join notes n on n.id = ${noteId}
    where ${scope(id)} and e.source_kind in ('note', 'vault') and e.chunk_index = 0 ${dimCond}
    order by e.created_at desc, e.source_ref limit ${limit} offset ${offset}`);
  const rows = rowsOf(res).map((r) => ({ kind: r.kind as MapKind, ref: r.ref as string, title: r.title as string | null, v: JSON.parse(r.v) as number[] }));
  // A vector of another space means nothing here. `dim` names the space (2048 for the Voyage 4 family), not the length that is stored.
  return dim !== undefined ? rows : rows.filter((r) => r.v.length === rows[0].v.length);
}

export const dot = (a: number[], b: number[]) => a.reduce((s, x, i) => s + x * b[i], 0);
export const unit = (v: number[]) => { const m = Math.hypot(...v) || 1; return v.map((x) => x / m); };
export const cosine = (a: number[], b: number[]) => dot(unit(a), unit(b));
export function centroid(vs: Vec[]): number[] {
  const sum = new Array<number>(vs[0].v.length).fill(0);
  for (const { v } of vs) { const u = unit(v); for (let i = 0; i < sum.length; i++) sum[i] += u[i]; }
  return sum;
}

function similarLinks(sets: { id: string; vs: Vec[] }[]): MapLink[] {
  const cents = sets.filter((s) => s.vs.length >= MIN_DOCS).map((s) => ({ id: s.id, c: centroid(s.vs) }));
  const pairs: { a: string; b: string; s: number }[] = [];
  for (let i = 0; i < cents.length; i++) {
    for (let j = i + 1; j < cents.length; j++) {
      if (cents[i].c.length === cents[j].c.length) pairs.push({ a: cents[i].id, b: cents[j].id, s: cosine(cents[i].c, cents[j].c) });
    }
  }
  if (!pairs.length) return [];
  const sorted = pairs.map((p) => p.s).sort((x, y) => x - y);
  const median = sorted[Math.floor((sorted.length - 1) / 2)];
  const upper = sorted[Math.ceil(0.8 * (sorted.length - 1))];
  const used = new Map<string, number>();
  const links: MapLink[] = [];
  for (const p of pairs.filter((q) => q.s >= upper && q.s > median).sort((x, y) => y.s - x.s)) {
    if ((used.get(p.a) ?? 0) >= 2 || (used.get(p.b) ?? 0) >= 2) continue;
    used.set(p.a, (used.get(p.a) ?? 0) + 1);
    used.set(p.b, (used.get(p.b) ?? 0) + 1);
    links.push({ a: p.a, b: p.b, strength: Math.min(1, Math.max(0, p.s)), kind: "similar" });
  }
  return links;
}

// Share of a project's logged searches that found a global (project-less) document.
async function globalShares(): Promise<Map<string, number>> {
  const res = await db.execute(dsql`
    select l.project_id, count(*) as total, count(*) filter (where exists (
      select 1 from jsonb_array_elements(coalesce(l.hits, '[]'::jsonb)) h
      join embeddings e on e.source_kind::text = h->>'kind' and e.source_ref = h->>'ref' and e.chunk_index = 0
      where e.project_id is null and e.source_kind in ('vault', 'note', 'repo'))) as hit
    from knowledge_query_logs l where l.project_id is not null group by l.project_id`);
  return new Map(rowsOf(res).map((r) => [r.project_id as string, Number(r.hit) / Number(r.total)]));
}

// The .git of a worktree is a file that names the repository it belongs to.
function mainFolder(repoPath: string | null): string | null {
  if (!repoPath) return null;
  try {
    const m = /^gitdir: (.+?)[\\/]\.git[\\/]worktrees[\\/]/.exec(readFileSync(join(repoPath, ".git"), "utf8"));
    return m && normalizePath(m[1]);
  } catch {
    return null; // a repository of its own, or a folder that is gone
  }
}

async function buildMap(): Promise<KnowledgeMap> {
  const list = rowsOf(await db.execute(dsql`select id, name, repo_path from projects where left(key, 7) <> 'replay-' order by name`));
  const brains: Brain[] = [await countBrain(null, "Main brain")];
  const sets: { id: string; vs: Vec[] }[] = [];
  const byFolder = new Map(list.flatMap((p) => (p.repo_path ? [[normalizePath(p.repo_path), p.id as string]] : [])));
  let empty = 0;
  for (const p of list) { // one query per project: none holds the database for long
    const b = await countBrain(p.id, p.name);
    if (!b.documents) { empty++; continue; }
    const copyOf = byFolder.get(mainFolder(p.repo_path) ?? "");
    brains.push(copyOf ? { ...b, copyOf } : b);
    if (!copyOf) sets.push({ id: p.id, vs: await vectorsOf(p.id) });
  }
  const shares = await globalShares();
  const shown = new Set(brains.map((b) => b.projectId));
  for (const b of brains) if (b.copyOf && !shown.has(b.copyOf)) delete b.copyOf; // its project is empty and not on the map
  const links: MapLink[] = brains.slice(1).map((b) => ({
    a: b.copyOf ?? "main", b: b.projectId!, strength: shares.get(b.projectId!) ?? NO_LOG_STRENGTH, kind: b.copyOf ? "copy" : "main",
  }));
  return { brains, links: [...links, ...similarLinks(sets)], empty };
}

let cache: { value: KnowledgeMap; at: number; checked: number; stamp: string } | null = null;
let inflight: Promise<KnowledgeMap> | null = null;

export const resetKnowledgeMapCache = () => { cache = null; inflight = null; };

async function indexStamp(): Promise<string> {
  const [r] = rowsOf(await db.execute(dsql`select count(*) as n, max(created_at) as t from embeddings`));
  return `${r.n}:${r.t ? iso(r.t) : ""}`;
}

async function resolve(): Promise<KnowledgeMap> {
  const now = Date.now();
  if (cache && now - cache.at < TTL) {
    if (now - cache.checked < RECHECK) return cache.value;
    cache.checked = now;
    if ((await indexStamp()) === cache.stamp) return cache.value;
  }
  const stamp = await indexStamp();
  const value = await buildMap();
  cache = { value, at: Date.now(), checked: Date.now(), stamp };
  return value;
}

// A second request while the map is being made waits for the same work.
export function getKnowledgeMap(): Promise<KnowledgeMap> {
  inflight ??= resolve().finally(() => { inflight = null; });
  return inflight;
}

export type BrainDetail = { projectId: string | null; kinds: { kind: MapKind; count: number; entries: MapEntry[] }[] };

export const isBrainId = (s: string) => s === "main" || UUID.test(s);
export const idOf = (s: string) => (s === "main" ? null : s);

export async function getBrainDetail(param: string): Promise<BrainDetail> {
  const id = idOf(param);
  const res = await db.execute(dsql`
    select k.kind, k.ref, k.d, k.c, coalesce(nullif(n.title, ''), left(n.body, 200), ch.title) as title
    from (
      select kind, ref, d, c from (
        select kind, ref, d, row_number() over (partition by kind order by d desc) as rn, count(*) over (partition by kind) as c
        from (${kindRows(id)}) g
      ) w where rn <= ${PER_KIND}
    ) k
    left join notes n on k.kind in ('note', 'decision', 'rule', 'handoff') and n.id::text = k.ref
    left join chat_sessions ch on k.kind = 'chat' and ch.id::text = right(k.ref, 36)
    order by k.d desc`);
  const by = new Map<MapKind, { count: number; entries: MapEntry[] }>();
  for (const r of rowsOf(res)) {
    const slot = by.get(r.kind) ?? { count: Number(r.c), entries: [] };
    slot.entries.push({ kind: r.kind, ref: r.ref, title: r.title, date: iso(r.d) });
    by.set(r.kind, slot);
  }
  if (id) {
    const rows = await db.select({ id: tickets.id, title: tickets.title, at: tickets.createdAt })
      .from(tickets).where(eq(tickets.projectId, id)).orderBy(desc(tickets.createdAt)).limit(PER_KIND);
    const [t] = await db.select({ c: dsql<number>`count(*)` }).from(tickets).where(eq(tickets.projectId, id));
    if (rows.length) by.set("ticket", {
      count: Number(t.c), entries: rows.map((r) => ({ kind: "ticket", ref: r.id, title: r.title, date: r.at.toISOString() })),
    });
  }
  return { projectId: id, kinds: MAP_KINDS.filter((k) => by.has(k)).map((k) => ({ kind: k, ...by.get(k)! })) };
}

export const POINTS_MAX = 5000;
const TITLE = 90;
export type Points = { total: number; points: [kind: MapKind, ref: string, title: string | null, date: string][] };

// What the person asked first: the first line of the opening pieces that reads as a sentence.
export function sessionTitle(text: string): string | null {
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (/^<[^>]+>/.test(line)) continue; // a tag line: reminders, command wrappers
    const said = line.replace(/^(user|assistant|human|system)\s*:\s*/i, "");
    if (said.split(/\s+/).filter(Boolean).length >= 3) return said.slice(0, TITLE);
  }
  return null;
}

const firstLine = (text: ReturnType<typeof dsql>) => dsql`left(split_part(left(${text}, 300), E'\n', 1), ${TITLE})`;
const chatId = dsql`case when e.source_kind = 'chat' and right(e.source_ref, 36) ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' then right(e.source_ref, 36)::uuid end`;

// One short query per kind of source; the newest ones are cut before any join, so the cost does not grow with the brain.
export async function getPoints(param: string): Promise<Points> {
  const id = idOf(param);
  const res = await db.execute(dsql`
    select case when n.kind in ('decision', 'rule', 'handoff') then n.kind else e.source_kind::text end as kind,
      e.source_ref as ref, e.d, e.total,
      case when n.kind in ('decision', 'rule') then ${firstLine(dsql`n.body`)}
        when e.source_kind = 'note' then ${firstLine(dsql`coalesce(nullif(n.title, ''), n.body)`)}
        when e.source_kind = 'chat' then left(ch.title, ${TITLE}) end as title
    from (select e.source_kind, e.source_ref, max(e.created_at) as d, count(*) over () as total
      from embeddings e where ${scope(id)} group by 1, 2 order by d desc limit ${POINTS_MAX}) e
    left join notes n on n.id = ${noteId}
    left join chat_sessions ch on ch.id = ${chatId}`);
  const rows = rowsOf(res);
  const points: Points["points"] = rows.map((r) => [r.kind, r.ref, r.title, iso(r.d)]);
  let total = rows.length ? Number(rows[0].total) : 0;
  if (id) {
    const t = rowsOf(await db.execute(dsql`
      select id, left(title, ${TITLE}) as title, created_at, count(*) over () as total
      from tickets where project_id = ${id} order by created_at desc limit ${POINTS_MAX}`));
    for (const r of t) points.push(["ticket", r.id, r.title, iso(r.created_at)]);
    if (t.length) total += Number(t[0].total);
  }
  points.sort((a, b) => (a[3] < b[3] ? 1 : a[3] > b[3] ? -1 : 0)).length = Math.min(points.length, POINTS_MAX);
  const sessions = points.filter((p) => p[0] === "session");
  if (sessions.length) {
    const refs = dsql.join(sessions.map((p) => dsql`${p[1]}`), dsql`, `);
    const text = new Map<string, string[]>();
    for (const r of rowsOf(await db.execute(dsql`
      select source_ref, left(content, 2000) as content from embeddings
      where source_kind = 'session' and source_ref in (${refs}) and chunk_index <= 2 order by source_ref, chunk_index`))) {
      text.set(r.source_ref, [...(text.get(r.source_ref) ?? []), r.content]);
    }
    const named = new Map((await db.select().from(sessionNames).where(inArray(sessionNames.sourceRef, sessions.map((p) => p[1]))))
      .map((n) => [n.sourceRef, n]));
    for (const p of sessions) {
      const n = named.get(p[1]);
      // A row without a title and asked only records that the file is gone; it counts like no row.
      const real = n && (n.title !== null || n.asked !== null);
      p[2] = real && n.title ? n.title.slice(0, TITLE) : sessionTitle((text.get(p[1]) ?? []).join("\n"));
      if (real && n.startedAt) p[3] = iso(n.startedAt);
    }
    points.sort((a, b) => (a[3] < b[3] ? 1 : a[3] > b[3] ? -1 : 0));
  }
  return { total, points };
}

export type SharedPair ={ a: Omit<MapEntry, "date">; b: Omit<MapEntry, "date">; score: number };

export async function getSharedPairs(a: string, b: string): Promise<SharedPair[]> {
  const [left, right] = await Promise.all([vectorsOf(idOf(a)), vectorsOf(idOf(b))]);
  const best: SharedPair[] = [];
  const side = ({ kind, ref, title }: Vec) => ({ kind, ref, title });
  const units = right.map((y) => unit(y.v));
  for (const x of left) {
    const ux = unit(x.v);
    right.forEach((y, i) => {
      if (y.v.length === x.v.length) best.push({ a: side(x), b: side(y), score: dot(ux, units[i]) });
    });
    best.sort((p, q) => q.score - p.score).length = Math.min(best.length, 5);
  }
  return best;
}

import { inArray, sql as dsql } from "drizzle-orm";
import { db } from "../db/client.js";
import { sessionNames } from "../db/schema.js";
import { MIN_SCORE, rowsOf } from "./knowledge.js";
import { programOf } from "./knowledge-entry.js";
import {
  getKnowledgeMap, idOf, iso, MAP_KINDS, noteId, scope, sessionTitle, UUID, vectorsOf,
  type MapKind,
} from "./knowledge-map.js";
import { getSetting, setSetting } from "./settings.js";

const MAIN = "Main brain";
const DAYS_30_MS = 30 * 86_400_000;
const TOPIC_TTL_MS = 60 * 60_000;
const TOPIC_REBUILD_DELTA = 10;
const TOPIC_MAX_DOCS = 1000;
const TOPIC_PAGE = 250;
const TOPIC_MIN_DOCS = 12;
const TOPIC_ITERS = 20;
const PAGE = 20;
const LOG_PAGE = 500;
const WEEKS = 26;
const EMBED_KINDS = ["vault", "note", "session", "repo", "chat"] as const;

const GAP_STOP = new Set((
  "a an and are as at be by can did do does for from has have how i if in into is it its of on or our " +
  "out so than that the their them then there this to was we what when where which while who why will with " +
  "you your my me not no yes"
).split(" "));

const one = async (q: ReturnType<typeof dsql>) => rowsOf(await db.execute(q))[0];
const scopeLogs = (id: string | null) => (id ? dsql`l.project_id = ${id}` : dsql`l.project_id is null`);
const scopeUseLogs = (id: string | null) => (id ? dsql`l.project_id = ${id}` : dsql`true`);
const embedKind = (k: string) => (k === "decision" || k === "rule" || k === "handoff" ? "note" : k);
const firstLine = (s: string | null) => (s ? s.split("\n").map((l) => l.trim()).find(Boolean)?.slice(0, 90) ?? null : null);

async function projectName(id: string | null): Promise<string> {
  if (!id) return MAIN;
  const r = await one(dsql`select name from projects where id = ${id}`);
  return r?.name ?? MAIN;
}

async function countByEmbedKind(id: string | null): Promise<{ total: number; recent: number }> {
  let total = 0;
  let recent = 0;
  for (const sk of EMBED_KINDS) {
    const r = await one(dsql`
      select count(*) as total, count(*) filter (where d > now() - interval '30 days') as recent
      from (select source_ref, max(created_at) as d from embeddings e where ${scope(id)} and e.source_kind = ${sk}::source_kind group by source_ref) g`);
    total += Number(r.total);
    recent += Number(r.recent);
  }
  if (id) {
    const t = await one(dsql`
      select count(*) as total, count(*) filter (where created_at > now() - interval '30 days') as recent
      from tickets where project_id = ${id}`);
    total += Number(t.total);
    recent += Number(t.recent);
  }
  return { total, recent };
}

export type BrainHead = { name: string; documents: number; newLast30: number; lastUsed: string | null };

export async function getHead(param: string): Promise<BrainHead> {
  const id = idOf(param);
  const name = await projectName(id);
  const counts = await countByEmbedKind(id);
  const used = await one(dsql`select max(created_at) as d from knowledge_query_logs l where ${scopeLogs(id)}`);
  return { name, documents: counts.total, newLast30: counts.recent, lastUsed: used?.d ? iso(used.d) : null };
}

export type DecisionItem = {
  ref: string;
  kind: "decision" | "rule";
  text: string;
  reason: string | null;
  date: string;
  by: string;
  domain: string | null;
  replaced: { date: string } | null;
};
export type BrainDecisions = { total: number; domains: string[]; items: DecisionItem[] };

export async function getDecisions(param: string, opts: { domain?: string; offset?: number } = {}): Promise<BrainDecisions> {
  const id = idOf(param);
  const base = id ? dsql`n.scope = 'project' and n.ref_id = ${id}` : dsql`n.scope = 'global'`;
  const kindFilter = dsql`${base} and n.kind in ('decision', 'rule') and n.deleted_at is null and n.status <> 'proposed'`;
  const domainRows = rowsOf(await db.execute(dsql`
    select distinct n.domain from notes n where ${kindFilter} and n.domain is not null order by n.domain`));
  const domains = domainRows.map((r) => r.domain as string);
  const dom = opts.domain?.trim().toLowerCase() || "";
  const cond = dom ? dsql`${kindFilter} and n.domain = ${dom}` : kindFilter;
  const offset = Math.max(0, Math.floor(opts.offset ?? 0));
  const totalRow = await one(dsql`select count(*) as c from notes n where ${cond}`);
  const rows = rowsOf(await db.execute(dsql`
    select n.id::text as ref, n.kind, n.body as text, n.rationale as reason, n.created_at as date,
      a.name as by, n.domain, n.status
    from notes n join actors a on a.id = n.actor_id
    where ${cond}
    order by n.created_at desc, n.id desc
    limit ${PAGE} offset ${offset}`));
  const supersededIds = rows.filter((r) => r.status === "superseded").map((r) => r.ref as string);
  const replacedAt = new Map<string, string>();
  if (supersededIds.length) {
    const ev = rowsOf(await db.execute(dsql`
      select note_id::text as id, max(at) as at from events
      where action = 'note.superseded' and note_id in (${dsql.join(supersededIds.map((x) => dsql`${x}::uuid`), dsql`, `)})
      group by note_id`));
    for (const r of ev) replacedAt.set(r.id as string, iso(r.at));
  }
  return {
    total: Number(totalRow.c),
    domains,
    items: rows.map((r) => ({
      ref: r.ref as string,
      kind: r.kind as "decision" | "rule",
      text: r.text as string,
      reason: (r.reason as string | null) ?? null,
      date: iso(r.date),
      by: r.by as string,
      domain: (r.domain as string | null) ?? null,
      replaced: replacedAt.has(r.ref as string) ? { date: replacedAt.get(r.ref as string)! } : null,
    })),
  };
}

export type TopicEntry = { kind: MapKind; ref: string; title: string | null };
export type TopicGroup = { name: string; count: number; typical: TopicEntry[]; members: TopicEntry[] };
export type BrainTopics = { tooLittle: true; count: number } | { tooLittle: false; total: number; groups: TopicGroup[] };

type TopicVec = { kind: MapKind; ref: string; title: string | null; v: Float32Array };
const YIELD_EVERY = 100;
const yieldLoop = () => new Promise<void>((r) => setImmediate(r));

function dotF32(a: Float32Array, b: Float32Array): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

function unitF32(v: ArrayLike<number>): Float32Array {
  const out = new Float32Array(v.length);
  let sumSq = 0;
  for (let i = 0; i < v.length; i++) sumSq += v[i] * v[i];
  const m = Math.sqrt(sumSq) || 1;
  for (let i = 0; i < v.length; i++) out[i] = v[i] / m;
  return out;
}

const topicCache = new Map<string, { at: number; docCount: number; value: BrainTopics }>();
const topicInflight = new Map<string, Promise<BrainTopics>>();
export function resetBrainCache(): void {
  topicCache.clear();
  topicInflight.clear();
}

async function loadTopicVectors(id: string | null): Promise<TopicVec[]> {
  const dimRow = await one(dsql`
    select e.dim from embeddings e
    where ${scope(id)} and e.source_kind in ('note', 'vault') and e.chunk_index = 0
    group by e.dim order by count(*) desc, e.dim desc limit 1`);
  if (!dimRow) return [];
  const dim = Number(dimRow.dim);
  const all: TopicVec[] = [];
  for (let offset = 0; offset < TOPIC_MAX_DOCS; offset += TOPIC_PAGE) {
    const page = await vectorsOf(id, TOPIC_PAGE, offset, dim);
    for (let i = 0; i < page.length; i++) {
      const r = page[i];
      all.push({ kind: r.kind, ref: r.ref, title: r.title, v: unitF32(r.v) });
      if (i > 0 && i % YIELD_EVERY === 0) await yieldLoop();
    }
    if (page.length < TOPIC_PAGE) break;
  }
  return all;
}

const wordsOf = (t: TopicVec) => new Set((t.title ?? "").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 3 && !GAP_STOP.has(w) && !/^[\da-f]*\d[\da-f]*$/.test(w)));

// A group is called by the three words that many of its documents have and few of the others: "invoice, picker, keyboard".
// Files have no text here: the nearest one gives its name.
function topicNames(groups: TopicVec[][]): string[] {
  const words = groups.map((g) => g.map(wordsOf));
  const total = groups.reduce((n, g) => n + g.length, 0);
  const inAll = new Map<string, number>();
  for (const w of words.flat()) for (const x of w) inAll.set(x, (inAll.get(x) ?? 0) + 1);
  return groups.map((g, i) => {
    const here = new Map<string, number>();
    for (const w of words[i]) for (const x of w) here.set(x, (here.get(x) ?? 0) + 1);
    const best = [...here].filter(([, n]) => n > 1)
      .map(([x, n]) => ({ x, s: (n / g.length) * Math.log((1 + total) / inAll.get(x)!) }))
      .sort((a, b) => b.s - a.s || (a.x < b.x ? -1 : 1)).slice(0, 3).map((b) => b.x);
    return best.length ? best.join(", ") : firstLine(g[0].title) ?? g[0].ref.split(/[\\/:]/).pop()!;
  });
}

// Deterministic k-means: farthest-point start from newest document (index 0).
async function cluster(vs: TopicVec[]): Promise<TopicGroup[]> {
  const n = vs.length;
  const k = Math.min(12, Math.max(3, Math.round(Math.sqrt(n / 2))));
  const centers: Float32Array[] = [vs[0].v.slice()];
  const chosen = new Uint8Array(n);
  chosen[0] = 1;
  let checked = 0;
  while (centers.length < k) {
    let bestIdx = -1;
    let bestMaxSim = Infinity;
    for (let i = 0; i < n; i++) {
      if (chosen[i]) continue;
      const vi = vs[i].v;
      let maxSim = -Infinity;
      for (let c = 0; c < centers.length; c++) {
        const s = dotF32(vi, centers[c]);
        if (s > maxSim) maxSim = s;
      }
      if (maxSim < bestMaxSim) { bestMaxSim = maxSim; bestIdx = i; }
      if (++checked % YIELD_EVERY === 0) await yieldLoop();
    }
    if (bestIdx < 0) break;
    chosen[bestIdx] = 1;
    centers.push(vs[bestIdx].v.slice());
  }

  const dim = vs[0].v.length;
  const assign = new Int32Array(n);
  const sums: Float32Array[] = Array.from({ length: centers.length }, () => new Float32Array(dim));
  const counts = new Int32Array(centers.length);
  for (let iter = 0; iter < TOPIC_ITERS; iter++) {
    let changed = false;
    for (let i = 0; i < n; i++) {
      const vi = vs[i].v;
      let best = 0;
      let bestSim = -Infinity;
      for (let c = 0; c < centers.length; c++) {
        const s = dotF32(vi, centers[c]);
        if (s > bestSim) { bestSim = s; best = c; }
      }
      if (assign[i] !== best) { assign[i] = best; changed = true; }
      if (i > 0 && i % YIELD_EVERY === 0) await yieldLoop();
    }
    if (!changed) break;
    for (let c = 0; c < centers.length; c++) { sums[c].fill(0); counts[c] = 0; }
    for (let i = 0; i < n; i++) {
      const c = assign[i];
      counts[c]++;
      const sum = sums[c];
      const vi = vs[i].v;
      for (let d = 0; d < dim; d++) sum[d] += vi[d];
      if (i > 0 && i % YIELD_EVERY === 0) await yieldLoop();
    }
    for (let c = 0; c < centers.length; c++) {
      if (counts[c] > 0) centers[c] = unitF32(sums[c]);
    }
  }

  const buckets: { idx: number; sim: number }[][] = Array.from({ length: centers.length }, () => []);
  for (let i = 0; i < n; i++) {
    const c = assign[i];
    buckets[c].push({ idx: i, sim: dotF32(vs[i].v, centers[c]) });
    if (i > 0 && i % YIELD_EVERY === 0) await yieldLoop();
  }
  const full = buckets.filter((b) => b.length);
  for (const b of full) b.sort((a, z) => z.sim - a.sim || (vs[a.idx].ref < vs[z.idx].ref ? -1 : 1));
  const names = topicNames(full.map((b) => b.map(({ idx }) => vs[idx])));
  const groups: TopicGroup[] = full.map((b, i) => {
    const members: TopicEntry[] = b.map(({ idx }) => ({ kind: vs[idx].kind, ref: vs[idx].ref, title: firstLine(vs[idx].title) }));
    return { name: names[i], count: members.length, typical: members.slice(0, 3), members };
  });
  groups.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  return groups;
}

function sliceGroup(value: BrainTopics, group?: number): BrainTopics {
  if (!value.tooLittle && group !== undefined && Number.isInteger(group) && group >= 0 && group < value.groups.length) {
    return { ...value, groups: [value.groups[group]] };
  }
  return value;
}

export async function getTopics(param: string, group?: number): Promise<BrainTopics> {
  const existing = topicInflight.get(param);
  if (existing) return sliceGroup(await existing, group);

  const work = (async (): Promise<BrainTopics> => {
    const id = idOf(param);
    const { total: docCount } = await countByEmbedKind(id);
    const cached = topicCache.get(param);
    if (cached && Date.now() - cached.at < TOPIC_TTL_MS && Math.abs(docCount - cached.docCount) < TOPIC_REBUILD_DELTA) {
      return cached.value;
    }
    const vs = await loadTopicVectors(id);
    const value: BrainTopics = vs.length < TOPIC_MIN_DOCS
      ? { tooLittle: true, count: vs.length }
      : { tooLittle: false, total: vs.length, groups: await cluster(vs) };
    topicCache.set(param, { at: Date.now(), docCount, value });
    return value;
  })().finally(() => {
    if (topicInflight.get(param) === work) topicInflight.delete(param);
  });
  topicInflight.set(param, work);
  return sliceGroup(await work, group);
}

async function resolveMeta(items: { kind: string; ref: string }[]): Promise<Map<string, { kind: MapKind; title: string | null }>> {
  const out = new Map<string, { kind: MapKind; title: string | null }>();
  if (!items.length) return out;
  const noteRefs = [...new Set(items.filter((x) => embedKind(x.kind) === "note" && UUID.test(x.ref)).map((x) => x.ref))];
  if (noteRefs.length) {
    const rows = rowsOf(await db.execute(dsql`
      select id::text as id, kind,
        left(split_part(left(case when kind in ('decision', 'rule') then body else coalesce(nullif(title, ''), body) end, 300), E'\n', 1), 90) as title
      from notes where deleted_at is null and status <> 'proposed' and id in (${dsql.join(noteRefs.map((x) => dsql`${x}::uuid`), dsql`, `)})`));
    for (const r of rows) {
      const k: MapKind = r.kind === "decision" || r.kind === "rule" || r.kind === "handoff" ? r.kind : "note";
      out.set(`note:${r.id}`, { kind: k, title: (r.title as string | null) ?? null });
    }
  }
  const chatIds = [...new Set(items.filter((x) => x.kind === "chat" && UUID.test(x.ref.slice(-36))).map((x) => x.ref.slice(-36)))];
  if (chatIds.length) {
    const rows = rowsOf(await db.execute(dsql`
      select id::text as id, left(title, 90) as title from chat_sessions
      where id in (${dsql.join(chatIds.map((x) => dsql`${x}::uuid`), dsql`, `)})`));
    const byId = new Map(rows.map((r) => [r.id as string, (r.title as string | null) ?? null]));
    for (const x of items) if (x.kind === "chat") out.set(`chat:${x.ref}`, { kind: "chat", title: byId.get(x.ref.slice(-36)) ?? null });
  }
  const sessRefs = [...new Set(items.filter((x) => x.kind === "session").map((x) => x.ref))];
  if (sessRefs.length) {
    const rows = rowsOf(await db.execute(dsql`
      select source_ref, left(content, 2000) as content from embeddings
      where source_kind = 'session' and source_ref in (${dsql.join(sessRefs.map((x) => dsql`${x}`), dsql`, `)}) and chunk_index <= 2
      order by source_ref, chunk_index`));
    const text = new Map<string, string[]>();
    for (const r of rows) text.set(r.source_ref as string, [...(text.get(r.source_ref as string) ?? []), r.content as string]);
    const named = new Map((await db.select().from(sessionNames).where(inArray(sessionNames.sourceRef, sessRefs)))
      .map((n) => [n.sourceRef, n]));
    for (const ref of sessRefs) {
      const n = named.get(ref);
      // A row without a title and asked only records that the file is gone; it counts like no row.
      const real = n && (n.title !== null || n.asked !== null);
      const title = real && n.title ? n.title.slice(0, 90) : sessionTitle((text.get(ref) ?? []).join("\n"));
      out.set(`session:${ref}`, { kind: "session", title });
    }
  }
  return out;
}

export type UseEntry = { kind: MapKind; ref: string; title: string | null; count: number };
export type NeverEntry = { kind: MapKind; ref: string; title: string | null; date: string };
export type BrainUse = { since: string | null; top: UseEntry[]; neverCount: number; never: NeverEntry[] };

export async function getUse(param: string, opts: { offset?: number } = {}): Promise<BrainUse> {
  const id = idOf(param);
  const sinceRow = await one(dsql`select min(created_at) as d from knowledge_query_logs where hits is not null`);
  const cutoff = Date.now() - DAYS_30_MS;
  const counts30 = new Map<string, { kind: string; ref: string; count: number }>();
  const everFound = new Set<string>();

  const allDocs: { kind: string; ref: string; date: string }[] = [];
  for (const sk of EMBED_KINDS) {
    const rows = rowsOf(await db.execute(dsql`
      select source_ref as ref, max(created_at) as d from embeddings e
      where ${scope(id)} and e.source_kind = ${sk}::source_kind group by source_ref`));
    for (const r of rows) allDocs.push({ kind: sk, ref: r.ref as string, date: iso(r.d) });
  }
  const owned = new Set(allDocs.map((d) => `${d.kind}:${d.ref}`));

  // Page logs in slices so embedded Postgres never holds a large JSON expansion.
  for (let offset = 0; ; offset += LOG_PAGE) {
    const rows = rowsOf(await db.execute(dsql`
      select created_at, hits from knowledge_query_logs l
      where ${scopeUseLogs(id)} and l.hits is not null
      order by l.created_at desc, l.id desc limit ${LOG_PAGE} offset ${offset}`));
    for (const r of rows) {
      const recent = new Date(r.created_at as string).getTime() >= cutoff;
      const hits = Array.isArray(r.hits) ? r.hits : [];
      for (const h of hits) {
        if (!h || typeof h.kind !== "string" || typeof h.ref !== "string") continue;
        const key = `${embedKind(h.kind)}:${h.ref}`;
        if (!owned.has(key)) continue;
        everFound.add(key);
        if (recent) {
          const prev = counts30.get(key);
          if (prev) prev.count++;
          else counts30.set(key, { kind: embedKind(h.kind), ref: h.ref, count: 1 });
        }
      }
    }
    if (rows.length < LOG_PAGE) break;
  }

  const neverAll = allDocs.filter((d) => !everFound.has(`${d.kind}:${d.ref}`));
  neverAll.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.ref.localeCompare(b.ref)));
  const offset = Math.max(0, Math.floor(opts.offset ?? 0));
  const neverPage = neverAll.slice(offset, offset + PAGE);
  const topRaw = [...counts30.values()].sort((a, b) => b.count - a.count || a.ref.localeCompare(b.ref)).slice(0, 10);

  const meta = await resolveMeta([
    ...topRaw.map((x) => ({ kind: x.kind, ref: x.ref })),
    ...neverPage.map((x) => ({ kind: x.kind, ref: x.ref })),
  ]);
  const entryOf = (kind: string, ref: string) => {
    const m = meta.get(`${kind}:${ref}`);
    return { kind: (m?.kind ?? (kind as MapKind)), title: m?.title ?? null };
  };

  return {
    since: sinceRow?.d ? iso(sinceRow.d) : null,
    top: topRaw.map((x) => ({ ...entryOf(x.kind, x.ref), ref: x.ref, count: x.count })),
    neverCount: neverAll.length,
    never: neverPage.map((x) => ({ ...entryOf(x.kind, x.ref), ref: x.ref, date: x.date })),
  };
}

export type GapItem = { text: string; words: string[]; count: number; last: string; callers: string[] };
export type BrainGaps =
  | { logText: true; count: number; items: GapItem[] }
  | { logText: false; count: number; last: string | null };

function gapWords(text: string): string[] {
  const words = text.toLowerCase().split(/[^a-z0-9]+/i).filter((w) => w && !GAP_STOP.has(w));
  return [...new Set(words)].sort();
}

function gapKey(text: string): string {
  const words = gapWords(text);
  return words.length ? words.join(" ") : text.trim().toLowerCase();
}

export async function getGaps(param: string): Promise<BrainGaps> {
  const id = idOf(param);
  const logText = (await getSetting("knowledge.logQueryText")) === "true";
  const weak = Math.round(MIN_SCORE * 1e6);
  const where = dsql`${scopeLogs(id)} and (l.hit_count = 0 or l.top_score < ${weak})`;
  if (!logText) {
    const r = await one(dsql`select count(*) as c, max(created_at) as d from knowledge_query_logs l where ${where}`);
    return { logText: false, count: Number(r.c), last: r.d ? iso(r.d) : null };
  }
  const groups = new Map<string, { text: string; words: string[]; count: number; last: string; callers: Set<string> }>();
  let total = 0;
  for (let offset = 0; ; offset += LOG_PAGE) {
    const rows = rowsOf(await db.execute(dsql`
      select caller, query_text, created_at from knowledge_query_logs l
      where ${where} order by l.created_at desc, l.id desc limit ${LOG_PAGE} offset ${offset}`));
    for (const r of rows) {
      total++;
      const qt = typeof r.query_text === "string" ? r.query_text.trim() : "";
      if (!qt) continue;
      const key = gapKey(qt);
      const at = iso(r.created_at);
      const caller = r.caller as string;
      const g = groups.get(key);
      if (g) {
        g.count++;
        if (at > g.last) { g.last = at; g.text = qt; }
        g.callers.add(caller);
      } else {
        groups.set(key, { text: qt, words: gapWords(qt), count: 1, last: at, callers: new Set([caller]) });
      }
    }
    if (rows.length < LOG_PAGE) break;
  }
  const items = [...groups.values()]
    .map((g) => ({ text: g.text, words: g.words, count: g.count, last: g.last, callers: [...g.callers].sort() }))
    .sort((a, b) => b.count - a.count || (a.last < b.last ? 1 : -1))
    .slice(0, 50);
  return { logText: true, count: total, items };
}

export type GrowthWeek = { week: string; count: number };
export type BrainGrowth = { weeks: GrowthWeek[]; busiest: GrowthWeek | null };

function utcWeekStart(date: Date): Date {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const day = (d.getUTCDay() + 6) % 7; // Monday = 0
  d.setUTCDate(d.getUTCDate() - day);
  return d;
}

export async function getGrowth(param: string): Promise<BrainGrowth> {
  const id = idOf(param);
  const start = utcWeekStart(new Date());
  start.setUTCDate(start.getUTCDate() - (WEEKS - 1) * 7);
  const startIso = start.toISOString();
  const counts = new Map<string, number>();
  for (const sk of EMBED_KINDS) {
    const rows = rowsOf(await db.execute(dsql`
      select to_char(date_trunc('week', d at time zone 'UTC'), 'YYYY-MM-DD') as w, count(*) as c
      from (select source_ref, min(created_at) as d from embeddings e where ${scope(id)} and e.source_kind = ${sk}::source_kind group by source_ref) g
      where d >= ${startIso}::timestamptz
      group by 1`));
    for (const r of rows) {
      const key = r.w as string;
      counts.set(key, (counts.get(key) ?? 0) + Number(r.c));
    }
  }
  const weeks: GrowthWeek[] = [];
  let busiest: GrowthWeek | null = null;
  for (let i = 0; i < WEEKS; i++) {
    const d = new Date(start);
    d.setUTCDate(d.getUTCDate() + i * 7);
    const key = d.toISOString().slice(0, 10);
    const item = { week: key, count: counts.get(key) ?? 0 };
    weeks.push(item);
    if (item.count > 0 && (!busiest || item.count >= busiest.count)) busiest = item;
  }
  return { weeks, busiest };
}

export type ConnectionItem = { other: string; name: string; percent: number };
export type BrainConnections = { items: ConnectionItem[] };

export async function getConnections(param: string): Promise<BrainConnections> {
  const map = await getKnowledgeMap();
  const nameOf = (id: string) => map.brains.find((b) => (b.projectId ?? "main") === id)?.name ?? (id === "main" ? MAIN : id);
  const items = map.links
    .filter((l) => l.kind === "similar" && (l.a === param || l.b === param))
    .map((l) => {
      const other = l.a === param ? l.b : l.a;
      return { other, name: nameOf(other), percent: Math.round(l.strength * 100) };
    })
    .sort((a, b) => b.percent - a.percent || a.name.localeCompare(b.name));
  return { items };
}

export type OriginKind = { kind: MapKind; count: number; newest: string | null };
export type OriginSource = { source: string; count: number; newest: string | null; stale: boolean; since: string | null };
export type BrainOrigin = { kinds: OriginKind[]; sources: OriginSource[] };

const SOURCE_LABELS: Record<string, string> = { vault: "Vault folder", repo: "Repository", chat: "Chats" };

export async function getOrigin(param: string): Promise<BrainOrigin> {
  const id = idOf(param);
  const byKind = new Map<MapKind, { count: number; newest: string | null }>();
  const recordKind = (k: MapKind, count: number, newest: string | null) => {
    const prev = byKind.get(k);
    if (!prev) byKind.set(k, { count, newest });
    else byKind.set(k, {
      count: prev.count + count,
      newest: !prev.newest ? newest : !newest ? prev.newest : (newest > prev.newest ? newest : prev.newest),
    });
  };
  const sources: OriginSource[] = [];
  const staleCutoff = Date.now() - DAYS_30_MS;
  const pushSource = (source: string, count: number, newest: string | null) => {
    if (!count) return;
    const stale = !newest || new Date(newest).getTime() < staleCutoff;
    sources.push({ source, count, newest, stale, since: stale ? newest : null });
  };

  for (const sk of EMBED_KINDS) {
    if (sk === "note") {
      const rows = rowsOf(await db.execute(dsql`
        select case when n.kind in ('decision', 'rule', 'handoff') then n.kind else 'note' end as kind,
          count(*) as c, max(e.d) as d
        from (select e.source_kind, e.source_ref, max(e.created_at) as d from embeddings e
          where ${scope(id)} and e.source_kind = 'note' group by e.source_kind, e.source_ref offset 0) e
        left join notes n on n.id = ${noteId}
        group by 1`));
      for (const r of rows) recordKind(r.kind as MapKind, Number(r.c), r.d ? iso(r.d) : null);
    } else if (sk === "session") {
      const rows = rowsOf(await db.execute(dsql`
        select e.source_ref as ref, max(e.created_at) as d, sn.title, sn.asked, sn.program
        from embeddings e left join session_names sn on sn.source_ref = e.source_ref
        where ${scope(id)} and e.source_kind = 'session'
        group by e.source_ref, sn.title, sn.asked, sn.program`));
      let newest: string | null = null;
      const byProg = new Map<string, { count: number; newest: string | null }>();
      for (const r of rows) {
        const at = r.d ? iso(r.d) : null;
        if (at && (!newest || at > newest)) newest = at;
        const real = r.title !== null || r.asked !== null;
        const prog = (real && r.program ? (r.program as string) : null) ?? programOf(r.ref as string);
        const cur = byProg.get(prog) ?? { count: 0, newest: null };
        cur.count++;
        if (at && (!cur.newest || at > cur.newest)) cur.newest = at;
        byProg.set(prog, cur);
      }
      if (rows.length) recordKind("session", rows.length, newest);
      for (const [prog, v] of [...byProg.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
        pushSource(`${prog} sessions`, v.count, v.newest);
      }
    } else {
      const r = await one(dsql`
        select count(*) as c, max(d) as d from (
          select source_ref, max(created_at) as d from embeddings e
          where ${scope(id)} and e.source_kind = ${sk}::source_kind group by source_ref) g`);
      const c = Number(r.c);
      const newest = r.d ? iso(r.d) : null;
      if (c) recordKind(sk, c, newest);
      pushSource(SOURCE_LABELS[sk], c, newest);
    }
  }
  if (id) {
    const t = await one(dsql`select count(*) as c, max(created_at) as d from tickets where project_id = ${id}`);
    const c = Number(t.c);
    if (c) recordKind("ticket", c, t.d ? iso(t.d) : null);
  }
  return {
    kinds: MAP_KINDS.filter((k) => byKind.has(k)).map((k) => ({ kind: k, ...byKind.get(k)! })),
    sources,
  };
}

export async function setLogQueryText(on: boolean): Promise<{ logQueryText: boolean }> {
  await setSetting("knowledge.logQueryText", on ? "true" : "false");
  return { logQueryText: on };
}

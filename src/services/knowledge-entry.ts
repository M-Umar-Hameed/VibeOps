import { sql as dsql } from "drizzle-orm";
import { db } from "../db/client.js";
import { NotFoundError, ValidationError } from "./errors.js";
import { getKnowledgeSource, rowsOf } from "./knowledge.js";
import { iso, MAP_KINDS, sessionTitle, UUID, type MapKind } from "./knowledge-map.js";

export type Near = { kind: MapKind; ref: string; title: string | null; projectId: string | null; project: string; score: number };
export type Entry = {
  kind: MapKind; ref: string; title: string | null; date: string; until: string | null;
  by: string | null; origin: "person" | "agent" | "session" | null; projectId: string | null; project: string;
  about:
    | { text: string; markdown: boolean }
    | { text: string; reason: string | null; domain: string | null; replaced: { date: string; by: string } | null }
    | { program: string; first: string | null; last: string | null }
    | { model: string; messages: number; first: string | null; last: string | null; chatId: string }
    | { status: string; priority: string; text: string; comments: { by: string; date: string; text: string }[]; runs: { status: string; stage: string; date: string }[] };
  holds: { pieces: number; words: number };
  use: { found: number; last: string | null };
  near: Near[];
};
export type Content = { pieces: { index: number; role: string | null; text: string; date: string }[]; next: number | null };

const TEXT_MAX = 20_000;
const PAGE = 20;
const MIN_NEAR = 0.5;
const MAIN = "Main brain";
const isNoteKind = (k: MapKind) => k === "note" || k === "decision" || k === "rule" || k === "handoff";
const embedKind = (k: MapKind) => (isNoteKind(k) ? "note" : k);
const markdownRef = (ref: string) => /\.(md|markdown|mdx)$/i.test(ref);
const one = async (q: ReturnType<typeof dsql>) => rowsOf(await db.execute(q))[0];

function checked(kind: string, ref: string): MapKind {
  if (!(MAP_KINDS as readonly string[]).includes(kind) || !ref) throw new ValidationError("kind and ref are needed");
  return kind as MapKind;
}

// Codex names its rollout files "rollout-<time>-<id>"; Claude Code uses the bare session id.
// The ref carries nothing else, so these are the only forms it can tell apart.
export function programOf(ref: string): string {
  const path = ref.replace(/\\/g, "/");
  if (ref.startsWith("claude-mem#")) return "claude-mem";
  if (/(^|\/)(brain|conversations)\//.test(path)) return "Antigravity";
  return /^rollout-/.test(path.split("/").pop()!) ? "Codex" : "Claude Code";
}

async function projectName(id: string | null): Promise<string> {
  if (!id) return MAIN;
  const r = await one(dsql`select name from projects where id = ${id}`);
  return r?.name ?? MAIN;
}

async function nearOf(kind: MapKind, ref: string): Promise<Near[]> {
  const ek = embedKind(kind);
  const own = await one(dsql`select embedding::text as v, dim from embeddings
    where source_kind = ${ek}::source_kind and source_ref = ${ref} and chunk_index = 0 and dim is not null limit 1`);
  if (!own) return [];
  const res = await db.transaction(async (tx) => {
    await tx.execute(dsql`set local hnsw.ef_search = 200`);
    await tx.execute(dsql`set local hnsw.iterative_scan = 'relaxed_order'`);
    return tx.execute(dsql`
      select source_kind::text as k, source_ref as ref, project_id, 1 - (embedding <=> ${own.v}::vector) as score
      from embeddings where dim = ${own.dim} order by embedding <=> ${own.v}::vector limit 30`);
  });
  const seen = new Set<string>();
  const found = rowsOf(res).filter((r) => {
    const key = `${r.k}:${r.ref}`;
    if (seen.has(key) || (r.k === ek && r.ref === ref) || (r.k === "session" && kind !== "session") || Number(r.score) < MIN_NEAR) return false;
    seen.add(key);
    return true;
  });
  if (!found.length) return [];
  const noteRefs = found.filter((r) => r.k === "note" && UUID.test(r.ref));
  const notes = new Map(noteRefs.length ? rowsOf(await db.execute(dsql`
    select id::text as id, kind, left(split_part(left(case when kind in ('decision', 'rule') then body else coalesce(nullif(title, ''), body) end, 300), E'\n', 1), 90) as title
    from notes where deleted_at is null and id in (${dsql.join(noteRefs.map((r) => dsql`${r.ref}::uuid`), dsql`, `)})`)).map((n) => [n.id, n]) : []);
  const chatRefs = found.filter((r) => r.k === "chat" && UUID.test(r.ref.slice(-36)));
  const chats = new Map(chatRefs.length ? rowsOf(await db.execute(dsql`
    select id::text as id, left(title, 90) as title from chat_sessions
    where id in (${dsql.join(chatRefs.map((r) => dsql`${r.ref.slice(-36)}::uuid`), dsql`, `)})`)).map((c) => [c.id, c]) : []);
  const projectIds = [...new Set(found.map((r) => r.project_id).filter(Boolean))];
  const projects = new Map(projectIds.length ? rowsOf(await db.execute(dsql`
    select id::text as id, name, key from projects where id in (${dsql.join(projectIds.map((p) => dsql`${p}::uuid`), dsql`, `)})`)).map((p) => [p.id, p]) : []);
  const out: Near[] = [];
  for (const r of found) {
    const p = r.project_id ? projects.get(r.project_id) : null;
    if (r.project_id && (!p || p.key.startsWith("replay-"))) continue;
    let k: MapKind = r.k, title: string | null = null;
    if (r.k === "note") {
      const n = notes.get(r.ref);
      if (!n) continue; // deleted
      k = n.kind === "decision" || n.kind === "rule" || n.kind === "handoff" ? n.kind : "note";
      title = n.title;
    } else if (r.k === "chat") {
      const c = chats.get(r.ref.slice(-36));
      if (!c) continue;
      title = c.title;
    }
    out.push({ kind: k, ref: r.ref, title, projectId: r.project_id ?? null, project: p?.name ?? MAIN, score: Number(r.score) });
    if (out.length === 5) break;
  }
  return out;
}

async function useOf(kind: MapKind, ref: string): Promise<Entry["use"]> {
  const r = await one(dsql`select count(*) as found, max(l.created_at) as last from knowledge_query_logs l
    where l.created_at > now() - interval '30 days' and exists (
      select 1 from jsonb_array_elements(coalesce(l.hits, '[]'::jsonb)) h where h->>'kind' = ${embedKind(kind)} and h->>'ref' = ${ref})`);
  return { found: Number(r.found), last: r.last ? iso(r.last) : null };
}

async function ticketEntry(ref: string): Promise<Entry> {
  if (!UUID.test(ref)) throw new NotFoundError("not found");
  const t = await one(dsql`select t.title, t.body, t.status::text as status, t.priority::text as priority, t.project_id, t.created_at, t.updated_at
    from tickets t where t.id = ${ref}`);
  if (!t) throw new NotFoundError("not found");
  const comments = rowsOf(await db.execute(dsql`select a.name, c.created_at, c.body from comments c join actors a on a.id = c.author_id
    where c.ticket_id = ${ref} order by c.created_at desc limit 5`));
  const runs = rowsOf(await db.execute(dsql`select status, stage, started_at from forge_runs where ticket_id = ${ref} order by started_at desc`));
  const words = t.body.trim() ? t.body.trim().split(/\s+/).length : 0;
  return {
    kind: "ticket", ref, title: t.title, date: iso(t.created_at), until: iso(t.updated_at), by: null, origin: null,
    projectId: t.project_id, project: await projectName(t.project_id),
    about: {
      status: t.status, priority: t.priority, text: t.body,
      comments: comments.map((c) => ({ by: c.name, date: iso(c.created_at), text: c.body })),
      runs: runs.map((r) => ({ status: r.status, stage: r.stage, date: iso(r.started_at) })),
    },
    holds: { pieces: 0, words }, use: await useOf("ticket", ref), near: [],
  };
}

export async function getEntry(kindParam: string, ref: string): Promise<Entry> {
  const kind = checked(kindParam, ref);
  if (kind === "ticket") return ticketEntry(ref);
  const ek = embedKind(kind);
  const stat = await one(dsql`
    select count(*) as pieces, min(created_at) as d, max(created_at) as u, (array_agg(project_id order by chunk_index))[1] as project_id,
      coalesce(sum(coalesce(array_length(regexp_split_to_array(btrim(content), '\s+'), 1), 0)), 0) as words
    from embeddings where source_kind = ${ek}::source_kind and source_ref = ${ref}`);
  if (!Number(stat.pieces)) throw new NotFoundError("not found"); // also keeps a ref outside the index from the disk
  const head = {
    kind, ref, date: iso(stat.d), until: iso(stat.u), by: null as string | null, origin: null as Entry["origin"],
    projectId: (stat.project_id ?? null) as string | null, project: await projectName(stat.project_id ?? null),
  };
  const holds = { pieces: Number(stat.pieces), words: Number(stat.words) };
  const tail = async () => ({ holds, use: await useOf(kind, ref), near: await nearOf(kind, ref) });
  let title: string | null = null;
  let about: Entry["about"];

  if (isNoteKind(kind)) {
    const n = UUID.test(ref) ? await one(dsql`select n.title, n.body, n.kind, n.domain, n.rationale, n.status, n.provenance, n.created_at, a.name
      from notes n join actors a on a.id = n.actor_id where n.id = ${ref} and n.deleted_at is null`) : null;
    const own = n && (n.kind === kind || (kind === "note" && !["decision", "rule", "handoff"].includes(n.kind)));
    if (!own) throw new NotFoundError("not found");
    title = (kind === "decision" || kind === "rule" ? "" : n.title) || n.body.split("\n")[0].slice(0, 200);
    Object.assign(head, { date: iso(n.created_at), by: n.name, origin: n.provenance === "owner" ? "person" : n.provenance === "auto" ? "session" : "agent" });
    if (kind === "decision" || kind === "rule") {
      let replaced: { date: string; by: string } | null = null;
      if (n.status === "superseded") {
        const e = await one(dsql`select e.at, a.name from events e join actors a on a.id = e.actor_id
          where e.note_id = ${ref} and e.action = 'note.superseded' order by e.at desc limit 1`);
        if (e) replaced = { date: iso(e.at), by: e.name };
      }
      about = { text: n.body, reason: n.rationale, domain: n.domain, replaced };
    } else about = { text: n.body, markdown: true };
  } else if (kind === "session") {
    const first = rowsOf(await db.execute(dsql`select left(content, 2000) as c from embeddings
      where source_kind = 'session' and source_ref = ${ref} and chunk_index <= 2 order by chunk_index`));
    const last = await one(dsql`select left(content, 2000) as c from embeddings
      where source_kind = 'session' and source_ref = ${ref} and btrim(content) <> '' order by chunk_index desc limit 1`);
    const n = await one(dsql`select title, asked, program, started_at, ended_at from session_names where source_ref = ${ref}`);
    // A row without a title and asked only records that the file is gone; it counts like no row.
    const named = n && (n.title !== null || n.asked !== null) ? n : null;
    const asked = named?.asked ?? sessionTitle(first.map((r) => r.c).join("\n"));
    title = named?.title ?? asked;
    if (named?.started_at) head.date = iso(named.started_at);
    if (named?.ended_at) head.until = iso(named.ended_at);
    head.origin = "session";
    about = { program: named?.program ?? programOf(ref), first: asked, last: last?.c ?? null };
  } else if (kind === "chat") {
    const id = ref.slice(-36);
    const c = UUID.test(id) ? await one(dsql`select title, model, project_id, created_at, updated_at from chat_sessions where id = ${id}`) : null;
    if (!c) throw new NotFoundError("not found");
    const m = await one(dsql`select count(*) as n, min(created_at) as a, max(created_at) as b from chat_messages where session_id = ${id}`);
    const first = await one(dsql`select left(body, 2000) as t from chat_messages where session_id = ${id} and role = 'user' order by created_at limit 1`);
    const last = await one(dsql`select left(body, 2000) as t from chat_messages where session_id = ${id} and role = 'assistant' order by created_at desc limit 1`);
    title = c.title;
    Object.assign(head, { date: iso(c.created_at), until: iso(c.updated_at) });
    about = { model: c.model, messages: Number(m.n), first: first?.t ?? null, last: last?.t ?? null, chatId: id };
  } else {
    // vault and repo: the same gate as the source viewer; the disk is only read for a ref that is in the index.
    let text = await getKnowledgeSource(kind, ref);
    if (text.startsWith("Error:")) {
      text = rowsOf(await db.execute(dsql`select string_agg(c, E'\n\n') as t from (select left(content, ${TEXT_MAX}) as c from embeddings
        where source_kind = ${ek}::source_kind and source_ref = ${ref} order by chunk_index limit ${PAGE}) p`))[0]?.t ?? "";
    }
    about = { text: text.slice(0, TEXT_MAX), markdown: markdownRef(ref) };
  }
  return { ...head, title, about, ...(await tail()) };
}

export async function getEntryContent(kindParam: string, ref: string, from: number): Promise<Content> {
  const kind = checked(kindParam, ref);
  if (kind === "ticket") return { pieces: [], next: null };
  const rows = rowsOf(await db.execute(dsql`select chunk_index, content, created_at from embeddings
    where source_kind = ${embedKind(kind)}::source_kind and source_ref = ${ref} and chunk_index >= ${from}
    order by chunk_index limit ${PAGE + 1}`));
  if (!rows.length && from === 0) throw new NotFoundError("not found");
  const role = (text: string) => (kind === "chat" || kind === "session" ? /^(user|assistant)(?=:)/i.exec(text)?.[1].toLowerCase() ?? null : null);
  return {
    pieces: rows.slice(0, PAGE).map((r) => ({ index: Number(r.chunk_index), role: role(r.content), text: r.content, date: iso(r.created_at) })),
    next: rows.length > PAGE ? Number(rows[PAGE].chunk_index) : null,
  };
}

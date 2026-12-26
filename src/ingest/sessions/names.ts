import { inArray, sql as dsql } from "drizzle-orm";
import { db } from "../../db/client.js";
import { sessionNames } from "../../db/schema.js";
import { redactSecrets } from "../../forge/redact.js";
import { rowsOf } from "../../services/knowledge.js";
import type { SessionNamed, SessionSource } from "./source.js";

export const NAMES_PER_SWEEP = 200;

// Every indexed session without a row, newest first, and those whose stored name is only the first question.
async function refsToName(): Promise<{ fresh: string[]; onlyAsked: string[]; sizes: Map<string, number | null> }> {
  const fresh = rowsOf(await db.execute(dsql`
    select e.source_ref from embeddings e left join session_names sn on sn.source_ref = e.source_ref
    where e.source_kind = 'session' and sn.source_ref is null
    group by e.source_ref order by max(e.created_at) desc`));
  const onlyAsked = rowsOf(await db.execute(dsql`
    select sn.source_ref, sn.size from session_names sn
    where sn.title is not distinct from sn.asked and sn.asked is not null`));
  const sizes = new Map<string, number | null>(
    onlyAsked.map((r) => [String(r.source_ref), r.size === null || r.size === undefined ? null : Number(r.size)]),
  );
  return { fresh: fresh.map((r) => String(r.source_ref)), onlyAsked: onlyAsked.map((r) => String(r.source_ref)), sizes };
}

const clean = (s: string | null) => (s === null ? null : redactSecrets(s));
const same = (a: Date | null, b: Date | null) => (a?.getTime() ?? null) === (b?.getTime() ?? null);

// Writes only what differs from the stored rows; secrets are taken out before anything is stored.
export async function saveNames(found: Map<string, SessionNamed>): Promise<number> {
  if (!found.size) return 0;
  const old = new Map((await db.select().from(sessionNames).where(inArray(sessionNames.sourceRef, [...found.keys()]))).map((r) => [r.sourceRef, r]));
  let written = 0;
  for (const [sourceRef, n] of found) {
    const o = old.get(sourceRef);
    // A name that is only the first question stays until the file has grown: a longer transcript can hold the real title.
    if (o && o.title === o.asked && n.asked !== null && n.title !== null && n.title === n.asked && n.size !== null && n.size <= (o.size ?? 0)) continue;
    const row = { sourceRef, program: n.program, title: clean(n.title), asked: clean(n.asked), startedAt: n.startedAt, endedAt: n.endedAt, messages: n.messages, size: n.size };
    if (o && o.program === row.program && o.title === row.title && o.asked === row.asked && same(o.startedAt, row.startedAt)
      && same(o.endedAt, row.endedAt) && o.messages === row.messages && o.size === row.size) continue;
    await db.insert(sessionNames).values(row).onConflictDoUpdate({ target: sessionNames.sourceRef, set: row });
    written++;
  }
  return written;
}

async function namesFrom(sources: SessionSource[], refs: Set<string>, sizes?: ReadonlyMap<string, number | null>): Promise<Map<string, SessionNamed>> {
  const found = new Map<string, SessionNamed>();
  for (const src of sources) for (const [ref, n] of (await src.namesFor?.(refs, sizes)) ?? []) found.set(ref, n);
  return found;
}

// No embedding: names are read from the files again, so sessions indexed before names existed get theirs at the next sync.
// The 200 count sessions whose file is there; a ref whose file is gone gets an empty row, so that no later sweep looks for it.
export async function sweepNames(sources: SessionSource[]): Promise<void> {
  const { fresh, onlyAsked, sizes } = await refsToName();
  for (let named = 0, at = 0; at < fresh.length && named < NAMES_PER_SWEEP;) {
    const page = fresh.slice(at, at + NAMES_PER_SWEEP - named);
    at += page.length;
    const found = await namesFrom(sources, new Set(page));
    named += found.size;
    await saveNames(found);
    const gone = page.filter((ref) => !found.has(ref));
    if (gone.length) await db.insert(sessionNames).values(gone.map((sourceRef) => ({ sourceRef, size: 0 }))).onConflictDoNothing();
  }
  if (onlyAsked.length) await saveNames(await namesFrom(sources, new Set(onlyAsked), sizes));
}

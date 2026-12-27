import { and, desc, eq, inArray, isNull, ne, or, gte, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { notes, projects, type Note } from "../db/schema.js";
import { identifiers, MIN_SCORE, searchKnowledge, STOP_WORDS, titled } from "./knowledge.js";
import { relatives } from "./projects.js";
import { getEmbedder, type Embedder } from "../knowledge/embedder.js";
import { fenceUntrusted, UNTRUSTED_CLAUSE } from "../relay/prompts.js";

// Speak-first memory (spec 2026-08-22-memory-design). Rules fire by exact
// domain match, never similarity; a project-scoped rule fires in its own
// project whatever its domain, unless opts.domains is explicit. Knowledge comes
// from the embedding index, decisions from there and by shared words. One block, fenced as untrusted by every caller.

export type KnowledgeHit = Awaited<ReturnType<typeof searchKnowledge>>[number];
export type Recall = { rules: Note[]; rulesLeftOut: number; decisions: Note[]; knowledge: KnowledgeHit[]; domains: string[] };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_RULES = 10;
const MAX_DECISIONS = 5;
const MAX_KNOWLEDGE = 5;
const MAX_CHATS = 2; // of them
export const RECALL_MAX_CHARS = 2400;
export const RECALL_MIN_SCORE = 0.44;
// A text that only shares a name with the question ("GitHub") helps from here on: on ten real questions what helped had 0.37 and more, the rest 0.32 and less.
export const NAMED_MIN_SCORE = 0.35;
const SMALL_TALK = new Set(["ok", "okay", "thanks", "please", "go", "continue", "yes", "sure", "done", "next", "now", "say", "only"]);

// Languages written without spaces: a whole question is one "word" there.
const NO_SPACES = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/gu;

// "ok" and "go on" ask for nothing that is stored; a name out of the code or two words with a meaning do.
export function asksForSomething(q: string): boolean {
  return identifiers(q).length > 0 || (q.match(NO_SPACES)?.length ?? 0) >= 4 || meaningWords(q).length >= 2;
}

export function meaningWords(q: string): string[] {
  return (q.match(/[\p{L}\p{N}]+/gu) ?? [])
    .map((w) => w.toLowerCase())
    .filter((w) => w.length >= 3 && !STOP_WORDS.has(w) && !SMALL_TALK.has(w));
}

// Twin of projects.ts's kebab() — not imported to avoid dragging the db
// into recall.ts for one string helper.
function kebab(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

// The project name is a domain by default so project-scoped rules with a
// matching domain fire without anyone tagging the prompt; #tokens opt in more.
// Multi-word names ("Payments App") also emit a kebab slug, since no
// one-word rule domain would ever match the raw lowercased phrase.
export function domainsFor(query: string, projectName?: string | null): string[] {
  const out: string[] = [];
  if (projectName) {
    const raw = projectName.trim().toLowerCase();
    out.push(raw);
    const slug = kebab(projectName);
    if (slug && slug !== raw) out.push(slug);
  }
  for (const m of query.matchAll(/#([a-z0-9][a-z0-9_-]*)/gi)) {
    const d = m[1].toLowerCase();
    if (!out.includes(d)) out.push(d);
  }
  return out;
}

async function projectName(projectId?: string | null): Promise<string | null> {
  if (!projectId) return null;
  const [p] = await db.select({ name: projects.name }).from(projects).where(eq(projects.id, projectId)).limit(1);
  return p?.name ?? null;
}

// What a reader of this project may get: active, not deleted, its own, its working copies' and global notes; an automatic one only when sure.
export function memoryWhere(projectId?: string | null) {
  return and(
    eq(notes.status, "active"),
    or(eq(notes.source, "manual"), and(eq(notes.source, "auto"), gte(notes.confidence, 0.7))),
    isNull(notes.deletedAt),
    projectId
      ? or(eq(notes.scope, "global"), and(eq(notes.scope, "project"), inArray(notes.refId, relatives(projectId))))
      : eq(notes.scope, "global"),
  );
}

// Every rule of the owner, then the newest MAX_RULES of the others: what agents save must not push out the owner's.
export async function rulesFor(
  query: string,
  opts: { projectId?: string | null; domains?: string[] } = {},
): Promise<{ rules: Note[]; rulesLeftOut: number; domains: string[] }> {
  const domains = opts.domains ?? domainsFor(query, await projectName(opts.projectId));
  const domainMatch = domains.length ? or(isNull(notes.domain), inArray(notes.domain, domains)) : isNull(notes.domain);
  // Project rules fire in their own project whatever their domain, unless the caller passed explicit domains.
  const ownProject = opts.projectId && opts.domains === undefined
    ? and(eq(notes.scope, "project"), inArray(notes.refId, relatives(opts.projectId)))
    : undefined;
  const fires = and(eq(notes.kind, "rule"), memoryWhere(opts.projectId), ownProject ? or(ownProject, domainMatch) : domainMatch);
  const notOwner = and(fires, or(isNull(notes.provenance), ne(notes.provenance, "owner")));
  const owners = await db.select().from(notes).where(and(fires, eq(notes.provenance, "owner"))).orderBy(desc(notes.createdAt));
  const others = await db.select().from(notes).where(notOwner).orderBy(desc(notes.createdAt)).limit(MAX_RULES);
  const [{ n }] = await db.select({ n: sql<number>`count(*)::int` }).from(notes).where(notOwner);
  return { rules: [...owners, ...others], rulesLeftOut: n - others.length, domains };
}

// Decisions that share telling words with the question. Vectors miss some that a person sees at once: "throw an error with a clear
// text" is far from "errors are ShopError from src/errors.js". Among few decisions one shared word is enough, it costs a few lines;
// among many the shared words together must tell as much as 1.75 words that no other decision has. A small project beside many
// global decisions counts as small for its own ones only. Measured on real data: all 6 needed decisions of 6 tasks, and no
// global one that has nothing to do with the question.
const SMALL_PROJECT = 40;
const TELLING_WORDS = 1.75;
const WORD_POOL = 500;
async function decisionsByWords(query: string, projectId?: string | null): Promise<Note[]> {
  const words = [...new Set(meaningWords(query))].filter((w) => w.length > 3);
  if (!words.length) return [];
  // Cut in the database: the embedded one breaks on an answer of more than 16 MB.
  const rows = await db
    .select({ id: notes.id, scope: notes.scope, text: sql<string>`left(concat_ws(' ', ${notes.title}, ${notes.body}, ${notes.rationale}), 2000)` })
    .from(notes).where(and(eq(notes.kind, "decision"), memoryWhere(projectId)))
    .orderBy(desc(notes.createdAt)).limit(WORD_POOL);
  const texts = rows.map((r) => new Set(meaningWords(r.text)));
  const tells = new Map(words.map((w) => [w, Math.log(rows.length / (texts.filter((t) => t.has(w)).length || 1))]));
  const few = rows.length <= SMALL_PROJECT, fewOwn = rows.filter((r) => r.scope !== "global").length <= SMALL_PROJECT;
  const least = (scope: string) => (few || (fewOwn && scope !== "global") ? 0 : TELLING_WORDS * Math.log(rows.length));
  const ids = rows
    .map((r, i) => ({ id: r.id, scope: r.scope, shared: words.filter((w) => texts[i].has(w)) }))
    .filter((r) => r.shared.length)
    .map((r) => ({ id: r.id, scope: r.scope, score: r.shared.reduce((s, w) => s + tells.get(w)!, 0) }))
    .filter((r) => r.score >= least(r.scope))
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_DECISIONS)
    .map((r) => r.id);
  if (!ids.length) return [];
  const found = new Map((await db.select().from(notes).where(inArray(notes.id, ids))).map((n) => [n.id, n]));
  return ids.flatMap((id) => found.get(id) ?? []);
}

// One list from two rankings: what stands high in both comes first.
function joinRanks(...lists: Note[][]): Note[] {
  const points = new Map<string, { note: Note; sum: number }>();
  for (const list of lists) {
    list.forEach((note, i) => {
      const p = points.get(note.id) ?? { note, sum: 0 };
      p.sum += 1 / (60 + i);
      points.set(note.id, p);
    });
  }
  return [...points.values()].sort((a, b) => b.sum - a.sum).map((p) => p.note);
}

export async function recall(
  query: string,
  opts: { projectId?: string | null; domains?: string[]; limit?: number; runId?: string; excludeChat?: string; waitMs?: number } = {},
  embedder: Embedder = getEmbedder(),
): Promise<Recall> {
  const { rules, rulesLeftOut, domains } = await rulesFor(query, opts);
  if (!asksForSomething(query)) return { rules, rulesLeftOut, decisions: [], knowledge: [], domains };

  const found = await searchKnowledge(query, { limit: opts.limit ?? 20, projectId: opts.projectId ?? undefined, caller: "recall", waitMs: opts.waitMs, minScore: MIN_SCORE, runId: opts.runId }, embedder);
  const named = identifiers(query).length > 0;
  const hits = opts.excludeChat
    ? found.filter((h) => h.sourceKind !== "chat" || !h.sourceRef.endsWith(opts.excludeChat!))
    : found;
  // Note-kind hits may carry non-uuid refs (other indexers use "note" with
  // their own ref scheme); only real note ids can be joined back to notes.
  const noteIds = hits.filter((h) => h.sourceKind === "note" && UUID_RE.test(h.sourceRef)).map((h) => h.sourceRef);
  const typed = noteIds.length
    ? await db.select().from(notes).where(and(inArray(notes.id, noteIds), isNull(notes.deletedAt)))
    : [];
  const byId = new Map(typed.map((n) => [n.id, n]));
  const eligible = hits.filter((h) => {
    const n = h.sourceKind === "note" ? byId.get(h.sourceRef) : undefined;
    if (n?.kind === "rule") return false;
    // A captured decision has to fit clearly; one written on purpose may be further away.
    const decision = n?.kind === "decision" && n.source !== "auto";
    return h.score >= (decision ? MIN_SCORE : RECALL_MIN_SCORE)
      || (!!h.exact && named && (decision || !!found.wordsOnly || h.score >= NAMED_MIN_SCORE));
  });
  const { decisions, knowledge } = partitionHits(eligible, byId);
  const byWords = await decisionsByWords(query, opts.projectId);
  // Written on purpose first: the cut to MAX_DECISIONS must not fall on them.
  const ranked = joinRanks(decisions, byWords);
  const decided = [...ranked.filter((n) => n.source !== "auto"), ...ranked.filter((n) => n.source === "auto")];
  return { rules, rulesLeftOut, decisions: decided.slice(0, MAX_DECISIONS), knowledge, domains };
}

// The question a piece of a chat begins with; a later piece of an answer has none.
const askedIn = (h: KnowledgeHit) => /^user: ([\s\S]*?)(?:\n\nassistant: |$)/.exec(h.content)?.[1].trim();

// A task that was tried in five chats is no fivefold proof, and the wrong tries lead the next one: each chat speaks once, with the
// piece that holds its question; of the same question (or the same title, for a piece without one) only the newest chat speaks;
// and all chats together leave room for notes and documents.
function fewChats(hits: KnowledgeHit[]): KnowledgeHit[] {
  const chats = new Map<string, KnowledgeHit>();
  for (const h of hits) {
    if (h.sourceKind !== "chat") continue;
    const other = chats.get(h.sourceRef);
    if (!other || (!askedIn(other) && askedIn(h))) chats.set(h.sourceRef, h);
  }
  const told = new Set<string>();
  const newest = new Set([...chats.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).filter((h) => {
    const names = [h.title, askedIn(h)].filter((s): s is string => !!s);
    const again = names.some((n) => told.has(n));
    for (const n of names) told.add(n);
    return !again;
  }));
  const kept = new Set(hits.filter((h) => newest.has(h)).slice(0, MAX_CHATS));
  return hits.filter((h) => h.sourceKind !== "chat" || kept.has(h));
}

// A note that was chunked into multiple embeddings can surface as several
// hits sharing one sourceRef; dedupe on note id so a chunked decision is
// never pushed twice. Pure and exported so the dedup is testable without a
// live embedder.
export function partitionHits(
  hits: KnowledgeHit[],
  byId: Map<string, Note>,
): { decisions: Note[]; knowledge: KnowledgeHit[] } {
  const decisions: Note[] = [];
  const knowledge: KnowledgeHit[] = [];
  const seenDecisionIds = new Set<string>();
  for (const h of fewChats(hits)) {
    const n = h.sourceKind === "note" ? byId.get(h.sourceRef) : undefined;
    if (n && n.status && n.status !== "active") continue;
    if (n?.kind === "decision") {
      if (seenDecisionIds.has(h.sourceRef)) continue;
      seenDecisionIds.add(h.sourceRef);
      decisions.push(n);
      continue;
    }
    if (n?.kind === "rule") continue; // rules fire by domain above, never by similarity
    if (knowledge.length < MAX_KNOWLEDGE) knowledge.push(h);
  }
  return { decisions, knowledge };
}

export const leftOutLine = (n: number) => `- (${n} more rules saved by agents are not shown; list_notes shows them)`;

export function line(prefix: string, body: string): string {
  return `- [${prefix}] ${body.replace(/\r?\n/g, " ").trim()}`;
}

const provenanceTag = (n: Note) => (n.provenance === "owner" || n.provenance === "auto") ? ` (${n.provenance})` : "";
const ruleLine = (n: Note) => line(n.domain ?? "global", n.body) + provenanceTag(n);

// Every rule in force for a project, as the lines of a block: a rule that does not fire for one message still holds.
export async function rulesInForce(projectId?: string | null): Promise<Set<string>> {
  const rows = await db.select().from(notes).where(and(eq(notes.kind, "rule"), memoryWhere(projectId)));
  return new Set(rows.map(ruleLine));
}

// The rules that recall gives are never cut here; knowledge is cut first, then decisions, until the block
// fits. A truncated rule would be a wrong rule: once knowledge and decisions
// are both exhausted, an over-long rules section is returned whole, uncut,
// even past maxChars. Rules and decisions carry an optional (owner) or (auto)
// provenance tag.
export function formatRecall(r: Recall, maxChars = RECALL_MAX_CHARS): string {
  if (!r.rules.length && !r.decisions.length && !r.knowledge.length) return "";
  const head = `Memory (rules fire for: ${r.domains.length ? r.domains.join(", ") : "global only"}): evidence from prior work, verify against live state before acting;`;
  const rules = r.rules.map(ruleLine);
  if (r.rulesLeftOut > 0) rules.push(leftOutLine(r.rulesLeftOut));
  const decisions = r.decisions.map((n) => line(n.domain ?? n.scope, n.rationale ? `${n.body}. Rationale: ${n.rationale}` : n.body) + provenanceTag(n));
  const knowledge = r.knowledge.map((h) => line(`${h.sourceKind} ${h.exact ? "exact" : h.score.toFixed(2)} ${h.createdAt.slice(0, 10)}`, titled(h).slice(0, 400)));
  const render = (d: string[], k: string[]) => [
    head,
    rules.length ? ["Rules:", ...rules].join("\n") : "",
    d.length ? ["Decisions:", ...d].join("\n") : "",
    k.length ? ["Knowledge:", ...k].join("\n") : "",
  ].filter(Boolean).join("\n");
  let d = decisions, k = knowledge;
  let out = render(d, k);
  while (out.length > maxChars && k.length) { k = k.slice(0, -1); out = render(d, k); }
  while (out.length > maxChars && d.length) { d = d.slice(0, -1); out = render(d, k); }
  if (out === head) return ""; // the cap dropped every section: no bare header
  return out;
}

export const START_MAX_CHARS = 4000;

export async function newestDecisions(projectId?: string | null): Promise<Note[]> {
  return db.select().from(notes).where(and(eq(notes.kind, "decision"), memoryWhere(projectId)))
    .orderBy(desc(notes.createdAt)).limit(MAX_DECISIONS);
}

// What a session gets before its first prompt: the handoff, the rules and the newest decisions. Cut by whole lines:
// decisions first, then the handoff, rules last. lead is the handoff, fenced by the caller.
export function startBlock(
  p: { lead: string; rules: Note[]; rulesLeftOut: number; decisions: Note[] },
  maxChars = START_MAX_CHARS,
): string {
  const tag = (n: Note) => (n.provenance === "owner" || n.provenance === "auto") ? ` (${n.provenance})` : "";
  const rules = p.rules.map((n) => line(n.domain ?? "global", n.body) + tag(n));
  const decisions = p.decisions.map((n) =>
    line(n.domain ?? "global", `${n.title ? `${n.title}: ` : ""}${n.body.slice(0, 300)}`) + tag(n));
  let lead = p.lead, cut = 0;
  const render = () => {
    const r = [...rules];
    if (p.rulesLeftOut > 0) r.push(leftOutLine(p.rulesLeftOut));
    if (cut) r.push(`- (${cut} rules did not fit; list_notes shows them)`);
    const body = [
      r.length ? ["Rules:", ...r].join("\n") : "",
      decisions.length ? ["Decisions:", ...decisions].join("\n") : "",
    ].filter(Boolean).join("\n");
    const memory = body ? `${fenceUntrusted("memory", body)}\n` : "";
    return lead || memory ? `${lead}${memory}${UNTRUSTED_CLAUSE}` : "";
  };
  let out = render();
  while (out.length > maxChars && (decisions.length || lead || rules.length)) {
    if (decisions.length) decisions.pop();
    else if (lead) lead = "";
    else { rules.pop(); cut++; }
    out = render();
  }
  return out;
}

export async function recallBlock(
  query: string,
  opts: { projectId?: string | null; domains?: string[]; limit?: number; maxChars?: number; runId?: string; excludeChat?: string; waitMs?: number } = {},
  embedder: Embedder = getEmbedder(),
): Promise<string> {
  return formatRecall(await recall(query, opts, embedder), opts.maxChars);
}

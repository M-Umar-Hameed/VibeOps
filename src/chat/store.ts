import { and, eq, asc, desc, ne, gte, lt, inArray, isNull, isNotNull, like, notExists, or, ilike, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { db } from "../db/client.js";
import { chatSessions, chatMessages, chatQuestions, chatSchedules, projects, settings, type ChatSession, type ChatMessage, type ChatQuestion, type ChatFreedom, type ChatQuestionStatus, type ChatAlways, type ForeignRead, type Meta, type QuestionDetail } from "../db/schema.js";
import { noZeroBytes } from "../services/knowledge.js";
import { deleteSetting, getSetting, setSetting } from "../services/settings.js";
import { endLeftOver } from "../runtime/proc-start.js";
import { errorReason } from "../services/errors.js";
import { emitEvent } from "../api/events.js";
import { forgetLoop } from "./loop-memory.js";

export const FREEDOM_LEVELS: readonly ChatFreedom[] = ["read", "ask", "edit", "free"];
export const isFreedom = (v: unknown): v is ChatFreedom => typeof v === "string" && (FREEDOM_LEVELS as readonly string[]).includes(v);
export const lowerFreedom = (a: ChatFreedom, b: ChatFreedom): ChatFreedom =>
  FREEDOM_LEVELS.indexOf(a) <= FREEDOM_LEVELS.indexOf(b) ? a : b;

const turnCaps = new Map<string, ChatFreedom>();
export const setCap = (sessionId: string, level: ChatFreedom): void => { turnCaps.set(sessionId, level); };
export const clearCap = (sessionId: string): void => { turnCaps.delete(sessionId); };

const FREEDOM_KEY = "chat.freedom.";

export async function rememberedFreedom(projectId: string | null | undefined): Promise<ChatFreedom> {
  if (!projectId) return "read";
  const saved = await getSetting(`${FREEDOM_KEY}${projectId}`);
  return isFreedom(saved) ? saved : "ask";
}

// Where a chat stands in the knowledge index.
export const chatRef = (projectId: string | null, id: string) => (projectId ? `${projectId}:${id}` : id);

export async function createSession(title?: string, model = "sonnet", projectId?: string | null, chosenFreedom?: ChatFreedom): Promise<ChatSession> {
  const now = new Date(); // milliseconds, so updatedAt works as a list cursor
  const pid = projectId ?? null;
  const freedom = chosenFreedom ?? await rememberedFreedom(pid);
  const [row] = await db.insert(chatSessions).values({
    title: title ?? "New chat",
    model,
    projectId: pid,
    freedom,
    createdAt: now,
    updatedAt: now,
  }).returning();
  if (row && chosenFreedom !== undefined && pid) {
    await setSetting(`${FREEDOM_KEY}${pid}`, chosenFreedom);
  }
  return row;
}

export type ListedSession = ChatSession & { last: "user" | "assistant" | null; openQuestion: boolean; needsYou: boolean };

export async function listSessions(opts: { q?: string; limit?: number; before?: Date; projectId?: string } = {}): Promise<ListedSession[]> {
  const conds: (SQL | undefined)[] = [];
  if (opts.before) conds.push(lt(chatSessions.updatedAt, opts.before));
  if (opts.projectId) conds.push(or(eq(chatSessions.projectId, opts.projectId), isNull(chatSessions.projectId)));
  if (opts.q && opts.q.length >= 2) {
    const like = `%${opts.q.replace(/[\\%_]/g, "\\$&")}%`;
    conds.push(or(
      ilike(chatSessions.title, like),
      sql`exists (select 1 from chat_messages m where m.session_id = ${chatSessions.id} and m.body ilike ${like})`,
    ));
  }
  const query = db.select({
    session: chatSessions,
    last: sql<ListedSession["last"]>`(select m.role from chat_messages m where m.session_id = chat_sessions.id order by m.created_at desc limit 1)`,
    openQuestion: sql<boolean>`exists (select 1 from chat_questions q where q.session_id = chat_sessions.id and q.status = 'open')`,
    needsYou: sql<boolean>`(
      exists (select 1 from chat_messages m where m.session_id = chat_sessions.id and m.meta @> '{"proposals":[{"state":"open"}]}'::jsonb)
      or exists (
        select 1 from chat_messages m
        join tickets t on t.id::text = m.meta->'build'->>'ticketId'
        where m.session_id = chat_sessions.id and m.meta->'build'->>'status' = 'passed' and t.status = 'review'
      )
    )`,
  }).from(chatSessions).where(and(...conds)).orderBy(desc(chatSessions.updatedAt), desc(chatSessions.id)).$dynamic();
  const rows = await (opts.limit ? query.limit(opts.limit) : query);
  return rows.map((r) => ({ ...r.session, last: r.last, openQuestion: Boolean(r.openQuestion), needsYou: Boolean(r.needsYou) }));
}

// chatSessions.id is a uuid column, so a non-uuid path param (a stray or hand-typed
// id) made the query throw "invalid input syntax for type uuid" and every route
// that guards on getSession returned 500 instead of 404. Treat a malformed id as
// "no such session" here, once, so every caller gets the clean not-found path.
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function getSession(id: string): Promise<ChatSession | undefined> {
  if (!UUID_RE.test(id)) return undefined;
  const [row] = await db.select().from(chatSessions).where(eq(chatSessions.id, id)).limit(1);
  if (!row) return undefined;
  const cap = turnCaps.get(id);
  return cap ? { ...row, freedom: lowerFreedom(row.freedom, cap) } : row;
}

export async function chatExists(id: string): Promise<boolean> {
  return !!(await getSession(id));
}

export async function chatIdPrefixExists(prefix: string): Promise<boolean> {
  if (!/^[0-9a-f-]{1,36}$/i.test(prefix)) return false;
  const [row] = await db.select({ id: chatSessions.id }).from(chatSessions)
    .where(sql`${chatSessions.id}::text like ${`${prefix.toLowerCase()}%`}`).limit(1);
  return !!row;
}

export async function projectExists(id: string): Promise<boolean> {
  if (!UUID_RE.test(id)) return false;
  const [row] = await db.select({ id: projects.id }).from(projects).where(eq(projects.id, id)).limit(1);
  return !!row;
}

export async function getMessage(id: string): Promise<ChatMessage | undefined> {
  if (!UUID_RE.test(id)) return undefined;
  const [row] = await db.select().from(chatMessages).where(eq(chatMessages.id, id)).limit(1);
  return row;
}

// Rows can be large and PGlite breaks on a result of ~16 MiB (see page-all.ts), so bodies are read a few at a time.
const ROW_BATCH = 10;
const olderOrSame = (id: string, op: "<" | ">=") =>
  sql`(${chatMessages.createdAt}, ${chatMessages.id}) ${sql.raw(op)} (select created_at, id from chat_messages where id = ${id}::uuid)`;

async function readMessages(ids: string[]): Promise<ChatMessage[]> {
  const rows: ChatMessage[] = [];
  for (let i = 0; i < ids.length; i += ROW_BATCH) {
    rows.push(...await db.select().from(chatMessages).where(inArray(chatMessages.id, ids.slice(i, i + ROW_BATCH)))
      .orderBy(asc(chatMessages.createdAt), asc(chatMessages.id)));
  }
  return rows;
}

export async function getMessagePage(sessionId: string, limit?: number, before?: string): Promise<{ messages: ChatMessage[]; more: boolean }> {
  const query = db.select({ id: chatMessages.id }).from(chatMessages)
    .where(and(eq(chatMessages.sessionId, sessionId), before ? olderOrSame(before, "<") : undefined))
    .orderBy(desc(chatMessages.createdAt), desc(chatMessages.id)).$dynamic();
  const newest = await (limit ? query.limit(limit + 1) : query);
  const more = !!limit && newest.length > limit;
  return { messages: await readMessages(newest.slice(0, limit ?? newest.length).map((r) => r.id).reverse()), more };
}

export async function getMessages(sessionId: string): Promise<ChatMessage[]> {
  return (await getMessagePage(sessionId)).messages;
}

// Sessions holding a ticket proposal for this ticket that started a Forge build.
export async function findBuildSessions(ticketId: string): Promise<string[]> {
  const rows = await db.select({ sessionId: chatMessages.sessionId, meta: chatMessages.meta })
    .from(chatMessages)
    .where(sql`${chatMessages.meta}->'proposals' @> ${JSON.stringify([{ ref: ticketId }])}::jsonb`);
  const sessions = new Set<string>();
  for (const r of rows) {
    if (r.meta?.proposals?.some((p) => p.ref === ticketId && typeof p.runId === "string" && p.runId.length > 0)) {
      sessions.add(r.sessionId);
    }
  }
  return [...sessions];
}

export async function hasBuildMessage(sessionId: string, runId: string): Promise<boolean> {
  const [row] = await db.select({ id: chatMessages.id }).from(chatMessages)
    .where(and(eq(chatMessages.sessionId, sessionId), sql`${chatMessages.meta}->'build'->>'runId' = ${runId}`))
    .limit(1);
  return !!row;
}

// Neither text nor jsonb can hold a zero byte.
const clean = <T>(v: T): T => JSON.parse(JSON.stringify(v), (_key, x) => (typeof x === "string" ? noZeroBytes(x) : x));

const touch = (sessionId: string) =>
  db.update(chatSessions).set({ updatedAt: new Date() }).where(eq(chatSessions.id, sessionId));

export async function appendMessage(m: {
  sessionId: string;
  role: string;
  body: string;
  toolCalls?: ChatMessage["toolCalls"];
  meta?: Meta;
}): Promise<ChatMessage> {
  const [row] = await db.insert(chatMessages).values({
    sessionId: m.sessionId,
    role: m.role,
    body: noZeroBytes(m.body),
    toolCalls: m.toolCalls ? clean(m.toolCalls) : null,
    meta: m.meta ? clean(m.meta) : null,
    // Two messages of one millisecond would stand in random order, an answer above its question.
    createdAt: sql`greatest(now(), (select max(${chatMessages.createdAt}) + interval '1 millisecond' from ${chatMessages} where ${chatMessages.sessionId} = ${m.sessionId}))`,
  }).returning();
  await touch(m.sessionId);
  return row;
}

export async function updateMessage(id: string, patch: { body?: string; meta?: Meta; toolCalls?: ChatMessage["toolCalls"] }): Promise<void> {
  const [row] = await db.update(chatMessages).set({
    ...(patch.body !== undefined ? { body: noZeroBytes(patch.body) } : {}),
    ...(patch.meta ? { meta: clean(patch.meta) } : {}),
    ...(patch.toolCalls ? { toolCalls: clean(patch.toolCalls) } : {}),
  }).where(eq(chatMessages.id, id)).returning({ sessionId: chatMessages.sessionId });
  if (row) await touch(row.sessionId);
}

// Edit and resend: this message and every later one go.
export async function deleteFrom(sessionId: string, messageId: string): Promise<void> {
  forgetLoop(sessionId);
  await db.delete(chatMessages).where(and(eq(chatMessages.sessionId, sessionId), olderOrSame(messageId, ">=")));
}

export async function updateSessionRuntime(
  id: string,
  patch: { sdkSessionId?: string | null; model?: string; title?: string; projectId?: string | null; freedom?: ChatFreedom }
): Promise<ChatSession | undefined> {
  const existing = (patch.freedom !== undefined || patch.projectId !== undefined) ? await getSession(id) : undefined;
  const targetProject = patch.projectId !== undefined ? patch.projectId : existing?.projectId ?? null;
  let freedom = patch.freedom;
  if (freedom === undefined && existing && patch.projectId !== undefined && patch.projectId !== existing.projectId) {
    freedom = lowerFreedom(existing.freedom, await rememberedFreedom(patch.projectId));
  }
  const updates = Object.fromEntries(Object.entries({ ...patch, freedom }).filter(([, v]) => v !== undefined));
  if (Object.keys(updates).length === 0) return getSession(id);
  const [row] = await db.update(chatSessions).set(updates).where(eq(chatSessions.id, id)).returning();
  if (row && patch.freedom !== undefined && targetProject) {
    await setSetting(`${FREEDOM_KEY}${targetProject}`, patch.freedom);
  }
  if (patch.sdkSessionId === null) {
    await deleteSetting(`${PROGRAM_GROUP_KEY}${id}`).catch(() => {});
  }
  return row;
}

export async function deleteSession(id: string): Promise<void> {
  forgetLoop(id);
  await db.transaction(async (tx) => {
    await tx.delete(chatSchedules).where(eq(chatSchedules.sessionId, id));
    await tx.delete(chatQuestions).where(eq(chatQuestions.sessionId, id));
    await tx.delete(chatMessages).where(eq(chatMessages.sessionId, id));
    await tx.delete(chatSessions).where(eq(chatSessions.id, id));
  });
  await deleteSetting(`${PROGRAM_GROUP_KEY}${id}`).catch(() => {});
}

export async function markForeign(sessionId: string | undefined, origin: string | string[]): Promise<void> {
  if (!sessionId || !UUID_RE.test(sessionId)) return;
  const incoming = (Array.isArray(origin) ? origin : [origin]).filter((o) => typeof o === "string" && o.length > 0);
  const toAdd = incoming.length ? incoming : ["unknown"];
  const at = new Date().toISOString();
  let added = false;
  await db.transaction(async (tx) => {
    const [row] = await tx.select({ foreignRead: chatSessions.foreignRead }).from(chatSessions).where(eq(chatSessions.id, sessionId)).limit(1);
    if (!row) return;
    const prev = row.foreignRead?.origins ?? [];
    added = toAdd.some((o) => !prev.includes(o));
    const origins = [...new Set([...prev, ...toAdd])];
    const foreignRead: ForeignRead = { origins, at };
    await tx.update(chatSessions).set({ foreignRead }).where(eq(chatSessions.id, sessionId));
  });
  if (added) emitEvent("chat.changed", { id: sessionId });
}

export async function markForeignFromKnowledge(sessionId: string | undefined, hits: { sourceKind: string; sourceRef: string }[]): Promise<void> {
  if (!sessionId || !UUID_RE.test(sessionId)) return;
  const chatIds = [...new Set(
    hits
      .filter((h) => h.sourceKind === "chat")
      .map((h) => h.sourceRef.slice(-36))
      .filter((id) => UUID_RE.test(id) && id !== sessionId),
  )];
  if (!chatIds.length) return;
  const marked = await db.select({ id: chatSessions.id, foreignRead: chatSessions.foreignRead })
    .from(chatSessions)
    .where(and(inArray(chatSessions.id, chatIds), isNotNull(chatSessions.foreignRead)));
  if (!marked.length) return;
  const origins = marked.flatMap((m) => m.foreignRead?.origins.length ? m.foreignRead.origins : [`chat:${m.id}`]);
  await markForeign(sessionId, origins);
}

export async function liftTrust(sessionId: string, actorId: string): Promise<ChatSession | undefined> {
  if (!UUID_RE.test(sessionId)) return undefined;
  const [row] = await db.update(chatSessions)
    .set({ foreignRead: null, trustLifted: { by: actorId, at: new Date().toISOString() } })
    .where(eq(chatSessions.id, sessionId))
    .returning();
  return row;
}

export async function addAlways(sessionId: string, patch: { edit?: boolean; command?: string; origin?: string }): Promise<ChatAlways | undefined> {
  if (!UUID_RE.test(sessionId)) return undefined;
  return db.transaction(async (tx) => {
    const [row] = await tx.select({ always: chatSessions.always }).from(chatSessions).where(eq(chatSessions.id, sessionId)).limit(1);
    if (!row) return undefined;
    const current = row.always ?? { edit: false, commands: [] };
    const next: ChatAlways = {
      edit: current.edit || !!patch.edit,
      commands: patch.command ? [...new Set([...current.commands, patch.command])] : current.commands,
    };
    const origins = patch.origin ? [...new Set([...(current.origins ?? []), patch.origin.toLowerCase()])] : current.origins;
    if (origins?.length) next.origins = origins;
    await tx.update(chatSessions).set({ always: next }).where(eq(chatSessions.id, sessionId));
    return next;
  });
}

export async function openQuestion(q: {
  sessionId: string;
  turnId: string;
  tool: string;
  summary: string;
  detail?: QuestionDetail;
  lastSentence: string | null;
  origins: string[];
}): Promise<ChatQuestion> {
  const [row] = await db.insert(chatQuestions).values({
    sessionId: q.sessionId,
    turnId: q.turnId,
    tool: q.tool,
    summary: noZeroBytes(q.summary),
    detail: q.detail ? clean(q.detail) : null,
    lastSentence: q.lastSentence ? noZeroBytes(q.lastSentence) : null,
    origins: q.origins,
    status: "open",
  }).returning();
  return row;
}

export async function getQuestion(id: string): Promise<ChatQuestion | undefined> {
  if (!UUID_RE.test(id)) return undefined;
  const [row] = await db.select().from(chatQuestions).where(eq(chatQuestions.id, id)).limit(1);
  return row;
}

export async function listQuestions(sessionId: string): Promise<ChatQuestion[]> {
  if (!UUID_RE.test(sessionId)) return [];
  return db.select().from(chatQuestions)
    .where(and(eq(chatQuestions.sessionId, sessionId), eq(chatQuestions.status, "open")))
    .orderBy(asc(chatQuestions.createdAt), asc(chatQuestions.id));
}

export async function resolveQuestionRow(id: string, status: Exclude<ChatQuestionStatus, "open">, answerText?: string): Promise<ChatQuestion | undefined> {
  if (!UUID_RE.test(id)) return undefined;
  const [row] = await db.update(chatQuestions)
    .set({ status, answerText: answerText ? noZeroBytes(answerText) : null, answeredAt: new Date() })
    .where(and(eq(chatQuestions.id, id), eq(chatQuestions.status, "open")))
    .returning();
  return row;
}

export async function closeTurnQuestions(turnId: string, status: "stopped" | "expired"): Promise<ChatQuestion[]> {
  return db.update(chatQuestions)
    .set({ status, answeredAt: new Date() })
    .where(and(eq(chatQuestions.turnId, turnId), eq(chatQuestions.status, "open")))
    .returning();
}

const PROGRAM_GROUP_KEY = "chat.programGroup.";

export async function programSessionGroup(chatId: string): Promise<"read" | "work" | undefined> {
  const v = await getSetting(`${PROGRAM_GROUP_KEY}${chatId}`);
  return v === "read" || v === "work" ? v : undefined;
}

export const setProgramSessionGroup = (chatId: string, group: "read" | "work") =>
  setSetting(`${PROGRAM_GROUP_KEY}${chatId}`, group);

// The SDK keeps a transcript of a chat turn, which the session sync must never take in. Kept after the chat is deleted.
const SDK_KEY = "chat.sdkSession.";

export const rememberSdkSession = (chatId: string, sdkId: string) => setSetting(`${SDK_KEY}${sdkId}`, chatId);

export async function sdkSessionIds(chatId?: string): Promise<string[]> {
  const noted = await db.select({ key: settings.key }).from(settings)
    .where(and(like(settings.key, `${SDK_KEY}%`), chatId ? eq(settings.value, chatId) : undefined));
  const current = await db.select({ id: chatSessions.sdkSessionId }).from(chatSessions)
    .where(and(isNotNull(chatSessions.sdkSessionId), chatId ? eq(chatSessions.id, chatId) : undefined));
  return [...new Set([...noted.map((r) => r.key.slice(SDK_KEY.length)), ...current.map((r) => r.id!)])];
}

export async function renameSession(id: string, title: string): Promise<ChatSession | undefined> {
  return updateSessionRuntime(id, { title });
}

// At boot no turn can be running: an answer still marked interrupted, or a
// message without any answer, was cut off by a crash or restart.
export async function markInterruptedChats(): Promise<number> {
  const error = "interrupted by a server restart";
  // Nobody waits for these answers any more.
  await db.update(chatQuestions).set({ status: "stopped" }).where(eq(chatQuestions.status, "open"));
  const marked = await db.update(chatMessages)
    .set({ meta: sql`jsonb_set(${chatMessages.meta}, '{error}', ${JSON.stringify(error)}::jsonb)` })
    .where(and(sql`${chatMessages.meta}->>'status' = 'interrupted'`, isNull(sql`${chatMessages.meta}->>'error'`)))
    .returning({ id: chatMessages.id, meta: chatMessages.meta });
  for (const { id, meta } of marked) {
    if (!meta?.proc) continue;
    try {
      const ended = await endLeftOver(meta.proc.pid, meta.proc.at);
      if (ended) console.log(`chat: ended ${ended} program(s) left over from an interrupted answer`);
    } catch (e) {
      console.warn(`chat: could not look for the program of an interrupted answer: ${errorReason(e)}`);
    }
    await db.update(chatMessages).set({ meta: sql`${chatMessages.meta} - 'proc'` }).where(eq(chatMessages.id, id));
  }
  const later = alias(chatMessages, "later");
  const cut = await db.selectDistinct({ sessionId: chatMessages.sessionId }).from(chatMessages).where(and(
    eq(chatMessages.role, "user"),
    notExists(db.select({ one: sql`1` }).from(later).where(and(
      eq(later.sessionId, chatMessages.sessionId), ne(later.id, chatMessages.id), gte(later.createdAt, chatMessages.createdAt),
    ))),
  ));
  for (const { sessionId } of cut) {
    await appendMessage({ sessionId, role: "assistant", body: "", meta: { status: "interrupted", error } });
  }
  return marked.length + cut.length;
}

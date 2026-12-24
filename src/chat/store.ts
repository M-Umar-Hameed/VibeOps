import { and, eq, asc, desc, ne, gte, notExists, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { db } from "../db/client.js";
import { chatSessions, chatMessages, projects, type ChatSession, type ChatMessage } from "../db/schema.js";
import { noZeroBytes } from "../services/knowledge.js";

export async function createSession(title?: string, model = "sonnet", projectId?: string | null): Promise<ChatSession> {
  const [row] = await db.insert(chatSessions).values({
    title: title ?? "New chat",
    model,
    projectId: projectId ?? null,
  }).returning();
  return row;
}

export async function listSessions(): Promise<ChatSession[]> {
  return db.select().from(chatSessions).orderBy(desc(chatSessions.createdAt));
}

// chatSessions.id is a uuid column, so a non-uuid path param (a stray or hand-typed
// id) made the query throw "invalid input syntax for type uuid" and every route
// that guards on getSession returned 500 instead of 404. Treat a malformed id as
// "no such session" here, once, so every caller gets the clean not-found path.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function getSession(id: string): Promise<ChatSession | undefined> {
  if (!UUID_RE.test(id)) return undefined;
  const [row] = await db.select().from(chatSessions).where(eq(chatSessions.id, id)).limit(1);
  return row;
}

export async function projectExists(id: string): Promise<boolean> {
  if (!UUID_RE.test(id)) return false;
  const [row] = await db.select({ id: projects.id }).from(projects).where(eq(projects.id, id)).limit(1);
  return !!row;
}

export async function getMessages(sessionId: string): Promise<ChatMessage[]> {
  return db.select().from(chatMessages)
    .where(eq(chatMessages.sessionId, sessionId))
    .orderBy(asc(chatMessages.createdAt));
}

export async function appendMessage(m: {
  sessionId: string;
  role: string;
  body: string;
  toolCalls?: ChatMessage["toolCalls"];
}): Promise<ChatMessage> {
  const [row] = await db.insert(chatMessages).values({
    sessionId: m.sessionId,
    role: m.role,
    // Neither text nor jsonb can hold a zero byte.
    body: noZeroBytes(m.body),
    toolCalls: m.toolCalls ? JSON.parse(JSON.stringify(m.toolCalls), (_key, v) => (typeof v === "string" ? noZeroBytes(v) : v)) : null,
  }).returning();
  return row;
}

export async function updateSessionRuntime(
  id: string,
  patch: { sdkSessionId?: string; model?: string }
): Promise<void> {
  const updates: Record<string, unknown> = {};
  if (patch.sdkSessionId !== undefined) updates.sdkSessionId = patch.sdkSessionId;
  if (patch.model !== undefined) updates.model = patch.model;
  if (Object.keys(updates).length === 0) return;
  await db.update(chatSessions).set(updates).where(eq(chatSessions.id, id));
}

export async function deleteSession(id: string): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.delete(chatMessages).where(eq(chatMessages.sessionId, id));
    await tx.delete(chatSessions).where(eq(chatSessions.id, id));
  });
}

export async function renameSession(id: string, title: string): Promise<ChatSession | undefined> {
  const [row] = await db.update(chatSessions).set({ title }).where(eq(chatSessions.id, id)).returning();
  return row;
}

// Every finished, failed or stopped turn ends with an assistant message, so at
// boot (no turn can be running yet) a session whose last message is the user's
// was cut off by a crash or restart. Say so instead of leaving it unanswered.
export async function markInterruptedChats(): Promise<number> {
  const later = alias(chatMessages, "later");
  const cut = await db.selectDistinct({ sessionId: chatMessages.sessionId }).from(chatMessages).where(and(
    eq(chatMessages.role, "user"),
    notExists(db.select({ one: sql`1` }).from(later).where(and(
      eq(later.sessionId, chatMessages.sessionId), ne(later.id, chatMessages.id), gte(later.createdAt, chatMessages.createdAt),
    ))),
  ));
  for (const { sessionId } of cut) {
    await appendMessage({ sessionId, role: "assistant", body: "[chat: interrupted by a server restart]" });
  }
  return cut.length;
}

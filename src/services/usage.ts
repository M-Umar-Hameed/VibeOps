import { and, desc, eq, inArray, isNull, lt } from "drizzle-orm";
import { db } from "../db/client.js";
import { aiUsageLogs, agentSessions, knowledgeQueryLogs, notes, projects } from "../db/schema.js";
import { getSetting } from "./settings.js";
import { redactSecrets } from "../forge/redact.js";
import { errorReason } from "./errors.js";

// We keep the fuller entry shape for call-site clarity. Only the sdk lane reports
// real usage; other lanes estimate tokens and are stored with exact=false. ok is tracked separately via agent_sessions.status.
export type UsageEntry = {
  actorId: string;
  agent: string;
  role: string;
  ticketId?: string;
  promptChars?: number;
  outputChars: number;
  durationMs: number;
  ok: boolean;
  tokens?: number; // real token count when the lane reports it (sdk); estimate used otherwise
  cost?: number;   // real cost ×1e6 (micro-dollars); 0 when unknown
};

// Headless CLIs report no token counts, so this stays an estimate — but it must include
// the prompt. Output alone missed the dominant term (a plan prompt carries the ticket,
// knowledge and repo context), which made the figure meaningless and silently
// under-enforced the budget caps in forge/runs.ts that read this column.
export function estimateTokens(promptChars = 0, outputChars = 0): number {
  return Math.round((promptChars + outputChars) / 4);
}

export async function logAgentUse(entry: UsageEntry): Promise<void> {
  try {
    await db.insert(aiUsageLogs).values({
      provider: entry.agent,
      model: entry.role,
      tokens: entry.tokens ?? estimateTokens(entry.promptChars, entry.outputChars),
      cost: entry.cost ?? 0,
      ticketId: entry.ticketId,
      actorId: entry.actorId,
      durationMs: entry.durationMs,
      exact: entry.tokens !== undefined,
    });
  } catch (e) {
    console.warn("logAgentUse failed:", (e as Error).message);
  }
}

// One row per forge stage execution. agent_sessions has no ticketId column, so the
// caller should fold ticket/role context into `agentName` if it wants that visible.
export async function startAgentSession(agentName: string): Promise<string | undefined> {
  try {
    const [row] = await db.insert(agentSessions)
      .values({ agentName, status: "running" })
      .returning({ id: agentSessions.id });
    return row?.id;
  } catch (e) {
    console.warn("startAgentSession failed:", (e as Error).message);
    return undefined;
  }
}

export async function endAgentSession(id: string | undefined, ok: boolean): Promise<void> {
  if (!id) return;
  try {
    await db.update(agentSessions)
      .set({ status: ok ? "passed" : "failed", updatedAt: new Date() })
      .where(eq(agentSessions.id, id));
  } catch (e) {
    console.warn("endAgentSession failed:", (e as Error).message);
  }
}

export async function logKnowledgeQuery(entry: {
  caller: string;
  projectId?: string;
  hitKinds: string[];
  topScore?: number;
  queryText: string;
  hits?: { kind: string; ref: string; score: number; exact?: true }[];
  runId?: string;
}): Promise<void> {
  try {
    const storeText = (await getSetting("knowledge.logQueryText")) === "true";
    await db.insert(knowledgeQueryLogs).values({
      caller: entry.caller,
      projectId: entry.projectId,
      hitCount: entry.hitKinds.length,
      hitKinds: entry.hitKinds,
      topScore: entry.topScore === undefined ? null : Math.round(entry.topScore * 1e6),
      queryText: storeText ? redactSecrets(entry.queryText) : null,
      hits: entry.hits?.slice(0, 10).map((h) => ({ ...h, score: Math.round(h.score * 1e4) / 1e4 })),
      runId: entry.runId,
    });
  } catch (e) {
    console.warn("logKnowledgeQuery failed:", errorReason(e));
  }
}

export const QUERY_LOG_DAYS = 90;

export async function pruneKnowledgeQueryLogs(): Promise<void> {
  await db.delete(knowledgeQueryLogs)
    .where(lt(knowledgeQueryLogs.createdAt, new Date(Date.now() - QUERY_LOG_DAYS * 86_400_000)));
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function listKnowledgeQueries(opts: { runId?: string; noHits?: boolean; projectId?: string; limit?: number } = {}) {
  const rows = await db.select({
    id: knowledgeQueryLogs.id,
    createdAt: knowledgeQueryLogs.createdAt,
    caller: knowledgeQueryLogs.caller,
    projectId: knowledgeQueryLogs.projectId,
    projectName: projects.name,
    runId: knowledgeQueryLogs.runId,
    hitCount: knowledgeQueryLogs.hitCount,
    topScore: knowledgeQueryLogs.topScore,
    hits: knowledgeQueryLogs.hits,
  }).from(knowledgeQueryLogs)
    .leftJoin(projects, eq(projects.id, knowledgeQueryLogs.projectId))
    .where(and(
      opts.runId ? eq(knowledgeQueryLogs.runId, opts.runId) : undefined,
      opts.noHits ? eq(knowledgeQueryLogs.hitCount, 0) : undefined,
      opts.projectId ? eq(knowledgeQueryLogs.projectId, opts.projectId) : undefined,
    ))
    .orderBy(desc(knowledgeQueryLogs.createdAt))
    .limit(Math.min(opts.limit ?? 50, 50));

  const noteIds = [...new Set(rows.flatMap((r) => r.hits ?? [])
    .filter((h) => h.kind === "note" && UUID_RE.test(h.ref)).map((h) => h.ref))];
  const found = noteIds.length
    ? await db.select({ id: notes.id, title: notes.title, body: notes.body }).from(notes)
      .where(and(inArray(notes.id, noteIds), isNull(notes.deletedAt)))
    : [];
  const titles = new Map(found.map((n) => [n.id, n.title || n.body.slice(0, 80)]));

  return rows.map((r) => ({
    ...r,
    topScore: r.topScore === null ? null : r.topScore / 1e6,
    hits: r.hits?.map((h) => {
      const title = h.kind === "note" ? titles.get(h.ref) : undefined;
      return title ? { ...h, title } : h;
    }) ?? null,
  }));
}

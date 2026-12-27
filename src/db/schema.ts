import {
  pgTable, uuid, text, integer, timestamp, jsonb, pgEnum, index, uniqueIndex, check, vector, boolean, primaryKey, bigint, real,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

export const ticketStatus = pgEnum("ticket_status", ["open", "in_progress", "closed", "planned", "review"]);
export const ticketPriority = pgEnum("ticket_priority", ["low", "normal", "high"]);
export const actorKind = pgEnum("actor_kind", ["human", "agent"]);

export const projects = pgTable("projects", {
  id: uuid("id").primaryKey().defaultRandom(),
  key: text("key").notNull().unique(),
  name: text("name").notNull(),
  repoPath: text("repo_path"),
  // The git folder shared by all working copies of one repository (see repoKey in projects.ts).
  repoKey: text("repo_key"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const actors = pgTable("actors", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  kind: actorKind("kind").notNull(),
  role: text("role").notNull().default("member"),
  apiKeyHash: text("api_key_hash").notNull().unique(),
  revoked: boolean("revoked").notNull().default(false),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const tickets = pgTable("tickets", {
  id: uuid("id").primaryKey().defaultRandom(),
  projectId: uuid("project_id").notNull().references(() => projects.id),
  title: text("title").notNull(),
  body: text("body").notNull().default(""),
  status: ticketStatus("status").notNull().default("open"),
  priority: ticketPriority("priority").notNull().default("normal"),
  assigneeId: uuid("assignee_id").references(() => actors.id),
  requiresVerification: boolean("requires_verification").notNull().default(false),
  sourceKey: text("source_key"),
  version: integer("version").notNull().default(1),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  projectIdx: index("tickets_project_idx").on(t.projectId),
  sourceKeyUniq: uniqueIndex("tickets_source_key_uniq").on(t.projectId, t.sourceKey),
}));

export const comments = pgTable("comments", {
  id: uuid("id").primaryKey().defaultRandom(),
  ticketId: uuid("ticket_id").notNull().references(() => tickets.id),
  authorId: uuid("author_id").notNull().references(() => actors.id),
  body: text("body").notNull(),
  kind: text("kind").notNull().default("comment"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({ ticketIdx: index("comments_ticket_idx").on(t.ticketId) }));

// Append-only. No UPDATE, no DELETE, ever. Audits both tickets and notes.
export const events = pgTable("events", {
  id: uuid("id").primaryKey().defaultRandom(),
  actorId: uuid("actor_id").notNull().references(() => actors.id),
  ticketId: uuid("ticket_id").references(() => tickets.id),
  noteId: uuid("note_id").references(() => notes.id),
  action: text("action").notNull(), // e.g. ticket.created, ticket.updated, comment.added
  changes: jsonb("changes").$type<Record<string, { from: unknown; to: unknown }>>(),
  at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  ticketIdx: index("events_ticket_idx").on(t.ticketId),
  target: check("events_target_ck", sql`${t.ticketId} is not null or ${t.noteId} is not null`),
}));

export const noteScope = pgEnum("note_scope", ["global", "project", "ticket"]);
export const sourceKind = pgEnum("source_kind", ["vault", "note", "session", "repo", "chat"]);

export const notes = pgTable("notes", {
  id: uuid("id").primaryKey().defaultRandom(),
  actorId: uuid("actor_id").notNull().references(() => actors.id),
  body: text("body").notNull(),
  title: text("title"),
  // Typed memory (spec 2026-08-22-memory-design): plain text, not enums, so a
  // new kind is a default-only migration. Values: note|decision|rule|handoff
  // and manual|auto. domain is lowercased on write.
  kind: text("kind").notNull().default("note"),
  domain: text("domain"),
  rationale: text("rationale"),
  source: text("source").notNull().default("manual"),
  scope: noteScope("scope").notNull(),
  refId: uuid("ref_id"),
  status: text("status").notNull().default("active"),
  confidence: real("confidence").notNull().default(0.7),
  provenance: text("provenance"), // owner|agent|auto, null reads as agent
  indexed: boolean("indexed").notNull().default(false),
  version: integer("version").notNull().default(1),
  deletedAt: timestamp("deleted_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

// The words of a chunk for exact-word search; the query must repeat it literally to use the index.
// left(): to_tsvector fails above 1 MB. is_document_kind (migration 0031) is "not a session": the enum literal
// itself is refused while migrations of a new database run in one transaction, and ::text is not immutable.
export const embeddingTerms = sql`to_tsvector('simple', left("content", 20000) || ' ' || regexp_replace(regexp_replace(left("content", 20000), '([a-z0-9])([A-Z])', '\\1 \\2', 'g'), '[^A-Za-z0-9\\u00C0-\\u1FFF\\u2C00-\\uD7FF\\uF900-\\uFFEF]+', ' ', 'g'))`;

export const embeddings = pgTable("embeddings", {
  id: uuid("id").primaryKey().defaultRandom(),
  sourceKind: sourceKind("source_kind").notNull(),
  sourceRef: text("source_ref").notNull(),
  chunkIndex: integer("chunk_index").notNull(),
  content: text("content").notNull(),
  embedding: vector("embedding", { dimensions: 1024 }).notNull(),
  model: text("model").notNull(),
  dim: integer("dim").notNull(),
  contentHash: text("content_hash").notNull(),
  projectId: uuid("project_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  srcIdx: index("embeddings_src_idx").on(t.sourceKind, t.sourceRef),
  uniqChunk: uniqueIndex("embeddings_uniq_chunk").on(t.sourceKind, t.sourceRef, t.chunkIndex),
  projectIdx: index("embeddings_project_idx").on(t.projectId),
  termsIdx: index("embeddings_terms_idx").using("gin", embeddingTerms).where(sql`is_document_kind("source_kind")`),
  // For convertOldRows and countOldRows.
  oldSpaceIdx: index("embeddings_old_space_idx").on(t.sourceKind, t.id).where(sql`"dim" <> 2048`),
}));

export const syncLinks = pgTable("sync_links", {
  id: uuid("id").primaryKey().defaultRandom(),
  source: text("source").notNull(),
  externalId: text("external_id").notNull(),
  ticketId: uuid("ticket_id").notNull().references(() => tickets.id),
  externalUpdatedAt: timestamp("external_updated_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({ uniq: uniqueIndex("sync_links_uniq").on(t.source, t.externalId) }));

export const syncCommentLinks = pgTable("sync_comment_links", {
  id: uuid("id").primaryKey().defaultRandom(),
  source: text("source").notNull(),
  externalId: text("external_id").notNull(),
  commentId: uuid("comment_id").notNull().references(() => comments.id),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({ uniq: uniqueIndex("sync_comment_links_uniq").on(t.source, t.externalId) }));

export type Project = typeof projects.$inferSelect;
export type Ticket = typeof tickets.$inferSelect;
export type NewTicket = typeof tickets.$inferInsert;
export type Actor = typeof actors.$inferSelect;
export type Comment = typeof comments.$inferSelect;
export type Event = typeof events.$inferSelect;
export type Note = typeof notes.$inferSelect;
export type NewNote = typeof notes.$inferInsert;
export type Embedding = typeof embeddings.$inferSelect;
export type NewEmbedding = typeof embeddings.$inferInsert;
export type SyncLink = typeof syncLinks.$inferSelect;
export type SyncCommentLink = typeof syncCommentLinks.$inferSelect;

export const ticketBlockers = pgTable("ticket_blockers", {
  ticketId: uuid("ticket_id").notNull().references(() => tickets.id, { onDelete: "cascade" }),
  blockedById: uuid("blocked_by_id").notNull().references(() => tickets.id, { onDelete: "cascade" }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  pk: primaryKey({ columns: [t.ticketId, t.blockedById] }),
  blockedByIdx: index("ticket_blockers_blocked_by_idx").on(t.blockedById),
  noSelf: check("ticket_blockers_no_self_ck", sql`${t.ticketId} <> ${t.blockedById}`),
}));

export type TicketBlocker = typeof ticketBlockers.$inferSelect;

export type ForgeWaitingOpts = {
  planAgent: string;
  workAgent: string;
  reviewAgent: string;
  planModel?: string;
  workModel?: string;
  reviewModel?: string;
  extraPrompt?: string;
  operatorNotes?: string;
  effort?: "quick" | "standard" | "max";
  force?: boolean;
};

export const forgeWaitingStarts = pgTable("forge_waiting_starts", {
  ticketId: uuid("ticket_id").primaryKey().references(() => tickets.id, { onDelete: "cascade" }),
  actorId: uuid("actor_id").notNull(),
  opts: jsonb("opts").$type<ForgeWaitingOpts>().notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export type ForgeWaitingStart = typeof forgeWaitingStarts.$inferSelect;

export const settings = pgTable('settings', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
});

export const projectSettings = pgTable('project_settings', {
  projectId: uuid('project_id').notNull().references(() => projects.id),
  key: text('key').notNull(),
  value: text('value').notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.projectId, t.key] }),
}));

export type ProjectSetting = typeof projectSettings.$inferSelect;

export const aiUsageLogs = pgTable('ai_usage_logs', {
  id: uuid('id').primaryKey().defaultRandom(),
  provider: text('provider').notNull(),
  model: text('model').notNull(),
  tokens: integer('tokens').notNull(),
  cost: integer('cost').notNull().default(0), // multiplied by 1e6 for fractional cents
  ticketId: uuid('ticket_id'),
  actorId: uuid('actor_id'),
  durationMs: integer('duration_ms'),
  exact: boolean('exact'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const agentSessions = pgTable('agent_sessions', {
  id: uuid('id').primaryKey().defaultRandom(),
  agentName: text('agent_name').notNull(),
  status: text('status').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export type AiUsageLog = typeof aiUsageLogs.$inferSelect;
export type AgentSession = typeof agentSessions.$inferSelect;

export const knowledgeQueryLogs = pgTable('knowledge_query_logs', {
  id: uuid('id').primaryKey().defaultRandom(),
  caller: text('caller').notNull(),
  projectId: uuid('project_id'),
  hitCount: integer('hit_count').notNull(),
  hitKinds: jsonb('hit_kinds').$type<string[]>().notNull(),
  topScore: integer('top_score'), // cosine-recency score ×1e6; null when no hits
  queryText: text('query_text'),  // null unless knowledge.logQueryText='true'; redacted when set
  hits: jsonb('hits').$type<{ kind: string; ref: string; score: number; exact?: true }[]>(), // first 10, no content
  runId: uuid('run_id'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export type KnowledgeQueryLog = typeof knowledgeQueryLogs.$inferSelect;

// Run-level history only; full output stays console/comments (comments are
// the durable record already) — no output column here on purpose.
export const forgeRuns = pgTable('forge_runs', {
  id: uuid('id').primaryKey(),
  ticketId: uuid('ticket_id').notNull(),
  status: text('status').notNull(),
  stage: text('stage').notNull(),
  planAgent: text('plan_agent').notNull(),
  workAgent: text('work_agent').notNull(),
  reviewAgent: text('review_agent').notNull(),
  effort: text('effort'),
  protectedViolations: jsonb('protected_violations').$type<string[]>(),
  policyWaivedAt: timestamp('policy_waived_at', { withTimezone: true }),
  checksDurationMs: integer('checks_duration_ms'),
  // S2-A1: process identity for restart reattach. pid is cleared on settle so a
  // settled row never looks live; log_path/run_token are immutable per-run. All
  // nullable — legacy rows and sdk-lane runs (no OS child) carry nulls.
  pid: integer('pid'),
  logPath: text('log_path'),
  runToken: text('run_token'),
  // Cross-platform restart identity: the child's OS process start time, read at
  // spawn and re-checked at boot. A recycled pid necessarily has a different
  // start time, so pid+startTime together prove "still our child" where the
  // Linux-only env-token read could not (win32/darwin). Nullable: legacy/sdk rows.
  procStartedAt: text('proc_started_at'),
  // Subscription account id each stage ran on (relay.json accounts). Nullable:
  // lanes without accounts and legacy rows.
  accounts: jsonb('accounts').$type<{ plan?: string; work?: string; review?: string }>(),
  cause: text('cause'),
  causeDetail: text('cause_detail'),
  workBaseSha: text('work_base_sha'),
  baseBranch: text('base_branch'),
  stageTimes: jsonb('stage_times').$type<{ stage: string; attempt: number; startedAt: string; endedAt?: string }[]>(),
  resumeAt: timestamp('resume_at', { withTimezone: true }),
  limitWaits: integer('limit_waits'),
  promoteOnPass: boolean('promote_on_pass'),
  fastPath: boolean('fast_path'),
  allowPaths: jsonb('allow_paths').$type<string[]>(),
  gateOnlyPaths: jsonb('gate_only_paths').$type<string[]>(),
  gateOnlySha: text('gate_only_sha'),
  // Round of a run VibeOps started by itself after a refusal (1 = first automatic
  // round). Null for a run a person started.
  autoRound: integer('auto_round'),
  startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
  finishedAt: timestamp('finished_at', { withTimezone: true }),
});

export type ForgeRun = typeof forgeRuns.$inferSelect;

export type Step = { id: number; name: string; input: unknown; state: "running" | "ok" | "failed"; summary: string; result?: string; ms?: number; grantOrigin?: string; parent?: number };
export type Proposal = { kind: "rule" | "decision" | "ticket"; text: string; title?: string; rationale?: string; domain?: string; state: "open" | "accepted" | "declined"; ref?: string;
  runId?: string; buildError?: string;
  // where an MCP call wants it stored; project names it when that is not the chat's
  scope?: "global" | "project" | "ticket"; refId?: string; supersedesId?: string; project?: string };
export type Meta = { status: "ok" | "failed" | "stopped" | "timeout" | "interrupted"; agent?: string; model?: string; ms?: number; tokens?: number; cost?: number;
  use?: { in?: number; out?: number; cached?: number; firstMs?: number; genMs?: number; waitMs?: number; context?: number; window?: number };
  summary?: { upTo: string; count: number; from?: { title: string; program: string } };
  error?: string; omitted?: number; memory?: number; steps?: Step[]; proposals?: Proposal[];
  // the answer to a plan-first turn: nothing was changed, and "Do it" may follow
  plan?: boolean;
  changed?: { files: number; additions: number; deletions: number }; checkpoint?: string; // the commit in the chat's copy
  build?: { ticketId: string; runId: string; status: string };
  // server only: the lane and project of this answer, for the SDK resume rule
  lane?: "sdk" | "http" | "cli"; project?: string | null;
  // server only: codex counts over the whole thread; the next turn takes this off
  thread?: { in: number; out: number; cached: number };
  // server only: the running program of a command line turn
  proc?: { pid: number; at: number } };

export type ChatFreedom = "read" | "ask" | "edit" | "free";
export type ForeignRead = { origins: string[]; at: string };
export type TrustLifted = { by: string; at: string };
export type ChatAlways = { edit: boolean; commands: string[]; origins?: string[] };
export type ChatQuestionStatus = "open" | "once" | "always" | "everywhere" | "no" | "expired" | "stopped";

export const chatSessions = pgTable("chat_sessions", {
  id: uuid("id").primaryKey().defaultRandom(),
  title: text("title").notNull().default("New chat"),
  model: text("model").notNull().default("sonnet"),
  projectId: uuid("project_id").references(() => projects.id),
  sdkSessionId: text("sdk_session_id"),
  freedom: text("freedom").$type<ChatFreedom>().notNull().default("read"),
  foreignRead: jsonb("foreign_read").$type<ForeignRead>(),
  trustLifted: jsonb("trust_lifted").$type<TrustLifted>(),
  always: jsonb("always").$type<ChatAlways>().notNull().default({ edit: false, commands: [] }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({ updatedIdx: index("chat_sessions_updated_idx").on(t.updatedAt) }));

// What the card shows, so that the owner judges the change itself and not only its name.
export type QuestionDetail = (
  | { kind: "edit"; path: string; edits: { old: string; new: string }[]; more?: number }
  | { kind: "write"; path: string; exists: boolean; size: number; head: string }
  | { kind: "command"; command: string }
  | { kind: "other"; input: string }
  | { kind: "own-data"; input: string }
  | { kind: "browser"; origin: string; steps: string[] }
) & { always?: string };

export const chatQuestions = pgTable("chat_questions", {
  id: uuid("id").primaryKey().defaultRandom(),
  sessionId: uuid("session_id").notNull().references(() => chatSessions.id),
  turnId: text("turn_id").notNull(),
  tool: text("tool").notNull(),
  summary: text("summary").notNull(),
  detail: jsonb("detail").$type<QuestionDetail>(),
  lastSentence: text("last_sentence"),
  origins: jsonb("origins").$type<string[]>().notNull().default([]),
  status: text("status").$type<ChatQuestionStatus>().notNull().default("open"),
  answerText: text("answer_text"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  answeredAt: timestamp("answered_at", { withTimezone: true }),
}, (t) => ({ sessionIdx: index("chat_questions_session_idx").on(t.sessionId) }));

export const chatMessages = pgTable("chat_messages", {
  id: uuid("id").primaryKey().defaultRandom(),
  sessionId: uuid("session_id").notNull().references(() => chatSessions.id),
  role: text("role").notNull(),
  body: text("body").notNull().default(""),
  toolCalls: jsonb("tool_calls").$type<{ name: string; input: unknown; summary: string }[]>(),
  meta: jsonb("meta").$type<Meta>(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({ sessionIdx: index("chat_messages_session_idx").on(t.sessionId) }));

export type ChatSession = typeof chatSessions.$inferSelect;
export type ChatQuestion = typeof chatQuestions.$inferSelect;
export type ChatMessage = typeof chatMessages.$inferSelect;

export type ChatScheduleKind = "once" | "daily" | "weekdays" | "weekly";
export type ChatScheduleRun = {
  sessionId?: string;
  title?: string;
  at: string;
  status: "running" | "ok" | "failed" | "stopped" | "timeout" | "interrupted" | "needs" | "skipped" | "deleted";
  note?: string;
};

export const chatSchedules = pgTable("chat_schedules", {
  id: uuid("id").primaryKey().defaultRandom(),
  sessionId: uuid("session_id").notNull().references(() => chatSessions.id, { onDelete: "cascade" }),
  projectId: uuid("project_id").references(() => projects.id),
  model: text("model").notNull(),
  freedom: text("freedom").$type<ChatFreedom>().notNull().default("read"),
  plan: boolean("plan").notNull().default(false),
  body: text("body").notNull(),
  kind: text("kind").$type<ChatScheduleKind>().notNull(),
  timeOfDay: text("time_of_day").notNull(),
  weekday: integer("weekday"),
  timezone: text("timezone").notNull(),
  nextAt: timestamp("next_at", { withTimezone: true }),
  lastRunAt: timestamp("last_run_at", { withTimezone: true }),
  enabled: boolean("enabled").notNull().default(true),
  missedNote: text("missed_note"),
  runs: jsonb("runs").$type<ChatScheduleRun[]>().notNull().default([]),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  sessionIdx: index("chat_schedules_session_idx").on(t.sessionId),
  nextIdx: index("chat_schedules_next_idx").on(t.enabled, t.nextAt),
}));

export type ChatSchedule = typeof chatSchedules.$inferSelect;

// Append-only session ingest: byte offset just past the last complete JSONL line consumed, per transcript.
export const sessionCursors = pgTable("session_cursors", {
  sourceRef: text("source_ref").primaryKey(),
  byteOffset: bigint("byte_offset", { mode: "number" }).notNull(),
  fileSize: bigint("file_size", { mode: "number" }).notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow(),
});

// What a session is about: named by the session sync from the head and tail of its file.
export const sessionNames = pgTable("session_names", {
  sourceRef: text("source_ref").primaryKey(),
  title: text("title"),
  asked: text("asked"),
  program: text("program"),
  startedAt: timestamp("started_at", { withTimezone: true }),
  endedAt: timestamp("ended_at", { withTimezone: true }),
  messages: integer("messages"),
  size: bigint("size", { mode: "number" }),
});
export type SessionNameRow = typeof sessionNames.$inferSelect;


/**
 * Forge quality metrics aggregated per ISO week (UTC, "YYYY-Www").
 *
 * Definitions:
 * - Runs are bucketed by `finishedAt`; promotes are bucketed by the `"forge: promoted"` comment's `createdAt`.
 * - `tickets`: distinct tickets with a settled run (`finishedAt` set and `status != 'running'`) in that week.
 * - `firstReviewPassRate`: share of `tickets` whose first admin-authored review comment ever parses as PASS
 *   (`parseVerdict`). A ticket with no review counts as not passed. `null` when `tickets` is 0.
 * - `meanReviewRounds`: mean count of admin `kind='review'` comments per ticket promoted that week.
 *   `null` when `promoted` is 0.
 * - `causes`: count of settled runs (not tickets) in that week that did not pass, keyed by `cause ?? "none"`;
 *   a failed run without a cause shows as "none"; passed runs are not counted.
 * - `promoted`: distinct tickets with a `"forge: promoted"` comment that week.
 * - Only weeks with any activity are emitted, sorted ascending by week. Empty project returns `[]`.
 */
import { and, asc, desc, eq, gte, inArray, isNotNull, like, ne } from "drizzle-orm";
import { db } from "../db/client.js";
import { actors, aiUsageLogs, comments, forgeRuns, tickets } from "../db/schema.js";
import { splitEffort } from "../relay/effort.js";
import { parseVerdict } from "../relay/prompts.js";

export interface WeekMetrics {
  week: string;
  tickets: number;
  firstReviewPassRate: number | null;
  meanReviewRounds: number | null;
  causes: Record<string, number>;
  promoted: number;
}

export function isoWeekKey(d: Date): string {
  const date = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const day = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((date.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  return `${date.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

export async function forgeMetrics(opts: {
  projectId?: string;
  weeks?: number;
  now?: Date;
} = {}): Promise<WeekMetrics[]> {
  const weeks = opts.weeks ?? 8;
  const now = opts.now ?? new Date();
  const day = now.getUTCDay() || 7;
  const since = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - (day - 1) - (weeks - 1) * 7),
  );

  const runWhere = [gte(forgeRuns.finishedAt, since), ne(forgeRuns.status, "running")];
  if (opts.projectId) runWhere.push(eq(tickets.projectId, opts.projectId));

  const runs = await db
    .select({
      ticketId: forgeRuns.ticketId,
      status: forgeRuns.status,
      cause: forgeRuns.cause,
      finishedAt: forgeRuns.finishedAt,
    })
    .from(forgeRuns)
    .innerJoin(tickets, eq(forgeRuns.ticketId, tickets.id))
    .where(and(...runWhere));

  const promoWhere = [
    like(comments.body, "forge: promoted%"),
    eq(comments.kind, "comment"),
    gte(comments.createdAt, since),
  ];
  if (opts.projectId) promoWhere.push(eq(tickets.projectId, opts.projectId));

  const promotes = await db
    .select({
      ticketId: comments.ticketId,
      createdAt: comments.createdAt,
    })
    .from(comments)
    .innerJoin(tickets, eq(comments.ticketId, tickets.id))
    .where(and(...promoWhere));

  const ticketIds = new Set<string>();
  for (const r of runs) ticketIds.add(r.ticketId);
  for (const p of promotes) ticketIds.add(p.ticketId);
  if (ticketIds.size === 0) return [];

  // ponytail: inArray(ticketIds) is fine at current volume (~1.1k runs per 3 weeks); upgrade path is a SQL window query.
  const reviews = await db
    .select({
      ticketId: comments.ticketId,
      body: comments.body,
    })
    .from(comments)
    .innerJoin(actors, eq(comments.authorId, actors.id))
    .where(and(eq(actors.role, "admin"), eq(comments.kind, "review"), inArray(comments.ticketId, [...ticketIds])))
    .orderBy(asc(comments.createdAt));

  const firstReviewPass = new Map<string, boolean>();
  const reviewCount = new Map<string, number>();
  for (const rev of reviews) {
    reviewCount.set(rev.ticketId, (reviewCount.get(rev.ticketId) ?? 0) + 1);
    if (!firstReviewPass.has(rev.ticketId)) {
      firstReviewPass.set(rev.ticketId, parseVerdict(rev.body).pass);
    }
  }

  const buckets = new Map<
    string,
    { tickets: Set<string>; causes: Record<string, number>; promoted: Set<string> }
  >();
  const getBucket = (week: string) => {
    let b = buckets.get(week);
    if (!b) {
      b = { tickets: new Set(), causes: {}, promoted: new Set() };
      buckets.set(week, b);
    }
    return b;
  };

  for (const r of runs) {
    if (!r.finishedAt) continue;
    const b = getBucket(isoWeekKey(r.finishedAt));
    b.tickets.add(r.ticketId);
    if (r.status !== "passed") {
      const causeKey = r.cause ?? "none";
      b.causes[causeKey] = (b.causes[causeKey] ?? 0) + 1;
    }
  }

  for (const p of promotes) {
    getBucket(isoWeekKey(p.createdAt)).promoted.add(p.ticketId);
  }

  return [...buckets.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([week, b]) => {
      const ticketCount = b.tickets.size;
      let passed = 0;
      for (const tid of b.tickets) {
        if (firstReviewPass.get(tid)) passed++;
      }
      const promotedCount = b.promoted.size;
      let totalRounds = 0;
      for (const tid of b.promoted) {
        totalRounds += reviewCount.get(tid) ?? 0;
      }
      return {
        week,
        tickets: ticketCount,
        firstReviewPassRate: ticketCount === 0 ? null : passed / ticketCount,
        meanReviewRounds: promotedCount === 0 ? null : totalRounds / promotedCount,
        causes: b.causes,
        promoted: promotedCount,
      };
    });
}

export interface RecurringFailure {
  key: string;
  count: number;
  ticketIds: string[];
}

const FINDING_LINE_RE = /^[\s>*_-]*(?:\d+[.)]\s*)?[*_]*(?:critical|important)[*_]*\s*:[*_\s]*(.+)$/im;

export function reviewFindingPhrase(body: string): string | null {
  const m = FINDING_LINE_RE.exec(body);
  if (!m) return null;
  const cleaned = m[1].toLowerCase().replace(/[`*_]/g, "").trim();
  if (!cleaned) return null;
  const words = cleaned.split(/\s+/).slice(0, 6);
  return words.length > 0 ? words.join(" ") : null;
}

export async function findRecurringFailures(
  projectId: string,
  sinceDays = 7,
  threshold = 3,
): Promise<RecurringFailure[]> {
  const since = new Date(Date.now() - sinceDays * 86_400_000);
  const runs = await db
    .select({
      ticketId: forgeRuns.ticketId,
      cause: forgeRuns.cause,
      finishedAt: forgeRuns.finishedAt,
    })
    .from(forgeRuns)
    .innerJoin(tickets, eq(forgeRuns.ticketId, tickets.id))
    .where(
      and(
        eq(tickets.projectId, projectId),
        inArray(forgeRuns.status, ["failed", "rejected"]),
        gte(forgeRuns.finishedAt, since),
        isNotNull(forgeRuns.cause),
      ),
    )
    .orderBy(desc(forgeRuns.finishedAt));

  if (runs.length === 0) return [];

  const reviewerTicketIds = new Set<string>();
  for (const r of runs) {
    if (r.cause === "reviewer") reviewerTicketIds.add(r.ticketId);
  }

  const reviewsByTicket = new Map<string, { body: string; createdAt: Date }[]>();
  if (reviewerTicketIds.size > 0) {
    // ponytail: inArray(reviewerTicketIds) is fine at current volume.
    const revs = await db
      .select({
        ticketId: comments.ticketId,
        body: comments.body,
        createdAt: comments.createdAt,
      })
      .from(comments)
      .where(and(eq(comments.kind, "review"), inArray(comments.ticketId, [...reviewerTicketIds])))
      .orderBy(asc(comments.createdAt));

    for (const rev of revs) {
      let list = reviewsByTicket.get(rev.ticketId);
      if (!list) {
        list = [];
        reviewsByTicket.set(rev.ticketId, list);
      }
      list.push({ body: rev.body, createdAt: rev.createdAt });
    }
  }

  const groups = new Map<string, { count: number; ticketIds: string[]; seenTickets: Set<string> }>();
  for (const r of runs) {
    if (!r.cause || !r.finishedAt) continue;
    let key = r.cause;
    if (r.cause === "reviewer") {
      const revs = reviewsByTicket.get(r.ticketId);
      let latestBody: string | null = null;
      if (revs) {
        for (const rev of revs) {
          if (rev.createdAt.getTime() <= r.finishedAt.getTime()) {
            latestBody = rev.body;
          } else {
            break;
          }
        }
      }
      key = (latestBody ? reviewFindingPhrase(latestBody) : null) ?? "reviewer";
    }

    let g = groups.get(key);
    if (!g) {
      g = { count: 0, ticketIds: [], seenTickets: new Set() };
      groups.set(key, g);
    }
    g.count += 1;
    if (!g.seenTickets.has(r.ticketId)) {
      g.seenTickets.add(r.ticketId);
      if (g.ticketIds.length < 3) g.ticketIds.push(r.ticketId);
    }
  }

  return [...groups.entries()]
    .filter(([, g]) => g.count >= threshold)
    .map(([key, g]) => ({ key, count: g.count, ticketIds: g.ticketIds }))
    .sort((a, b) => b.count - a.count || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

export interface WorkerResult {
  lane: string;
  model: string | null;
  tickets: number;
  firstTry: number;
  passed: number;
  medianMinutes: number | null;
  mostRefused: string | null;
}

// Causes on a "rejected" run that are not the worker's fault (see review-stage.ts / run-pipeline.ts).
const NON_RESULT_REJECTED_CAUSES = new Set([
  "reviewer_failed",
  "reviewer_stray",
  "base_conflict",
  "environment",
  "stall",
]);
const RESULT_FAILED_CAUSES = new Set(["no_changes", "step_timeout"]);
const USAGE_WINDOW_BUFFER_MS = 5000;

function hasResult(status: string, cause: string | null): boolean {
  if (status === "passed") return true;
  if (status === "rejected") return cause === null || !NON_RESULT_REJECTED_CAUSES.has(cause);
  if (status === "failed") return cause !== null && RESULT_FAILED_CAUSES.has(cause);
  return false;
}

/**
 * Per-worker (lane + model, effort suffix stripped) Forge results over the last `days` days.
 *
 * Definitions:
 * - Only settled runs with a result count: `passed`, `rejected` (excluding infra/reviewer/base_conflict causes),
 *   and `failed` when `cause` is `no_changes` or `step_timeout`. Limits, crashes, stops, restarts, planner
 *   and reviewer failures do not count for or against the worker.
 * - `tickets`: distinct tickets with at least one run with a result for this worker.
 * - `firstTry`: tickets whose earliest run with a result for this worker passed.
 * - `passed`: tickets with any passing run for this worker.
 * - `medianMinutes`: median work-stage duration from `ai_usage_logs` (`model = "work"`), attributed using the
 *   same +/-5s window join as `deriveStageDurations`, rounded to 1 decimal. `null` when no durations exist.
 * - `mostRefused`: most frequent `cause ?? status` among non-passing runs with a result (tie: alphabetical).
 *   `null` when every run passed.
 * - Uses at most two queries (runs, then work-stage usage logs) regardless of ticket count.
 */
export async function workerResults(opts: {
  days?: number;
  projectId?: string;
  now?: Date;
} = {}): Promise<WorkerResult[]> {
  const days = opts.days ?? 30;
  const now = opts.now ?? new Date();
  const since = new Date(now.getTime() - days * 86_400_000);

  const runWhere = [gte(forgeRuns.finishedAt, since), ne(forgeRuns.status, "running")];
  if (opts.projectId) runWhere.push(eq(tickets.projectId, opts.projectId));

  const allRuns = await db
    .select({
      ticketId: forgeRuns.ticketId,
      status: forgeRuns.status,
      cause: forgeRuns.cause,
      workAgent: forgeRuns.workAgent,
      startedAt: forgeRuns.startedAt,
      finishedAt: forgeRuns.finishedAt,
    })
    .from(forgeRuns)
    .innerJoin(tickets, eq(forgeRuns.ticketId, tickets.id))
    .where(and(...runWhere))
    .orderBy(asc(forgeRuns.startedAt));

  const qualifying = allRuns.filter(
    (r): r is typeof r & { finishedAt: Date } => r.finishedAt !== null && hasResult(r.status, r.cause),
  );
  if (qualifying.length === 0) return [];

  const runsByTicket = new Map<string, number[]>();
  let minStartedMs = qualifying[0].startedAt.getTime();
  for (let i = 0; i < qualifying.length; i++) {
    const r = qualifying[i];
    const startMs = r.startedAt.getTime();
    if (startMs < minStartedMs) minStartedMs = startMs;
    let list = runsByTicket.get(r.ticketId);
    if (!list) {
      list = [];
      runsByTicket.set(r.ticketId, list);
    }
    list.push(i);
  }

  // ponytail: inArray(ticketIds) matches forgeMetrics volume assumptions; upgrade path is a SQL window query.
  const usageRows = await db
    .select({
      ticketId: aiUsageLogs.ticketId,
      durationMs: aiUsageLogs.durationMs,
      createdAt: aiUsageLogs.createdAt,
    })
    .from(aiUsageLogs)
    .where(
      and(
        eq(aiUsageLogs.model, "work"),
        isNotNull(aiUsageLogs.durationMs),
        gte(aiUsageLogs.createdAt, new Date(minStartedMs - USAGE_WINDOW_BUFFER_MS)),
        inArray(aiUsageLogs.ticketId, [...runsByTicket.keys()]),
      ),
    );

  const runDurationMs = new Float64Array(qualifying.length);
  for (const log of usageRows) {
    if (!log.ticketId || !log.durationMs) continue;
    const indices = runsByTicket.get(log.ticketId);
    if (!indices) continue;
    const atMs = log.createdAt.getTime();
    for (const idx of indices) {
      const r = qualifying[idx];
      if (atMs >= r.startedAt.getTime() - USAGE_WINDOW_BUFFER_MS && atMs <= r.finishedAt.getTime() + USAGE_WINDOW_BUFFER_MS) {
        runDurationMs[idx] += log.durationMs;
        break;
      }
    }
  }

  const workers = new Map<
    string,
    {
      lane: string;
      model: string | null;
      tickets: Map<string, { firstPassed: boolean; anyPassed: boolean }>;
      refusals: Map<string, number>;
      durations: number[];
    }
  >();

  for (let i = 0; i < qualifying.length; i++) {
    const r = qualifying[i];
    const colon = r.workAgent.indexOf(":");
    const lane = colon === -1 ? r.workAgent : r.workAgent.slice(0, colon);
    const model = colon === -1 ? null : splitEffort(r.workAgent.slice(colon + 1)).model || null;
    const key = `${lane}\0${model ?? ""}`;
    let w = workers.get(key);
    if (!w) {
      w = { lane, model, tickets: new Map(), refusals: new Map(), durations: [] };
      workers.set(key, w);
    }

    const passed = r.status === "passed";
    const t = w.tickets.get(r.ticketId);
    if (!t) {
      w.tickets.set(r.ticketId, { firstPassed: passed, anyPassed: passed });
    } else if (passed) {
      t.anyPassed = true;
    }

    if (!passed) {
      const causeKey = r.cause ?? r.status;
      w.refusals.set(causeKey, (w.refusals.get(causeKey) ?? 0) + 1);
    }

    if (runDurationMs[i] > 0) {
      w.durations.push(runDurationMs[i]);
    }
  }

  return [...workers.values()]
    .filter((w) => w.tickets.size > 0)
    .map((w) => {
      let firstTry = 0;
      let passed = 0;
      for (const t of w.tickets.values()) {
        if (t.firstPassed) firstTry++;
        if (t.anyPassed) passed++;
      }

      let medianMinutes: number | null = null;
      if (w.durations.length > 0) {
        w.durations.sort((a, b) => a - b);
        const mid = Math.floor(w.durations.length / 2);
        const medMs = w.durations.length % 2 === 1 ? w.durations[mid] : (w.durations[mid - 1] + w.durations[mid]) / 2;
        medianMinutes = Math.round((medMs / 60_000) * 10) / 10;
      }

      let mostRefused: string | null = null;
      let maxCount = 0;
      for (const [causeKey, count] of w.refusals) {
        if (count > maxCount || (count === maxCount && (mostRefused === null || causeKey < mostRefused))) {
          mostRefused = causeKey;
          maxCount = count;
        }
      }

      return {
        lane: w.lane,
        model: w.model,
        tickets: w.tickets.size,
        firstTry,
        passed,
        medianMinutes,
        mostRefused,
      };
    })
    .sort((a, b) => {
      if (b.tickets !== a.tickets) return b.tickets - a.tickets;
      if (a.lane !== b.lane) return a.lane < b.lane ? -1 : 1;
      const am = a.model ?? "";
      const bm = b.model ?? "";
      return am < bm ? -1 : am > bm ? 1 : 0;
    });
}

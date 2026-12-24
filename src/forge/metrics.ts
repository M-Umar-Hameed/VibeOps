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
import { actors, comments, forgeRuns, tickets } from "../db/schema.js";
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

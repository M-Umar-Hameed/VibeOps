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
 * - `causes`: count of settled runs (not tickets) in that week, keyed by `cause ?? "none"`.
 * - `promoted`: distinct tickets with a `"forge: promoted"` comment that week.
 * - Only weeks with any activity are emitted, sorted ascending by week. Empty project returns `[]`.
 */
import { and, asc, eq, gte, inArray, ne } from "drizzle-orm";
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
      cause: forgeRuns.cause,
      finishedAt: forgeRuns.finishedAt,
    })
    .from(forgeRuns)
    .innerJoin(tickets, eq(forgeRuns.ticketId, tickets.id))
    .where(and(...runWhere));

  const promoWhere = [
    eq(comments.body, "forge: promoted"),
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
    const causeKey = r.cause ?? "none";
    b.causes[causeKey] = (b.causes[causeKey] ?? 0) + 1;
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

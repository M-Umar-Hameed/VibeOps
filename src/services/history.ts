import { and, asc, count, desc, eq, getTableColumns, ilike, or, sql, type SQL } from "drizzle-orm";
import { db } from "../db/client.js";
import { PAGE, pageAll, rowsPerPage } from "../db/page-all.js";
import type { Db } from "./backup.js";
import { tickets, events, type Ticket, type Event } from "../db/schema.js";
import { NotFoundError } from "./errors.js";
import { blockedByFor, type BlockerInfo } from "./tickets.js";

export async function withBlockedBy<T extends { id: string }>(
  rows: T[],
): Promise<(T & { blockedBy: BlockerInfo[] })[]> {
  const map = await blockedByFor(rows.map((r) => r.id));
  return rows.map((r) => ({ ...r, blockedBy: map.get(r.id) ?? [] }));
}

export async function getTicket(id: string): Promise<Ticket> {
  const [t] = await db.select().from(tickets).where(eq(tickets.id, id)).limit(1);
  if (!t) throw new NotFoundError(`ticket ${id}`);
  return t;
}

export async function getTicketHistory(ticketId: string): Promise<Event[]> {
  const size = await rowsPerPage(db, events, events.changes, eq(events.ticketId, ticketId));
  return pageAll(db, (tx, limit, offset) => tx.select().from(events).where(eq(events.ticketId, ticketId))
    .orderBy(asc(events.at), asc(events.id)).limit(limit).offset(offset), size);
}

export async function listTickets(
  filter: { projectId?: string; status?: string; limit?: number; bodyPreview?: number } = {},
): Promise<Ticket[]> {
  const conds: SQL[] = [];
  if (filter.projectId) conds.push(eq(tickets.projectId, filter.projectId));
  if (filter.status) conds.push(sql`${tickets.status} = ${filter.status}`);
  // Trimmed in SQL so a multi-MB body never leaves the database for a list view.
  const cols = filter.bodyPreview
    ? { ...getTableColumns(tickets), body: sql<string>`left(${tickets.body}, ${filter.bodyPreview}::int)` }
    : getTableColumns(tickets);
  const query = (source: Db) => source.select(cols).from(tickets).where(and(...conds))
    .orderBy(desc(tickets.updatedAt), tickets.id).$dynamic();
  const size = filter.bodyPreview ? PAGE : await rowsPerPage(db, tickets, tickets.body);
  if (filter.limit && filter.limit <= size) return query(db).limit(filter.limit);
  const max = filter.limit || Infinity;
  return pageAll(db, (tx, limit, offset) => query(tx).limit(Math.min(limit, max - offset)).offset(offset), size);
}

// Newest first, so a limit cuts off what is oldest.
export async function searchTickets(term: string, limit?: number, projectId?: string): Promise<Ticket[]> {
  const pattern = `%${term}%`;
  const max = limit && limit > 0 ? limit : Infinity;
  return pageAll(db, (tx, pageLimit, offset) => {
    if (offset >= max) return Promise.resolve([]);
    return tx.select().from(tickets)
      .where(and(projectId ? eq(tickets.projectId, projectId) : undefined, or(ilike(tickets.title, pattern), ilike(tickets.body, pattern))))
      .orderBy(desc(tickets.updatedAt), tickets.id).limit(Math.min(pageLimit, max - offset)).offset(offset);
  }, await rowsPerPage(db, tickets, tickets.body));
}

export type TicketHit = {
  id: string; projectId: string; title: string; status: Ticket["status"]; updatedAt: Date; preview: string;
};

// Title matches first, then newest update. The body is trimmed to a preview in SQL,
// so a multi-MB body never leaves the database. `total` counts every match.
export async function searchTicketsPreview(
  term: string,
  opts: { limit?: number; projectId?: string; status?: string } = {},
): Promise<{ total: number; tickets: TicketHit[] }> {
  const pattern = `%${term.replace(/[\\%_]/g, "\\$&")}%`;
  const conds: (SQL | undefined)[] = [or(ilike(tickets.title, pattern), ilike(tickets.body, pattern))];
  if (opts.projectId) conds.push(eq(tickets.projectId, opts.projectId));
  if (opts.status) conds.push(sql`${tickets.status} = ${opts.status}`);
  const where = and(...conds);
  const at = sql`strpos(lower(${tickets.body}), lower(${term}))`;
  const preview = sql<string>`case when ${at} > 0 then substr(${tickets.body}, greatest(${at} - 100, 1), 300) else left(${tickets.body}, 300) end`;
  const titleFirst = sql`case when ${tickets.title} ilike ${pattern} then 0 else 1 end`;
  const [{ total }] = await db.select({ total: count() }).from(tickets).where(where);
  const rows = await db.select({
    id: tickets.id, projectId: tickets.projectId, title: tickets.title, status: tickets.status, updatedAt: tickets.updatedAt, preview,
  }).from(tickets).where(where).orderBy(titleFirst, desc(tickets.updatedAt), tickets.id)
    .limit(Math.min(opts.limit ?? 20, 50));
  return { total, tickets: rows };
}

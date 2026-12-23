import { and, asc, desc, eq, getTableColumns, ilike, or, sql, type SQL } from "drizzle-orm";
import { db } from "../db/client.js";
import { pageAll } from "../db/page-all.js";
import type { Db } from "./backup.js";
import { tickets, events, type Ticket, type Event } from "../db/schema.js";
import { NotFoundError } from "./errors.js";

export async function getTicket(id: string): Promise<Ticket> {
  const [t] = await db.select().from(tickets).where(eq(tickets.id, id)).limit(1);
  if (!t) throw new NotFoundError(`ticket ${id}`);
  return t;
}

export async function getTicketHistory(ticketId: string): Promise<Event[]> {
  return pageAll(db, (tx, limit, offset) => tx.select().from(events).where(eq(events.ticketId, ticketId))
    .orderBy(asc(events.at), asc(events.id)).limit(limit).offset(offset));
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
  if (filter.limit) return query(db).limit(filter.limit);
  return pageAll(db, (tx, limit, offset) => query(tx).limit(limit).offset(offset));
}

export async function searchTickets(term: string): Promise<Ticket[]> {
  const pattern = `%${term}%`;
  return pageAll(db, (tx, limit, offset) => tx.select().from(tickets)
    .where(or(ilike(tickets.title, pattern), ilike(tickets.body, pattern)))
    .orderBy(tickets.id).limit(limit).offset(offset));
}

import { asc, eq, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { pageAll } from "../db/page-all.js";
import { comments, tickets, events, type Comment } from "../db/schema.js";
import { NotFoundError } from "./errors.js";
import { emitEvent } from "../api/events.js";

// Comment bodies have no size cap, and PGlite breaks on a result of ~16 MiB (see page-all.ts). Small pages
// cost about five times one plain query, so only a ticket near the limit is read in pages. Half
// the limit leaves room for comments that arrive between the two reads.
const ONE_READ_MAX = 8 * 1024 * 1024;
const COMMENT_PAGE = 4;

export async function listComments(ticketId: string): Promise<Comment[]> {
  const ofTicket = eq(comments.ticketId, ticketId);
  const order = [asc(comments.createdAt), asc(comments.id)];
  const [size] = await db.select({ bytes: sql`coalesce(sum(octet_length(${comments.body})), 0)`.mapWith(Number) }).from(comments).where(ofTicket);
  if (size.bytes < ONE_READ_MAX) return db.select().from(comments).where(ofTicket).orderBy(...order);
  return pageAll(db, (tx, limit, offset) => tx.select().from(comments).where(ofTicket)
    .orderBy(...order).limit(limit).offset(offset), COMMENT_PAGE);
}

export async function addComment(
  actorId: string, ticketId: string, body: string,
  kind: "comment" | "plan" | "report" | "review" | "verification" | "diff-summary" | "evidence" | "decision" = "comment",
): Promise<Comment> {
  const added = await db.transaction(async (tx) => {
    const [t] = await tx.select({ id: tickets.id }).from(tickets)
      .where(eq(tickets.id, ticketId)).limit(1);
    if (!t) throw new NotFoundError(`ticket ${ticketId}`);
    const [comment] = await tx.insert(comments)
      .values({ ticketId, authorId: actorId, body, kind }).returning();
    await tx.insert(events).values({
      actorId, ticketId, action: "comment.added",
      changes: { comment: { from: null, to: comment.id } },
    });
    return comment;
  });
  emitEvent("ticket.changed", { id: ticketId });
  return added;
}

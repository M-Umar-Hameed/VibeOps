import { asc, eq } from "drizzle-orm";
import { db } from "../db/client.js";
import { pageAll } from "../db/page-all.js";
import { comments, tickets, events, type Comment } from "../db/schema.js";
import { NotFoundError } from "./errors.js";
import { emitEvent } from "../api/events.js";

// Comment bodies have no size cap. 4 rows keeps a page near 4 MiB for 1 MiB comments,
// under the ~16 MiB PGlite result limit (see page-all.ts).
const COMMENT_PAGE = 4;

export async function listComments(ticketId: string): Promise<Comment[]> {
  return pageAll(db, (tx, limit, offset) => tx.select().from(comments).where(eq(comments.ticketId, ticketId))
    .orderBy(asc(comments.createdAt), asc(comments.id)).limit(limit).offset(offset), COMMENT_PAGE);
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

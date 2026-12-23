import { expect, test } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { db } from "../src/db/client.js";
import { projects, events, comments, tickets } from "../src/db/schema.js";
import { createActor } from "../src/services/actors.js";
import { createTicket } from "../src/services/tickets.js";
import { addComment, listComments } from "../src/services/comments.js";
import { getTicketHistory } from "../src/services/history.js";

async function setupTicket(name: string) {
  const { actor } = await createActor({ name, kind: "agent" });
  const [proj] = await db.insert(projects)
    .values({ key: `p-${Date.now()}-${Math.random()}`, name: "P" }).returning();
  const ticket = await createTicket(actor.id, { projectId: proj.id, title: "T" });
  return { actor, ticket };
}

test("adding a comment records a comment.added event", async () => {
  const { actor } = await createActor({ name: "c", kind: "agent" });
  const [proj] = await db.insert(projects)
    .values({ key: `p-${Date.now()}-${Math.random()}`, name: "P" }).returning();
  const ticket = await createTicket(actor.id, { projectId: proj.id, title: "T" });

  const comment = await addComment(actor.id, ticket.id, "looks broken");
  expect(comment.body).toBe("looks broken");

  const evts = await db.select().from(events).where(eq(events.ticketId, ticket.id));
  expect(evts.map((e) => e.action)).toContain("comment.added");
});

test("adding a comment publishes ticket.changed so an open detail refreshes", async () => {
  const { events: bus } = await import("../src/api/events.js");
  const { actor } = await createActor({ name: "c-emit", kind: "agent" });
  const [proj] = await db.insert(projects)
    .values({ key: `p-${Date.now()}-${Math.random()}`, name: "P" }).returning();
  const ticket = await createTicket(actor.id, { projectId: proj.id, title: "T" });
  const seen: { type: string; payload: { id?: string } }[] = [];
  const on = (e: { type: string; payload: { id?: string } }) => seen.push(e);
  bus.on("event", on);
  try {
    await addComment(actor.id, ticket.id, "live");
    expect(seen.some((e) => e.type === "ticket.changed" && e.payload.id === ticket.id)).toBe(true);
  } finally {
    bus.off("event", on);
  }
});

test("listComments returns every comment of a ticket larger than one result buffer", async () => {
  const { actor, ticket } = await setupTicket("c-big");
  const base = Date.UTC(2026, 0, 1);
  // 24 x ~1 MiB, inserted 4 per statement. Explicit createdAt keeps insert order.
  for (let batch = 0; batch < 6; batch++) {
    await db.insert(comments).values(Array.from({ length: 4 }, (_, j) => {
      const i = batch * 4 + j;
      return {
        ticketId: ticket.id, authorId: actor.id, body: `${i}:` + "x".repeat(1024 * 1024),
        createdAt: new Date(base + i * 1000),
      };
    }));
  }
  const listed = await listComments(ticket.id);
  expect(listed.map((c) => Number(c.body.split(":")[0]))).toEqual([...Array(24).keys()]);
  // The connection must still answer after the large read.
  const after = await db.select({ id: tickets.id }).from(tickets).limit(1);
  expect(after).toHaveLength(1);
}, 55_000);

// Small tickets are read in one query, tickets above 8 MiB in pages of 4; the order must be the same.
test.each([[250, 10], [10, 1024 * 1024]])("listComments orders by time then id: %i comments of %i characters", async (count, size) => {
  const { actor, ticket } = await setupTicket("c-order");
  const createdAt = new Date(Date.UTC(2026, 0, 2));
  const ids = Array.from({ length: count }, () => randomUUID()).sort();
  const rows = [...ids].reverse().map((id) => ({ id, ticketId: ticket.id, authorId: actor.id, body: "x".repeat(size), createdAt }));
  for (let i = 0; i < rows.length; i += 5) await db.insert(comments).values(rows.slice(i, i + 5));
  expect((await listComments(ticket.id)).map((c) => c.id)).toEqual(ids);
});

test("getTicketHistory keeps ticket.created then each comment in time order", async () => {
  const { actor, ticket } = await setupTicket("h-order");
  for (let i = 0; i < 5; i++) await addComment(actor.id, ticket.id, `c${i}`);
  const history = await getTicketHistory(ticket.id);
  expect(history.map((e) => e.action)).toEqual(["ticket.created", ...Array(5).fill("comment.added")]);
  const ats = history.map((e) => e.at.getTime());
  expect(ats).toEqual([...ats].sort((a, b) => a - b));
});

test("getTicketHistory orders events sharing one timestamp by id across a page boundary", async () => {
  const { actor, ticket } = await setupTicket("h-tie");
  const at = new Date(Date.UTC(2026, 0, 3));
  const ids = Array.from({ length: 250 }, () => randomUUID()).sort();
  await db.insert(events).values([...ids].reverse().map((id) => ({
    id, actorId: actor.id, ticketId: ticket.id, action: "bulk.test", at,
  })));
  const history = await getTicketHistory(ticket.id);
  expect(history.filter((e) => e.action === "bulk.test").map((e) => e.id)).toEqual(ids);
});

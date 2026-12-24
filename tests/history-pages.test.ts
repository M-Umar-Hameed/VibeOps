import { expect, test } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { db } from "../src/db/client.js";
import { actors, events, projects, tickets } from "../src/db/schema.js";
import { getTicketHistory } from "../src/services/history.js";

test("ticket history with 24 megabyte events returns all 24 events", async () => {
  const [p] = await db.insert(projects).values({ key: `big-${randomUUID()}`, name: "big" }).returning();
  const [a] = await db.insert(actors).values({ name: `big-${randomUUID()}`, kind: "agent", apiKeyHash: randomUUID() }).returning();
  const [t] = await db.insert(tickets).values({ projectId: p.id, title: "big", body: "big" }).returning({ id: tickets.id });
  const body = "x".repeat(950_000);
  try {
    for (let i = 0; i < 24; i++) {
      await db.insert(events).values({ actorId: a.id, ticketId: t.id, action: "ticket.updated", changes: { body: { from: null, to: body } } });
    }
    expect(await getTicketHistory(t.id)).toHaveLength(24);
  } finally {
    await db.delete(events).where(eq(events.ticketId, t.id));
    await db.delete(tickets).where(eq(tickets.projectId, p.id));
  }
}, 120_000);

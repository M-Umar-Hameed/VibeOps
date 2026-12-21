import { expect, test } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "../src/db/client.js";
import { projects, events } from "../src/db/schema.js";
import { createActor } from "../src/services/actors.js";
import { createTicket } from "../src/services/tickets.js";
import { addComment } from "../src/services/comments.js";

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

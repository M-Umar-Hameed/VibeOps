import { expect, test } from "vitest";
import { db } from "../src/db/client.js";
import { projects, tickets } from "../src/db/schema.js";
import { createActor } from "../src/services/actors.js";
import { createTicket, updateTicket } from "../src/services/tickets.js";
import { getTicketHistory, listTickets, searchTickets } from "../src/services/history.js";

test("history replays create then update in order", async () => {
  const { actor } = await createActor({ name: "h", kind: "human" });
  const [proj] = await db.insert(projects)
    .values({ key: `p-${Date.now()}-${Math.random()}`, name: "P" }).returning();
  const ticket = await createTicket(actor.id, { projectId: proj.id, title: "Searchable widget" });
  await updateTicket(actor.id, ticket.id, 1, { status: "closed" });

  const history = await getTicketHistory(ticket.id);
  expect(history.map((e) => e.action)).toEqual(["ticket.created", "ticket.updated"]);

  const found = await searchTickets("widget");
  expect(found.some((t) => t.id === ticket.id)).toBe(true);
});

test("listing and searching more tickets than one PGlite result can hold returns them all", { timeout: 120_000 }, async () => {
  const [proj] = await db.insert(projects)
    .values({ key: `big-${Date.now()}-${Math.random()}`, name: "Big" }).returning();
  const body = "y".repeat(20 * 1024);
  for (let i = 0; i < 20; i++) {
    await db.insert(tickets).values(Array.from({ length: 50 }, (_, j) => ({ projectId: proj.id, title: `bulk ${i}-${j}`, body })));
  }
  const listed = await listTickets({ projectId: proj.id });
  expect(listed.length).toBe(1000);
  expect(new Set(listed.map((t) => t.id)).size).toBe(1000);
  expect((await searchTickets("bulk ")).filter((t) => t.projectId === proj.id).length).toBe(1000);
  expect((await listTickets({ projectId: proj.id, limit: 5 })).length).toBe(5);
});

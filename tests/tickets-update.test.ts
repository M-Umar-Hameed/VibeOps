import { expect, test } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "../src/db/client.js";
import { projects, events, tickets } from "../src/db/schema.js";
import { createActor } from "../src/services/actors.js";
import { createTicket, updateTicket } from "../src/services/tickets.js";
import { StaleVersionError, ForbiddenError } from "../src/services/errors.js";

async function setup(role = "member", requiresVerification = false) {
  const { actor } = await createActor({ name: "u", kind: "human", role });
  const [proj] = await db.insert(projects)
    .values({ key: `p-${Date.now()}-${Math.random()}`, name: "P" }).returning();
  const ticket = await createTicket(actor.id, { projectId: proj.id, title: "T", requiresVerification });
  return { actor, ticket };
}

test("update bumps version and records field changes", async () => {
  const { actor, ticket } = await setup();
  const updated = await updateTicket(actor.id, ticket.id, ticket.version, { status: "in_progress" });
  expect(updated.version).toBe(2);
  expect(updated.status).toBe("in_progress");

  const rows = await db.select().from(events).where(eq(events.ticketId, ticket.id));
  const updateRow = rows.find((r) => r.action === "ticket.updated");
  expect(updateRow).toBeDefined();
  expect(updateRow!.changes).toEqual({ status: { from: "open", to: "in_progress" } });
});

test("concurrent stale update is rejected", async () => {
  const { actor, ticket } = await setup();
  await updateTicket(actor.id, ticket.id, 1, { title: "A" }); // now version 2
  await expect(
    updateTicket(actor.id, ticket.id, 1, { title: "B" }), // still expects 1 -> stale
  ).rejects.toBeInstanceOf(StaleVersionError);
});

test("update ignores unwhitelisted fields (mass-assignment protection)", async () => {
  const { actor, ticket } = await setup();
  const originalCreatedAt = ticket.createdAt;
  const originalProjectId = ticket.projectId;

  const updated = await updateTicket(actor.id, ticket.id, ticket.version, {
    title: "new",
    createdAt: new Date(0),
    projectId: "00000000-0000-0000-0000-000000000000",
  } as any);

  expect(updated.title).toBe("new");
  expect(updated.createdAt).toEqual(originalCreatedAt);
  expect(updated.projectId).toBe(originalProjectId);

  const rows = await db.select().from(events).where(eq(events.ticketId, ticket.id));
  const updateRow = rows.find((r) => r.action === "ticket.updated");
  expect(updateRow).toBeDefined();
  expect(updateRow!.changes).toEqual({ title: { from: "T", to: "new" } });
});

test("a member cannot switch off requiresVerification", async () => {
  const { actor, ticket } = await setup("member", true);
  await expect(
    updateTicket(actor.id, ticket.id, ticket.version, { requiresVerification: false }),
  ).rejects.toBeInstanceOf(ForbiddenError);
  // Same update that also closes: the flag must not be cleared before the close gate runs.
  await expect(
    updateTicket(actor.id, ticket.id, ticket.version, { requiresVerification: false, status: "closed" }),
  ).rejects.toBeInstanceOf(ForbiddenError);

  const [row] = await db.select().from(tickets).where(eq(tickets.id, ticket.id));
  expect(row.requiresVerification).toBe(true);
  expect(row.status).not.toBe("closed");
});

test("an admin can switch it off", async () => {
  const { actor, ticket } = await setup("admin", true);
  const updated = await updateTicket(actor.id, ticket.id, ticket.version, { requiresVerification: false });
  expect(updated.requiresVerification).toBe(false);
});

test("a member can switch it on", async () => {
  const { actor, ticket } = await setup("member", false);
  const updated = await updateTicket(actor.id, ticket.id, ticket.version, { requiresVerification: true });
  expect(updated.requiresVerification).toBe(true);
});

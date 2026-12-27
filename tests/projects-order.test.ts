import { describe, it, expect } from "vitest";
import { eq, inArray } from "drizzle-orm";
import { db } from "../src/db/client.js";
import { projects, tickets, chatSessions } from "../src/db/schema.js";
import { createActor } from "../src/services/actors.js";
import { createProject, listProjects } from "../src/services/projects.js";
import { createTicket, updateTicket } from "../src/services/tickets.js";

const DAY = 86_400_000;

function uniq(prefix: string) {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

describe("listProjects order", () => {
  it("puts the project in use first, then the one with a ticket, then the untouched one; each carries lastUsed", async () => {
    const { actor } = await createActor({ name: uniq("order-actor"), kind: "agent" });
    const untouched = await createProject({ key: uniq("ord-u").toLowerCase(), name: uniq("Untouched") });
    const withTicket = await createProject({ key: uniq("ord-t").toLowerCase(), name: uniq("With Ticket") });
    const withChat = await createProject({ key: uniq("ord-c").toLowerCase(), name: uniq("With Chat") });
    // Fixed times, so the order does not depend on the clock within one millisecond.
    const base = Date.now() - 10 * DAY;
    await db.update(projects).set({ createdAt: new Date(base) }).where(inArray(projects.id, [untouched.id, withTicket.id, withChat.id]));

    const ticket = await createTicket(actor.id, { projectId: withTicket.id, title: "Old work" });
    await db.update(tickets).set({ updatedAt: new Date(base + DAY) }).where(eq(tickets.id, ticket.id));
    await db.insert(chatSessions).values({ title: "Recent", projectId: withChat.id, updatedAt: new Date(base + 2 * DAY) });

    const mine = async () => (await listProjects()).filter((p) => [untouched.id, withTicket.id, withChat.id].includes(p.id));
    const first = await mine();
    expect(first.map((p) => p.id)).toEqual([withChat.id, withTicket.id, untouched.id]);
    expect(first.map((p) => p.lastUsed)).toEqual([
      new Date(base + 2 * DAY).toISOString(),
      new Date(base + DAY).toISOString(),
      new Date(base).toISOString(),
    ]);

    await updateTicket(actor.id, ticket.id, ticket.version, { title: "Changed now" });
    expect((await mine())[0].id).toBe(withTicket.id);
  });
});

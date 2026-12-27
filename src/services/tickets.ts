import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { tickets, events, comments, actors, projects, ticketBlockers, type Ticket } from "../db/schema.js";
import { NotFoundError, StaleVersionError, ConflictError, ForbiddenError, ValidationError } from "./errors.js";
import { parseVerification } from "../relay/prompts.js";
import { gateDirectiveLines } from "../forge/policy.js";
import { emitEvent } from "../api/events.js";

type Executor = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];

export type BlockerInfo = { id: string; title: string; status: Ticket["status"] };

// One query for all requested ticket ids.
export async function blockedByFor(ids: string[], executor: Executor = db): Promise<Map<string, BlockerInfo[]>> {
  const map = new Map<string, BlockerInfo[]>();
  if (!ids.length) return map;
  const rows = await executor
    .select({
      ticketId: ticketBlockers.ticketId,
      id: tickets.id,
      title: tickets.title,
      status: tickets.status,
    })
    .from(ticketBlockers)
    .innerJoin(tickets, eq(tickets.id, ticketBlockers.blockedById))
    .where(inArray(ticketBlockers.ticketId, ids))
    .orderBy(asc(ticketBlockers.createdAt), asc(tickets.id));
  for (const r of rows) {
    let list = map.get(r.ticketId);
    if (!list) { list = []; map.set(r.ticketId, list); }
    list.push({ id: r.id, title: r.title, status: r.status });
  }
  return map;
}

async function assertNoCycle(tx: Executor, ticketId: string, blockerId: string): Promise<void> {
  if (ticketId === blockerId) throw new ValidationError("a ticket cannot block itself");
  const edges = await tx.select({
    ticketId: ticketBlockers.ticketId,
    blockedById: ticketBlockers.blockedById,
  }).from(ticketBlockers);
  const adj = new Map<string, string[]>();
  for (const e of edges) {
    let list = adj.get(e.ticketId);
    if (!list) { list = []; adj.set(e.ticketId, list); }
    list.push(e.blockedById);
  }
  const visited = new Set<string>();
  const path: string[] = [];
  const dfs = (cur: string): string[] | null => {
    if (cur === ticketId) return [...path, cur];
    if (visited.has(cur)) return null;
    visited.add(cur);
    path.push(cur);
    for (const next of adj.get(cur) ?? []) {
      const hit = dfs(next);
      if (hit) return hit;
    }
    path.pop();
    return null;
  };
  const found = dfs(blockerId);
  if (!found) return;
  const cycleIds = [ticketId, ...found];
  const rows = await tx.select({ id: tickets.id, title: tickets.title }).from(tickets)
    .where(inArray(tickets.id, [...new Set(cycleIds)]));
  const titles = new Map(rows.map((r) => [r.id, r.title]));
  throw new ValidationError(`circle: ${cycleIds.map((i) => titles.get(i) ?? i).join(" -> ")}`);
}

async function setBlockers(tx: Executor, ticketId: string, ids: string[]): Promise<string[]> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext('ticket_blockers'))`);
  const unique = [...new Set(ids)];
  if (unique.length) {
    const found = await tx.select({ id: tickets.id }).from(tickets).where(inArray(tickets.id, unique));
    const foundSet = new Set(found.map((r) => r.id));
    const missing = unique.find((i) => !foundSet.has(i));
    if (missing) throw new NotFoundError(`ticket ${missing}`);
  }
  await tx.delete(ticketBlockers).where(eq(ticketBlockers.ticketId, ticketId));
  for (const bid of unique) {
    await assertNoCycle(tx, ticketId, bid);
    await tx.insert(ticketBlockers).values({ ticketId, blockedById: bid });
  }
  return unique;
}

export async function addBlocker(actorId: string, ticketId: string, blockerId: string): Promise<BlockerInfo[]> {
  if (ticketId === blockerId) throw new ValidationError("a ticket cannot block itself");
  let inserted = false;
  const list = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('ticket_blockers'))`);
    const found = await tx.select({ id: tickets.id }).from(tickets)
      .where(inArray(tickets.id, [ticketId, blockerId]));
    const foundSet = new Set(found.map((r) => r.id));
    if (!foundSet.has(ticketId)) throw new NotFoundError(`ticket ${ticketId}`);
    if (!foundSet.has(blockerId)) throw new NotFoundError(`ticket ${blockerId}`);
    await assertNoCycle(tx, ticketId, blockerId);
    const rows = await tx.insert(ticketBlockers)
      .values({ ticketId, blockedById: blockerId })
      .onConflictDoNothing()
      .returning();
    if (rows.length) {
      inserted = true;
      await tx.insert(events).values({
        actorId, ticketId, action: "ticket.updated",
        changes: { blockedBy: { from: null, to: blockerId } },
      });
    }
    return (await blockedByFor([ticketId], tx)).get(ticketId) ?? [];
  });
  if (inserted) emitEvent("ticket.changed", { id: ticketId });
  return list;
}

export async function removeBlocker(actorId: string, ticketId: string, blockerId: string): Promise<BlockerInfo[]> {
  let removed = false;
  const list = await db.transaction(async (tx) => {
    const [t] = await tx.select({ id: tickets.id }).from(tickets).where(eq(tickets.id, ticketId)).limit(1);
    if (!t) throw new NotFoundError(`ticket ${ticketId}`);
    const deleted = await tx.delete(ticketBlockers)
      .where(and(eq(ticketBlockers.ticketId, ticketId), eq(ticketBlockers.blockedById, blockerId)))
      .returning();
    if (deleted.length) {
      removed = true;
      await tx.insert(events).values({
        actorId, ticketId, action: "ticket.updated",
        changes: { blockedBy: { from: blockerId, to: null } },
      });
    }
    return (await blockedByFor([ticketId], tx)).get(ticketId) ?? [];
  });
  if (removed) emitEvent("ticket.changed", { id: ticketId });
  return list;
}

// Gate directives in a body (GATE-OVERRIDE, ALLOW-PROTECTED, ALLOW-FILES, EXPORT-TO, FAST-PATH) switch
// review gates off. Members and inbound sync write bodies too, so a directive
// the current body does not already carry needs an admin actor. REST, MCP and
// sync all come through here, so this is the one place to check.
async function assertDirectivesAllowed(tx: Executor, actorId: string, before: string, after: string): Promise<void> {
  const had = new Set(gateDirectiveLines(before));
  const added = gateDirectiveLines(after).filter((l) => !had.has(l));
  if (!added.length) return;
  const [actor] = await tx.select({ role: actors.role }).from(actors).where(eq(actors.id, actorId)).limit(1);
  if (actor?.role === "admin") return;
  const names = [...new Set(added.map((l) => {
    const i = l.indexOf(":");
    return (i < 0 ? l : l.slice(0, i)).toUpperCase();
  }))].join(", ");
  throw new ForbiddenError(`gate directives (${names}) in a ticket body require an admin actor`);
}

export async function createTicket(
  actorId: string,
  input: {
    projectId: string; title: string; body?: string;
    priority?: "low" | "normal" | "high"; assigneeId?: string;
    status?: "open" | "in_progress" | "closed" | "planned" | "review";
    requiresVerification?: boolean;
    blockedBy?: string[];
  },
  executor: Executor = db,
): Promise<Ticket> {
  const created = await executor.transaction(async (tx) => {
    const [proj] = await tx.select({ id: projects.id }).from(projects)
      .where(eq(projects.id, input.projectId)).limit(1);
    if (!proj) throw new NotFoundError(`project not found: ${input.projectId}`);
    if (input.body) await assertDirectivesAllowed(tx, actorId, "", input.body);
    const [ticket] = await tx.insert(tickets).values({
      projectId: input.projectId, title: input.title, body: input.body ?? "",
      priority: input.priority ?? "normal", assigneeId: input.assigneeId, status: input.status,
      requiresVerification: input.requiresVerification ?? false,
    }).returning();
    if (input.blockedBy?.length) {
      await setBlockers(tx, ticket.id, input.blockedBy);
    }
    await tx.insert(events).values({
      actorId, ticketId: ticket.id, action: "ticket.created",
      changes: { title: { from: null, to: ticket.title } },
    });
    return ticket;
  });
  emitEvent("ticket.changed", { id: created.id, status: created.status });
  return created;
}

export async function updateTicket(
  actorId: string,
  id: string,
  expectedVersion: number,
  patch: Partial<{
    title: string; body: string;
    status: "open" | "in_progress" | "closed" | "planned" | "review";
    priority: "low" | "normal" | "high";
    assigneeId: string | null;
    requiresVerification: boolean;
    blockedBy: string[];
  }>,
): Promise<Ticket> {
  const result = await db.transaction(async (tx) => {
    const [current] = await tx.select().from(tickets).where(eq(tickets.id, id)).limit(1);
    if (!current) throw new NotFoundError(`ticket ${id}`);
    if (current.version !== expectedVersion) {
      throw new StaleVersionError(expectedVersion, current.version);
    }
    if (patch.body !== undefined) await assertDirectivesAllowed(tx, actorId, current.body ?? "", patch.body);
    // Switching verification off skips the close gate below, so only an admin may do it. Turning it on is open to all.
    if (patch.requiresVerification === false && current.requiresVerification) {
      const [actor] = await tx.select({ role: actors.role }).from(actors).where(eq(actors.id, actorId)).limit(1);
      if (actor?.role !== "admin") throw new ForbiddenError("switching off requiresVerification requires an admin actor");
    }

    if (patch.status === "closed" && current.requiresVerification) {
      const authzRows = await tx.select({ body: comments.body }).from(comments)
        .innerJoin(actors, eq(actors.id, comments.authorId))
        .where(and(eq(comments.ticketId, id), eq(comments.kind, "verification"), eq(actors.role, "admin")));
      
      const verified = authzRows.some(row => parseVerification(row.body).pass);
      if (!verified) throw new ConflictError("verification required before close");
    }

    // Whitelist editable fields so a caller can't mass-assign columns like createdAt/projectId.
    const ALLOWED = ["title", "body", "status", "priority", "assigneeId", "requiresVerification"] as const;
    const clean = Object.fromEntries(
      Object.entries(patch).filter(([k]) => (ALLOWED as readonly string[]).includes(k)),
    );

    const changes: Record<string, { from: unknown; to: unknown }> = {};
    for (const [k, v] of Object.entries(clean)) {
      if (v !== undefined && (current as Record<string, unknown>)[k] !== v) {
        changes[k] = { from: (current as Record<string, unknown>)[k], to: v };
      }
    }

    if (patch.blockedBy !== undefined) {
      const prevIds = (await tx.select({ id: ticketBlockers.blockedById }).from(ticketBlockers)
        .where(eq(ticketBlockers.ticketId, id))).map((r) => r.id).sort();
      const nextIds = (await setBlockers(tx, id, patch.blockedBy)).slice().sort();
      if (prevIds.length !== nextIds.length || prevIds.some((v, i) => v !== nextIds[i])) {
        changes.blockedBy = { from: prevIds, to: nextIds };
      }
    }

    // Guarded UPDATE: version in WHERE closes the check-then-write race.
    const [updated] = await tx.update(tickets)
      .set({ ...clean, version: current.version + 1, updatedAt: new Date() })
      .where(and(eq(tickets.id, id), eq(tickets.version, expectedVersion)))
      .returning();
    if (!updated) throw new StaleVersionError(expectedVersion, current.version);

    await tx.insert(events).values({
      actorId, ticketId: id, action: "ticket.updated", changes,
    });
    return updated;
  });
  emitEvent("ticket.changed", { id: result.id, status: result.status });
  return result;
}

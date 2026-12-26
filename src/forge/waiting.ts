import { and, asc, eq, inArray, ne } from "drizzle-orm";
import { db } from "../db/client.js";
import { forgeWaitingStarts, ticketBlockers, tickets, type ForgeWaitingOpts } from "../db/schema.js";
import { loadRelayConfig } from "../relay/config.js";
import { startPipeline } from "./runs.js";
import { addComment } from "../services/comments.js";
import { ConflictError, publicMessage } from "../services/errors.js";
import { emitEvent, events } from "../api/events.js";

export type OpenBlocker = { id: string; title: string };
export type WaitingStarter = (actorId: string, ticketId: string, opts: ForgeWaitingOpts) => Promise<unknown>;

export async function openBlockers(ticketId: string): Promise<OpenBlocker[]> {
  return db
    .select({ id: tickets.id, title: tickets.title })
    .from(ticketBlockers)
    .innerJoin(tickets, eq(tickets.id, ticketBlockers.blockedById))
    .where(and(eq(ticketBlockers.ticketId, ticketId), ne(tickets.status, "closed")))
    .orderBy(asc(ticketBlockers.createdAt), asc(tickets.id));
}

export async function hasWaitingStart(ticketId: string): Promise<boolean> {
  const rows = await db
    .select({ ticketId: forgeWaitingStarts.ticketId })
    .from(forgeWaitingStarts)
    .where(eq(forgeWaitingStarts.ticketId, ticketId))
    .limit(1);
  return rows.length > 0;
}

export async function waitingTicketIds(ids: string[]): Promise<Set<string>> {
  if (!ids.length) return new Set();
  const rows = await db
    .select({ ticketId: forgeWaitingStarts.ticketId })
    .from(forgeWaitingStarts)
    .where(inArray(forgeWaitingStarts.ticketId, ids));
  return new Set(rows.map((r) => r.ticketId));
}

export async function queueStart(actorId: string, ticketId: string, opts: ForgeWaitingOpts): Promise<void> {
  await db
    .insert(forgeWaitingStarts)
    .values({ ticketId, actorId, opts, createdAt: new Date() })
    .onConflictDoUpdate({
      target: forgeWaitingStarts.ticketId,
      set: { actorId, opts, createdAt: new Date() },
    });
  emitEvent("ticket.changed", { id: ticketId });
}

export async function takeBack(ticketId: string): Promise<boolean> {
  const deleted = await db
    .delete(forgeWaitingStarts)
    .where(eq(forgeWaitingStarts.ticketId, ticketId))
    .returning({ ticketId: forgeWaitingStarts.ticketId });
  if (deleted.length) {
    emitEvent("ticket.changed", { id: ticketId });
    return true;
  }
  return false;
}

const defaultStarter: WaitingStarter = (actorId, ticketId, opts) =>
  startPipeline(actorId, loadRelayConfig(process.env.VIBEOPS_RELAY_CONFIG), { ticketId, ...opts });

// Runs waiting starts whose blockers are all closed. Leaves a row in place on
// ConflictError so concurrency limits stay in force and a later sweep retries.
export async function releaseWaiting(start: WaitingStarter = defaultStarter): Promise<string[]> {
  const rows = await db
    .select()
    .from(forgeWaitingStarts)
    .orderBy(asc(forgeWaitingStarts.createdAt));
  const started: string[] = [];
  for (const row of rows) {
    const [t] = await db.select({ status: tickets.status }).from(tickets)
      .where(eq(tickets.id, row.ticketId)).limit(1);
    if (!t || t.status === "closed") {
      await db.delete(forgeWaitingStarts).where(eq(forgeWaitingStarts.ticketId, row.ticketId));
      continue;
    }
    const blocking = await openBlockers(row.ticketId);
    if (blocking.length) continue;
    try {
      await start(row.actorId, row.ticketId, row.opts);
      await db.delete(forgeWaitingStarts).where(eq(forgeWaitingStarts.ticketId, row.ticketId));
      started.push(row.ticketId);
      emitEvent("ticket.changed", { id: row.ticketId });
    } catch (e) {
      if (e instanceof ConflictError) continue;
      await db.delete(forgeWaitingStarts).where(eq(forgeWaitingStarts.ticketId, row.ticketId));
      await addComment(row.actorId, row.ticketId, `forge: waiting start failed: ${publicMessage(e)}`, "comment").catch(() => {});
      emitEvent("ticket.changed", { id: row.ticketId });
    }
  }
  return started;
}

let watching = false;
let sweeping = false;
let sweepAgain = false;

export function watchWaiting(start: WaitingStarter = defaultStarter): void {
  if (watching) return;
  watching = true;
  const trigger = () => {
    if (sweeping) { sweepAgain = true; return; }
    sweeping = true;
    void (async () => {
      try {
        do {
          sweepAgain = false;
          await releaseWaiting(start);
        } while (sweepAgain);
      } catch (e) {
        console.warn(`forge: waiting sweep failed: ${(e as Error).message}`);
      } finally {
        sweeping = false;
      }
    })();
  };
  events.on("event", (e: { type: string; payload?: unknown }) => {
    if (e.type === "run.settled") { trigger(); return; }
    if (e.type === "ticket.changed" && (e.payload as { status?: string } | undefined)?.status === "closed") {
      trigger();
    }
  });
  trigger();
}

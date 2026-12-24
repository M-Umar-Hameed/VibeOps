import { sql } from "drizzle-orm";
import { db } from "./client.js";
import { getSetting, setSetting } from "../services/settings.js";
import { emitEvent } from "../api/events.js";
import { idleMs } from "../api/activity.js";

const DAY = 24 * 60 * 60_000;
const QUIET_MS = 10 * 60_000;

// It blocks every request for seconds to minutes: a day after the last one it waits for a quiet
// time, after 14 days it runs in any case (not for one that never ran).
export function cleanupDue(last: number, now: number, idle: number): boolean {
  const age = now - last;
  return (age >= DAY && idle >= QUIET_MS) || (last > 0 && age >= 14 * DAY);
}

// PGlite has no autovacuum: without this, tables and indexes only grow and the planner has no statistics.
export async function cleanupIfDue(now = new Date(), idle = idleMs()): Promise<boolean> {
  if (!cleanupDue(Number(await getSetting("db.lastCleanup")) || 0, now.getTime(), idle)) return false;
  const { listRuns } = await import("../forge/run-queries.js");
  if (listRuns().some((r) => r.status === "running")) return false;
  const start = Date.now();
  emitEvent("database.cleanup", { running: true });
  try {
    // The event has to reach the app before the database stops answering.
    await new Promise((r) => setTimeout(r, 250));
    await db.execute(sql`VACUUM (ANALYZE)`);
  } finally {
    emitEvent("database.cleanup", { running: false });
  }
  await setSetting("db.lastCleanup", String(now.getTime()));
  console.log(`database clean-up: ${((Date.now() - start) / 1000).toFixed(1)} s`);
  return true;
}

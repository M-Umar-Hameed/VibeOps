import { sql } from "drizzle-orm";
import { db } from "./client.js";
import { getSetting, setSetting } from "../services/settings.js";

const DAY = 24 * 60 * 60_000;

// Between 2 and 5 o'clock when the last one is a day old, at any time when it is a week old: it blocks the database for some seconds.
export function cleanupDue(last: number, now: Date): boolean {
  const age = now.getTime() - last;
  return age > 7 * DAY || (age > DAY && now.getHours() >= 2 && now.getHours() < 5);
}

// PGlite has no autovacuum: without this, tables and indexes only grow and the planner has no statistics.
export async function cleanupIfDue(now = new Date()): Promise<boolean> {
  if (!cleanupDue(Number(await getSetting("db.lastCleanup")) || 0, now)) return false;
  const start = Date.now();
  await db.execute(sql`VACUUM (ANALYZE)`);
  await setSetting("db.lastCleanup", String(now.getTime()));
  console.log(`database clean-up: ${((Date.now() - start) / 1000).toFixed(1)} s`);
  return true;
}

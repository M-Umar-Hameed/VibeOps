import { expect, test } from "vitest";
import { sql } from "drizzle-orm";
import { cleanupDue, cleanupIfDue } from "../src/db/cleanup.js";
import { db } from "../src/db/client.js";
import { getSetting, setSetting } from "../src/services/settings.js";

const HOUR = 60 * 60_000;

test("cleanupDue: never cleaned is due", () => {
  expect(cleanupDue(0, new Date(2026, 11, 24, 14))).toBe(true);
});

test("cleanupDue: one hour old at 3 o'clock is not due", () => {
  const now = new Date(2026, 11, 24, 3);
  expect(cleanupDue(now.getTime() - HOUR, now)).toBe(false);
});

test("cleanupDue: 25 hours old at 3 o'clock is due", () => {
  const now = new Date(2026, 11, 24, 3);
  expect(cleanupDue(now.getTime() - 25 * HOUR, now)).toBe(true);
});

test("cleanupDue: 25 hours old at 14 o'clock is not due", () => {
  const now = new Date(2026, 11, 24, 14);
  expect(cleanupDue(now.getTime() - 25 * HOUR, now)).toBe(false);
});

test("cleanupDue: 8 days old at 14 o'clock is due", () => {
  const now = new Date(2026, 11, 24, 14);
  expect(cleanupDue(now.getTime() - 8 * 24 * HOUR, now)).toBe(true);
});

test("cleanupIfDue vacuums once and stores the time", async () => {
  await setSetting("db.lastCleanup", "0");
  const now = new Date(2026, 11, 24, 14);

  expect(await cleanupIfDue(now)).toBe(true);
  expect(await getSetting("db.lastCleanup")).toBe(String(now.getTime()));
  expect(await cleanupIfDue(now)).toBe(false);

  const res: unknown = await db.execute(sql`select reltuples from pg_class where relname = 'settings'`);
  const rows = (Array.isArray(res) ? res : (res as { rows: unknown[] }).rows) as { reltuples: number }[];
  expect(rows.length).toBe(1);
  expect(Number(rows[0].reltuples)).not.toBe(-1);
});

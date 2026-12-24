import { expect, test, vi } from "vitest";
import { sql } from "drizzle-orm";
import { cleanupDue, cleanupIfDue } from "../src/db/cleanup.js";
import { db } from "../src/db/client.js";
import { getSetting, setSetting } from "../src/services/settings.js";
import { events } from "../src/api/events.js";
import * as runQueries from "../src/forge/run-queries.js";
import { idleMs, noteWork } from "../src/api/activity.js";
import { app } from "../src/api/app.js";
import { createActor } from "../src/services/actors.js";

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const NOW = new Date(2026, 11, 24, 14).getTime();

test("cleanupDue: a day old waits for 10 quiet minutes, 14 days old does not wait", () => {
  expect(cleanupDue(NOW - 23 * 60 * MIN, NOW, 60 * MIN)).toBe(false);
  expect(cleanupDue(NOW - DAY, NOW, 9 * MIN)).toBe(false);
  expect(cleanupDue(NOW - DAY, NOW, 10 * MIN)).toBe(true);
  expect(cleanupDue(NOW - 13 * DAY, NOW, 0)).toBe(false);
  expect(cleanupDue(NOW - 14 * DAY, NOW, 0)).toBe(true);
  expect(cleanupDue(0, NOW, 0)).toBe(false);
  expect(cleanupDue(0, NOW, 10 * MIN)).toBe(true);
});

test("cleanupIfDue tells the app before and after, and vacuums once", async () => {
  await setSetting("db.lastCleanup", "0");
  const seen: unknown[] = [];
  const on = (e: { type: string; payload: unknown }) => { if (e.type === "database.cleanup") seen.push(e.payload); };
  events.on("event", on);
  const now = new Date(NOW);

  expect(await cleanupIfDue(now, 10 * MIN)).toBe(true);
  events.off("event", on);
  expect(seen).toEqual([{ running: true }, { running: false }]);
  expect(await getSetting("db.lastCleanup")).toBe(String(NOW));
  expect(await cleanupIfDue(now, 10 * MIN)).toBe(false);

  const res: unknown = await db.execute(sql`select reltuples from pg_class where relname = 'settings'`);
  const rows = (Array.isArray(res) ? res : (res as { rows: unknown[] }).rows) as { reltuples: number }[];
  expect(rows.length).toBe(1);
  expect(Number(rows[0].reltuples)).not.toBe(-1);
});

test("cleanupIfDue does nothing while a Forge run is active", async () => {
  await setSetting("db.lastCleanup", "0");
  const spy = vi.spyOn(runQueries, "listRuns").mockReturnValue([{ status: "running" }] as never);
  expect(await cleanupIfDue(new Date(NOW), 10 * MIN)).toBe(false);
  expect(await getSetting("db.lastCleanup")).toBe("0");
  spy.mockRestore();
});

test("work is a write or a search, not the reads of the app in the background", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  noteWork("POST", "/tickets");
  vi.setSystemTime(Date.now() + 5 * MIN);
  noteWork("GET", "/tickets");
  noteWork("OPTIONS", "/recall");
  expect(idleMs()).toBe(5 * MIN);
  noteWork("GET", "/recall");
  expect(idleMs()).toBe(0);
  vi.useRealTimers();
  noteWork("POST", "/tickets"); // back to the real clock

  const { apiKey } = await createActor({ name: `idle-${Date.now()}`, kind: "human", role: "admin" });
  const h = { Authorization: `Bearer ${apiKey}` };
  await new Promise((r) => setTimeout(r, 60));
  await app.request("/projects", { headers: h });
  expect(idleMs()).toBeGreaterThanOrEqual(50);
  await app.request("/tickets", { method: "POST", headers: h, body: "{}" });
  expect(idleMs()).toBeLessThan(50);
});

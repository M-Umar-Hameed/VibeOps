import { expect, test, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { db } from "../src/db/client.js";
import { actors, chatMessages, chatSessions, events, projects, tickets } from "../src/db/schema.js";
import { pruneBackups, readExport, writeBackup } from "../src/services/backup.js";
import { readBackupStatus } from "../src/services/offsite.js";
import { listTickets, searchTickets } from "../src/services/history.js";
import { freshDb } from "./helpers/fresh-db.js";

const dir = () => mkdtempSync(join(tmpdir(), "vibeops-export-"));
const stamp = (day: string, time = "01-00-00") => `2026-11-${day}T${time}-000Z`;
const file = (day: string, time?: string) => `export-${stamp(day, time)}.json`;

test("tickets and events of a megabyte each can be listed, searched and exported", async () => {
  const [p] = await db.insert(projects).values({ key: `big-${randomUUID()}`, name: "big" }).returning();
  const [a] = await db.insert(actors).values({ name: `big-${randomUUID()}`, kind: "agent", apiKeyHash: randomUUID() }).returning();
  const marker = `bigmarker${randomUUID().slice(0, 8)}`;
  const body = marker + "x".repeat(950_000);
  const ids: string[] = [];
  try {
    for (let i = 0; i < 24; i++) {
      const [t] = await db.insert(tickets).values({ projectId: p.id, title: `t${i}`, body }).returning({ id: tickets.id });
      ids.push(t.id);
      await db.insert(events).values({ actorId: a.id, ticketId: t.id, action: "ticket.updated", changes: { body: { from: null, to: body } } });
    }
    expect(await listTickets({ projectId: p.id })).toHaveLength(24);
    expect(await listTickets({ projectId: p.id, limit: 20 })).toHaveLength(20);
    expect(await searchTickets(marker)).toHaveLength(24);
    const r = await writeBackup(stamp("01"), db as any, dir());
    expect(r.counts.tickets).toBeGreaterThanOrEqual(24);
  } finally {
    await db.delete(events).where(inArray(events.ticketId, ids));
    await db.delete(tickets).where(eq(tickets.projectId, p.id));
  }
}, 120_000);

test("an export that cannot be written keeps the old ones and is noted until one works", async () => {
  const src = await freshDb();
  const out = dir();
  writeFileSync(join(out, file("01")), "{}");
  mkdirSync(join(out, `${file("02")}.gz.tmp`));
  await expect(writeBackup(stamp("02"), src.d, out)).rejects.toThrow();
  expect(existsSync(join(out, file("01")))).toBe(true);
  expect(existsSync(join(out, `${file("02")}.gz`))).toBe(false);
  expect(readBackupStatus().lastExportError?.error).toBeTruthy();

  await writeBackup(stamp("03"), src.d, out);
  expect(readBackupStatus().lastExportError).toBeNull();
  expect(existsSync(join(out, `${file("03")}.gz.tmp`))).toBe(false);
  expect(readExport(join(out, `${file("03")}.gz`)).tickets).toEqual([]);
  await src.client.close();
});

test("an empty export file does not take the place of the good one of its day", () => {
  const out = dir();
  writeFileSync(join(out, file("21", "01-00-00")), "{}");
  writeFileSync(join(out, file("21", "09-00-00")), "");
  // One left by a killed server, one that is being written.
  writeFileSync(join(out, `${file("21", "10-00-00")}.tmp`), "{");
  writeFileSync(join(out, `${file("21", "11-00-00")}.tmp`), "{");
  utimesSync(join(out, `${file("21", "10-00-00")}.tmp`), 1, 1);
  pruneBackups(out, { recent: 1, days: 1, weeks: 0 });
  expect(readdirSync(out).sort()).toEqual([file("21", "01-00-00"), `${file("21", "11-00-00")}.tmp`]);
});

test("an owner who only chats has old exports pruned", async () => {
  const src = await freshDb();
  const [s] = await src.d.insert(chatSessions).values({ title: "t" }).returning();
  await src.d.insert(chatMessages).values({ sessionId: s.id, role: "user", body: "hello" });
  const out = dir();
  for (const day of ["21", "22"]) writeFileSync(join(out, file(day)), JSON.stringify({ tickets: [], notes: [], comments: [] }));
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  await writeBackup(stamp("23"), src.d, out, { recent: 1, days: 0, weeks: 0 });
  warn.mockRestore();
  expect(readdirSync(out)).toEqual([`${file("23")}.gz`]);
  await src.client.close();
});

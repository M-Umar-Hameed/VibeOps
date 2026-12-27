import { expect, test, vi } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import * as schema from "../src/db/schema.js";
import { projects, actors, tickets, notes, comments, events, embeddings } from "../src/db/schema.js";
import { dumpDurable, restoreDurable, countDump, countTables, pruneBackups, writeBackup } from "../src/services/backup.js";
import { withSetting } from "./helpers/settings.js";

async function freshDb() {
  const { PGlite } = await import("@electric-sql/pglite");
  const { vector } = await import("@electric-sql/pglite/vector");
  const { drizzle } = await import("drizzle-orm/pglite");
  const { migrate } = await import("drizzle-orm/pglite/migrator");
  const client = new PGlite({ extensions: { vector } });
  await client.exec("CREATE EXTENSION IF NOT EXISTS vector");
  const d: any = drizzle(client as never, { schema });
  await migrate(d, { migrationsFolder: fileURLToPath(new URL("../drizzle", import.meta.url)) });
  return { d, client };
}

async function seed(d: any) {
  const [proj] = await d.insert(projects).values({ key: "inbox", name: "Inbox" }).returning();
  const [owner] = await d.insert(actors).values({ name: "owner", kind: "human", role: "admin", apiKeyHash: randomUUID() }).returning();
  const [t] = await d.insert(tickets).values({ projectId: proj.id, title: "t1", assigneeId: owner.id }).returning();
  await d.insert(comments).values({ ticketId: t.id, authorId: owner.id, body: "c1" });
  await d.insert(events).values({ actorId: owner.id, ticketId: t.id, action: "ticket.created" });
  await d.insert(notes).values({ actorId: owner.id, scope: "project", refId: proj.id, body: "n1", indexed: false, version: 1 });
  const vec = `[${Array.from({ length: 1024 }, () => 0).join(",")}]`;
  await d.execute((await import("drizzle-orm")).sql`
    insert into embeddings (source_kind, source_ref, chunk_index, content, embedding, model, dim, content_hash)
    values ('note', ${"x"}, 0, 'e', ${vec}::vector, 'fake', 1024, 'h')`);
  return { proj, owner, t };
}

test("dump excludes embeddings; restore into fresh db yields identical counts", async () => {
  const src = await freshDb();
  await seed(src.d);
  const dump = await dumpDurable(src.d);
  expect("embeddings" in (dump as any)).toBe(false);

  const want = countDump(dump);
  const tgt = await freshDb();
  const got = await restoreDurable(tgt.d, dump);
  expect(got).toEqual(want);
  expect(await countTables(tgt.d)).toEqual(want);
  // embeddings genuinely not restored
  const [{ n }] = await tgt.d.select({ n: (await import("drizzle-orm")).sql<number>`count(*)::int` }).from(embeddings);
  expect(n).toBe(0);

  await src.client.close(); await tgt.client.close();
});

test("restore survives JSON round-trip (ISO date coercion)", async () => {
  const src = await freshDb();
  await seed(src.d);
  const dump = await dumpDurable(src.d);
  const parsed = JSON.parse(JSON.stringify(dump));
  const tgt = await freshDb();
  const got = await restoreDurable(tgt.d, parsed);
  expect(got).toEqual(countDump(dump));
  await src.client.close(); await tgt.client.close();
});

test("an export made before projects.repo_key existed restores; its projects have no key", async () => {
  const src = await freshDb();
  await seed(src.d);
  const dump = await dumpDurable(src.d);
  const old = JSON.parse(JSON.stringify(dump));
  for (const p of old.projects) delete p.repoKey;
  const tgt = await freshDb();
  expect(await restoreDurable(tgt.d, old)).toEqual(countDump(dump));
  const rows: { repoKey: string | null }[] = await tgt.d.select().from(projects);
  expect(rows.length).toBeGreaterThan(0);
  expect(rows.every((r) => r.repoKey === null)).toBe(true);
  await src.client.close(); await tgt.client.close();
});

test("restore remaps colliding Inbox project + owner actor by key/name, no orphans", async () => {
  const src = await freshDb();
  const { t: srcTicket } = await seed(src.d);
  const dump = await dumpDurable(src.d);

  // Target already has its own Inbox project + owner actor (the bootstrap trap).
  const tgt = await freshDb();
  const [liveProj] = await tgt.d.insert(projects).values({ key: "inbox", name: "Inbox" }).returning();
  const [liveOwner] = await tgt.d.insert(actors).values({ name: "owner", kind: "human", role: "admin", apiKeyHash: randomUUID() }).returning();

  await restoreDurable(tgt.d, dump);

  // Exactly one inbox project and one owner actor (no duplication).
  const inboxes = await tgt.d.select().from(projects).where((await import("drizzle-orm")).eq(projects.key, "inbox"));
  expect(inboxes.length).toBe(1);
  const owners = await tgt.d.select().from(actors).where((await import("drizzle-orm")).eq(actors.name, "owner"));
  expect(owners.length).toBe(1);

  // Dumped ticket now points at the LIVE inbox id, not the dumped one -> no orphan.
  const [restoredTicket] = await tgt.d.select().from(tickets).where((await import("drizzle-orm")).eq(tickets.id, srcTicket.id));
  expect(restoredTicket.projectId).toBe(liveProj.id);
  expect(restoredTicket.assigneeId).toBe(liveOwner.id);
  // Every ticket resolves to a real project.
  const allTickets = await tgt.d.select().from(tickets);
  const projIds = new Set((await tgt.d.select().from(projects)).map((p: any) => p.id));
  for (const tk of allTickets) expect(projIds.has(tk.projectId)).toBe(true);

  await src.client.close(); await tgt.client.close();
});

test("dump of a table larger than one PGlite result buffer leaves the db readable", async () => {
  const src = await freshDb();
  const { t, owner } = await seed(src.d);
  await src.d.insert(schema.settings).values([{ key: "k", value: "v" }, { key: "openrouterApiKey", value: "made-up" }, { key: "github.token", value: "made-up" }, { key: "chat.mcp_servers", value: "[]" }]);
  const body = "x".repeat(20 * 1024);
  const batch = Array.from({ length: 50 }, () => ({ ticketId: t.id, authorId: owner.id, body }));
  for (let i = 0; i < 20; i++) await src.d.insert(comments).values(batch);

  const dump = await dumpDurable(src.d);
  expect(dump.comments.length).toBe(1001);
  expect(dump.settings).toEqual([{ key: "k", value: "v" }]);
  expect(await src.d.select().from(schema.settings)).toHaveLength(4); // the database keeps them, the export has none
  await src.client.close();
}, 120_000);

test("restore handles tables larger than one insert statement", async () => {
  const src = await freshDb();
  await seed(src.d);
  const dump = await dumpDurable(src.d);
  const clone = <T extends { id: string }>(row: T) => ({ ...row, id: randomUUID() });
  for (let i = 0; i < 6000; i++) {
    dump.notes.push(clone(dump.notes[0]));
    dump.comments.push(clone(dump.comments[0]));
    dump.events.push(clone(dump.events[0]));
  }

  const tgt = await freshDb();
  const want = countDump(dump);
  expect(await restoreDurable(tgt.d, dump)).toEqual(want);
  expect(await countTables(tgt.d)).toEqual(want);

  await src.client.close(); await tgt.client.close();
}, 120_000);

test("rows whose ticket, note, project or author is gone are left out, the rest is restored", async () => {
  const src = await freshDb();
  await seed(src.d);
  const dump = await dumpDurable(src.d);
  const want = countDump(dump);
  const gone = randomUUID();
  const { [0]: ticket } = dump.tickets, { [0]: comment } = dump.comments, { [0]: event } = dump.events, { [0]: note } = dump.notes;
  dump.tickets.push({ ...ticket, id: randomUUID(), projectId: gone });
  const unassigned = { ...ticket, id: randomUUID(), assigneeId: gone };
  dump.tickets.push(unassigned);
  dump.notes.push({ ...note, id: randomUUID(), actorId: gone });
  dump.comments.push({ ...comment, id: randomUUID(), ticketId: gone }, { ...comment, id: randomUUID(), authorId: gone });
  dump.events.push({ ...event, id: randomUUID(), ticketId: gone }, { ...event, id: randomUUID(), actorId: gone },
    { ...event, id: randomUUID(), ticketId: null, noteId: gone });
  const noteEvent = { ...event, id: randomUUID(), ticketId: null, noteId: note.id };
  dump.events.push(noteEvent);

  const tgt = await freshDb();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  expect(await restoreDurable(tgt.d, dump)).toEqual({ ...want, tickets: want.tickets + 1, events: want.events + 1 });
  expect(warn.mock.calls.map(([m]) => m)).toEqual([
    expect.stringContaining("1 tickets lost their assignee"), expect.stringContaining("left out 1 of 3 tickets"), expect.stringContaining("left out 1 of 2 notes"),
    expect.stringContaining("left out 2 of 3 comments"), expect.stringContaining("left out 3 of 5 events"),
  ]);
  warn.mockRestore();
  const rows = await tgt.d.select().from(tickets);
  expect(rows.find((t: any) => t.id === unassigned.id).assigneeId).toBeNull();
  expect(rows.find((t: any) => t.id === ticket.id).assigneeId).toBe(ticket.assigneeId);

  await src.client.close(); await tgt.client.close();
});

test("a failed restore leaves the target database empty", async () => {
  const src = await freshDb();
  await seed(src.d);
  const dump = await dumpDurable(src.d);
  dump.events.push({ ...dump.events[0] }); // the same id twice

  const tgt = await freshDb();
  await expect(restoreDurable(tgt.d, dump)).rejects.toThrow();
  expect(await countTables(tgt.d)).toEqual({
    projects: 0, actors: 0, tickets: 0, notes: 0, comments: 0, events: 0, settings: 0, chatSessions: 0, chatMessages: 0, chatSchedules: 0, syncLinks: 0, syncCommentLinks: 0, projectSettings: 0, ticketBlockers: 0,
  });

  await src.client.close(); await tgt.client.close();
});

test("pruneBackups applies tiers and deletes only export-*.json", () => {
  const dir = mkdtempSync(join(tmpdir(), "vibeops-bkp-"));
  const n = (iso: string) => `export-${iso.replace(/[:.]/g, "-")}.json`;
  const exports = [
    "2026-11-21T01:00:00.000Z", "2026-11-21T09:00:00.000Z",
    "2026-11-22T01:00:00.000Z", "2026-11-22T09:00:00.000Z",
    "2026-11-23T01:00:00.000Z", "2026-11-23T09:00:00.000Z",
  ].map(n);
  for (const f of [...exports, "keep.txt", "export-bad.json"]) writeFileSync(join(dir, f), "{}");
  pruneBackups(dir, { recent: 1, days: 2, weeks: 0 }, Date.parse("2026-11-23T12:00:00.000Z"));
  expect(readdirSync(dir).sort()).toEqual(["export-bad.json", "keep.txt", exports[3], exports[5]].sort());
  rmSync(dir, { recursive: true, force: true });
});

const TIERS = { recent: 1, days: 0, weeks: 0 };
const NOW = "2026-11-29T01-00-00-000Z";
const NEW = `export-${NOW}.json.gz`;
const EARLIER = [21, 22, 23].map((d) => `export-2026-11-${d}T01-00-00-000Z.json`);

test("an empty export does not prune earlier exports", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vibeops-bkp-"));
  for (const f of EARLIER) writeFileSync(join(dir, f), JSON.stringify({ tickets: [1, 2], notes: [1], comments: [1] }));
  const empty = await freshDb();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  await writeBackup(NOW, empty.d, dir, TIERS);
  expect(readdirSync(dir).sort()).toEqual([...EARLIER, NEW].sort());
  expect(warn).toHaveBeenCalledTimes(1);
  warn.mockRestore();
  rmSync(dir, { recursive: true, force: true });
  await empty.client.close();
});

test("a normal export still prunes by tier", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vibeops-bkp-"));
  for (const f of EARLIER) writeFileSync(join(dir, f), JSON.stringify({ tickets: [1], notes: [1], comments: [1] }));
  const src = await freshDb();
  await seed(src.d);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  await writeBackup(NOW, src.d, dir, TIERS);
  expect(readdirSync(dir)).toEqual([NEW]);
  expect(warn).not.toHaveBeenCalled();
  warn.mockRestore();
  rmSync(dir, { recursive: true, force: true });
  await src.client.close();
});

test("a suspicious export does not prune the offsite folder", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vibeops-bkp-"));
  const off = mkdtempSync(join(tmpdir(), "vibeops-off-"));
  writeFileSync(join(dir, EARLIER[0]), JSON.stringify({ tickets: [1, 2], notes: [1], comments: [1] }));
  const old = Array.from({ length: 30 }, (_, i) => `export-2025-01-${String(i + 1).padStart(2, "0")}T01-00-00-000Z.json`);
  mkdirSync(join(off, "exports"), { recursive: true });
  for (const f of old) writeFileSync(join(off, "exports", f), "{}");
  const empty = await freshDb();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  await withSetting("backup.offsiteDir", off, async () => {
    const r = await writeBackup(NOW, empty.d, dir, TIERS);
    expect(r.offsite.ok).toBe(true);
    expect(readdirSync(join(off, "exports")).sort()).toEqual([...old, NEW].sort());
  });
  warn.mockRestore();
  rmSync(dir, { recursive: true, force: true });
  rmSync(off, { recursive: true, force: true });
  await empty.client.close();
});

test("an unreadable earlier export does not block pruning", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vibeops-bkp-"));
  for (const f of EARLIER) writeFileSync(join(dir, f), "not json");
  const src = await freshDb();
  await seed(src.d);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  await writeBackup(NOW, src.d, dir, TIERS);
  expect(readdirSync(dir)).toEqual([NEW]);
  expect(warn).not.toHaveBeenCalled();
  warn.mockRestore();
  rmSync(dir, { recursive: true, force: true });
  await src.client.close();
});

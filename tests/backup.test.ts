import { expect, test } from "vitest";
import { mkdtempSync, writeFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import * as schema from "../src/db/schema.js";
import { projects, actors, tickets, notes, comments, events, embeddings } from "../src/db/schema.js";
import { dumpDurable, restoreDurable, countDump, countTables, pruneBackups } from "../src/services/backup.js";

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
  await src.d.insert(schema.settings).values({ key: "k", value: "v" });
  const body = "x".repeat(20 * 1024);
  const batch = Array.from({ length: 50 }, () => ({ ticketId: t.id, authorId: owner.id, body }));
  for (let i = 0; i < 20; i++) await src.d.insert(comments).values(batch);

  const dump = await dumpDurable(src.d);
  expect(dump.comments.length).toBe(1001);
  expect(dump.settings).toEqual([{ key: "k", value: "v" }]);
  expect(await src.d.select().from(schema.settings)).toEqual([{ key: "k", value: "v" }]);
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

test("a failed restore leaves the target database empty", async () => {
  const src = await freshDb();
  await seed(src.d);
  const dump = await dumpDurable(src.d);
  const ev = dump.events[0];
  dump.events.push({ ...ev, id: randomUUID(), ticketId: randomUUID() });

  const tgt = await freshDb();
  await expect(restoreDurable(tgt.d, dump)).rejects.toThrow();
  expect(await countTables(tgt.d)).toEqual({
    projects: 0, actors: 0, tickets: 0, notes: 0, comments: 0, events: 0, settings: 0,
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

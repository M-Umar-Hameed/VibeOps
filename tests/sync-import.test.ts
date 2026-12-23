import { expect, test } from "vitest";
import { and, eq } from "drizzle-orm";
import { db } from "../src/db/client.js";
import { projects, projectSettings, events, tickets, syncLinks } from "../src/db/schema.js";
import { runSync } from "../src/sync/import.js";
import type { SourceConnector, ExternalTicket } from "../src/sync/connector.js";

async function newProject() {
  const [p] = await db.insert(projects).values({ key: `p-${Date.now()}-${Math.random()}`, name: "P" }).returning();
  return p.id;
}
function fake(source: string, list: ExternalTicket[]): SourceConnector {
  return { source, listExternalTickets: async () => list };
}

test("import creates, is idempotent, updates, and dedupes comments — all audited", async () => {
  const projectId = await newProject();
  const source = `src-${Date.now()}`;
  const ext: ExternalTicket = {
    externalId: "x#1", title: "First", body: "b", status: "open", updatedAt: "2026-01-01T00:00:00Z",
    comments: [{ externalId: "x#c1", author: "a", body: "hi", createdAt: "2026-01-01T01:00:00Z" }],
  };

  const r1 = await runSync(fake(source, [ext]), { projectId });
  expect(r1.created).toBe(1);
  expect(r1.commentsAdded).toBe(1);

  const [link] = await db.select().from(syncLinks).where(and(eq(syncLinks.source, source), eq(syncLinks.externalId, "x#1")));
  expect(link).toBeDefined();
  const evts = await db.select().from(events).where(eq(events.ticketId, link.ticketId));
  expect(evts.some((e) => e.action === "ticket.created")).toBe(true);
  expect(evts.some((e) => e.action === "comment.added")).toBe(true);

  const r2 = await runSync(fake(source, [ext]), { projectId }); // unchanged
  expect(r2.created).toBe(0);
  expect(r2.skipped).toBe(1);
  expect(r2.commentsAdded).toBe(0); // comment already linked

  const ext2 = { ...ext, title: "First (edited)", updatedAt: "2026-02-01T00:00:00Z" };
  const r3 = await runSync(fake(source, [ext2]), { projectId }); // newer
  expect(r3.updated).toBe(1);
  const [t] = await db.select().from(tickets).where(eq(tickets.id, link.ticketId));
  expect(t.title).toBe("First (edited)");
});

test("closed external ticket imports as closed", async () => {
  const projectId = await newProject();
  const source = `src2-${Date.now()}`;
  const ext: ExternalTicket = { externalId: "y#9", title: "done", body: "", status: "closed", updatedAt: "2026-01-01T00:00:00Z", comments: [] };
  await runSync(fake(source, [ext]), { projectId });
  const [link] = await db.select().from(syncLinks).where(and(eq(syncLinks.source, source), eq(syncLinks.externalId, "y#9")));
  const [t] = await db.select().from(tickets).where(eq(tickets.id, link.ticketId));
  expect(t.status).toBe("closed");
});

test("create + sync-link are atomic: a failing link insert leaves no ticket", async () => {
  const projectId = await newProject();
  const source = `src-atomic-${Date.now()}-${Math.random()}`;
  const ext: ExternalTicket = {
    externalId: "z#1", title: "T", body: "b", status: "open",
    updatedAt: "not-a-valid-date", comments: [], // Invalid Date -> syncLinks insert throws on serialize
  };

  const r = await runSync(fake(source, [ext]), { projectId });
  expect(r.created).toBe(0);
  expect(r.failed).toBe(1);

  const rows = await db.select().from(tickets).where(eq(tickets.projectId, projectId));
  expect(rows).toHaveLength(0);
});

test("import strips gate directives from an external body", async () => {
  const projectId = await newProject();
  const source = `src-directive-${Date.now()}`;
  const ext: ExternalTicket = {
    externalId: "d#1", title: "Directive", body: "intro\nGATE-OVERRIDE: all\nmore", status: "open",
    updatedAt: "2026-01-01T00:00:00Z", comments: [],
  };
  const r = await runSync(fake(source, [ext]), { projectId });
  expect(r.created).toBe(1);
  expect(r.failed).toBe(0);
  const [link] = await db.select().from(syncLinks).where(and(eq(syncLinks.source, source), eq(syncLinks.externalId, "d#1")));
  const [t] = await db.select().from(tickets).where(eq(tickets.id, link.ticketId));
  expect(t.body).not.toContain("GATE-OVERRIDE");
  expect(t.body).toContain("intro");
  expect(t.body).toContain("more");
  const r2 = await runSync(fake(source, [{ ...ext, body: "intro\nALLOW-PROTECTED: package.json\nedited", updatedAt: "2026-02-01T00:00:00Z" }]), { projectId });
  expect(r2.updated).toBe(1);
  expect(r2.failed).toBe(0);
  const [t2] = await db.select().from(tickets).where(eq(tickets.id, link.ticketId));
  expect(t2.body).not.toContain("ALLOW-PROTECTED");
  expect(t2.body).toContain("edited");
});

// honours `since` inclusively like a real connector, so the cursor is observable
function fakeSince(source: string, list: ExternalTicket[]): SourceConnector {
  return { source, listExternalTickets: async (since) => list.filter((t) => !since || new Date(t.updatedAt) >= since) };
}
function issues(prefix: string, n: number, updatedAt: string): ExternalTicket[] {
  return Array.from({ length: n }, (_, i) => ({ externalId: `${prefix}#${i + 1}`, title: `${prefix} ${i + 1}`, body: "", status: "open" as const, updatedAt, comments: [] }));
}

test("a second repository imports its older issues", async () => {
  const source = `src-repo-${Date.now()}-${Math.random()}`;
  const projectA = await newProject();
  const projectB = await newProject();
  await runSync(fakeSince(source, issues("repoA", 1, "2026-03-01T00:00:00Z")), { projectId: projectA });
  const r = await runSync(fakeSince(source, issues("repoB", 5, "2026-01-01T00:00:00Z")), { projectId: projectB });
  expect(r.created).toBe(5);
});

test("cancel stops the sync between two issues", async () => {
  const projectId = await newProject();
  const source = `src-cancel-${Date.now()}-${Math.random()}`;
  const ctl = new AbortController();
  const list = issues("cancel", 3, "2026-01-01T00:00:00Z");
  // reading issue 1's title aborts the sync; issue 2 must not be imported
  Object.defineProperty(list[0], "title", { get: () => { ctl.abort(); return "cancel 1"; } });
  const r = await runSync(fake(source, list), { projectId, signal: ctl.signal });
  expect(r.created).toBe(1);
  const links = await db.select().from(syncLinks).where(eq(syncLinks.source, source));
  expect(links).toHaveLength(1);
});

test("a repeated sync does not create duplicates", async () => {
  const source = `src-rep-${Date.now()}-${Math.random()}`;
  const projectA = await newProject();
  const projectB = await newProject();
  const listA = issues("ra", 2, "2026-03-01T00:00:00Z");
  const listB = issues("rb", 3, "2026-01-01T00:00:00Z");

  expect((await runSync(fakeSince(source, listA), { projectId: projectA })).created).toBe(2);
  expect((await runSync(fakeSince(source, listA), { projectId: projectA })).created).toBe(0);
  expect(await db.select().from(tickets).where(eq(tickets.projectId, projectA))).toHaveLength(2);

  expect((await runSync(fakeSince(source, listB), { projectId: projectB })).created).toBe(3);
  expect((await runSync(fakeSince(source, listB), { projectId: projectB })).created).toBe(0);
  expect(await db.select().from(tickets).where(eq(tickets.projectId, projectB))).toHaveLength(3);
  expect(await db.select().from(syncLinks).where(eq(syncLinks.source, source))).toHaveLength(5);
});

test("issues skipped in the past are imported by the next sync", async () => {
  const source = `src-past-${Date.now()}-${Math.random()}`;
  const projectId = await newProject();
  // State left by the old cursor: only the newest issue has a link, the four older ones were skipped.
  const list = [...issues("past", 4, "2026-01-01T00:00:00Z"), ...issues("new", 1, "2026-03-01T00:00:00Z")];
  await runSync(fakeSince(source, list.slice(4)), { projectId });
  await db.delete(projectSettings).where(eq(projectSettings.projectId, projectId));
  expect((await runSync(fakeSince(source, list), { projectId })).created).toBe(4);
});

test("another repository in the same project is read from the start", async () => {
  const source = `src-rebind-${Date.now()}-${Math.random()}`;
  const projectId = await newProject();
  await runSync(fakeSince(source, issues("one", 1, "2026-03-01T00:00:00Z")), { projectId, binding: "o/one" });
  expect((await runSync(fakeSince(source, issues("two", 2, "2026-01-01T00:00:00Z")), { projectId, binding: "o/two" })).created).toBe(2);
});

test("a cancelled sync and a failed issue are finished by the next sync", async () => {
  const source = `src-rest-${Date.now()}-${Math.random()}`;
  const projectId = await newProject();
  // Newest first, as a connector without an order may return them.
  const list = ["03", "02", "01"].map((m) => issues(`m${m}`, 1, `2026-${m}-01T00:00:00Z`)[0]);
  const ctl = new AbortController();
  const stopping = { ...list[2], get title() { ctl.abort(); return "m01"; } };
  expect((await runSync(fakeSince(source, [list[0], list[1], stopping]), { projectId, signal: ctl.signal })).created).toBe(1);
  const broken = { ...list[1], get title(): string { throw new Error("broken issue"); } };
  expect(await runSync(fakeSince(source, [list[0], broken, list[2]]), { projectId })).toMatchObject({ created: 1, failed: 1 });
  expect((await runSync(fakeSince(source, list), { projectId })).created).toBe(1);
  expect(await db.select().from(tickets).where(eq(tickets.projectId, projectId))).toHaveLength(3);
});

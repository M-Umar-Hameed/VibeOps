import { expect, test, vi } from "vitest";
import { eq } from "drizzle-orm";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { db } from "../src/db/client.js";
import * as schema from "../src/db/schema.js";
import { projects, actors, tickets } from "../src/db/schema.js";
import { createActor } from "../src/services/actors.js";
import { addBlocker, createTicket, removeBlocker, updateTicket } from "../src/services/tickets.js";
import { dumpDurable, restoreDurable, countDump, countTables } from "../src/services/backup.js";
import { ConflictError } from "../src/services/errors.js";
import { app } from "../src/api/app.js";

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

async function setup() {
  const suffix = `${Date.now()}-${Math.random()}`;
  const admin = await createActor({ name: `bb-admin-${suffix}`, kind: "human", role: "admin" });
  const member = await createActor({ name: `bb-member-${suffix}`, kind: "human", role: "member" });
  const [p1] = await db.insert(projects).values({ key: `bb1-${suffix}`, name: "Proj 1" }).returning();
  const [p2] = await db.insert(projects).values({ key: `bb2-${suffix}`, name: "Proj 2" }).returning();
  return {
    admin,
    member,
    adminH: { Authorization: `Bearer ${admin.apiKey}`, "Content-Type": "application/json" },
    memberH: { Authorization: `Bearer ${member.apiKey}`, "Content-Type": "application/json" },
    p1,
    p2,
  };
}

test("link across projects, self-link refused, circle over three tickets refused with titles", async () => {
  const { admin, adminH, p1, p2 } = await setup();
  const a = await createTicket(admin.actor.id, { projectId: p1.id, title: "Alpha task" });
  const b = await createTicket(admin.actor.id, { projectId: p2.id, title: "Beta task" });
  const c = await createTicket(admin.actor.id, { projectId: p1.id, title: "Gamma task" });

  // Self-link -> 400
  const selfRes = await app.request(`/tickets/${a.id}/blocked-by`, {
    method: "POST", headers: adminH, body: JSON.stringify({ blockedById: a.id }),
  });
  expect(selfRes.status).toBe(400);

  // A blocked by B (across two projects)
  const r1 = await app.request(`/tickets/${a.id}/blocked-by`, {
    method: "POST", headers: adminH, body: JSON.stringify({ blockedById: b.id }),
  });
  expect(r1.status).toBe(200);
  expect(await r1.json()).toEqual([{ id: b.id, title: "Beta task", status: "open" }]);

  // B blocked by C
  const r2 = await app.request(`/tickets/${b.id}/blocked-by`, {
    method: "POST", headers: adminH, body: JSON.stringify({ blockedById: c.id }),
  });
  expect(r2.status).toBe(200);

  // C blocked by A -> closes circle A -> B -> C -> A
  const r3 = await app.request(`/tickets/${c.id}/blocked-by`, {
    method: "POST", headers: adminH, body: JSON.stringify({ blockedById: a.id }),
  });
  expect(r3.status).toBe(400);
  const body = await r3.json() as { error: string };
  expect(body.error).toContain("Alpha task");
  expect(body.error).toContain("Beta task");
  expect(body.error).toContain("Gamma task");

  // GET /tickets/:id includes blockedBy
  const got = await app.request(`/tickets/${a.id}`, { headers: adminH });
  expect(got.status).toBe(200);
  expect((await got.json()).blockedBy).toEqual([{ id: b.id, title: "Beta task", status: "open" }]);
});

test("member and admin can both add and remove blockers", async () => {
  const { admin, adminH, memberH, p1 } = await setup();
  const a = await createTicket(admin.actor.id, { projectId: p1.id, title: "Target" });
  const b = await createTicket(admin.actor.id, { projectId: p1.id, title: "Blocker M" });
  const c = await createTicket(admin.actor.id, { projectId: p1.id, title: "Blocker A" });

  const mAdd = await app.request(`/tickets/${a.id}/blocked-by`, {
    method: "POST", headers: memberH, body: JSON.stringify({ blockedById: b.id }),
  });
  expect(mAdd.status).toBe(200);

  const aAdd = await app.request(`/tickets/${a.id}/blocked-by`, {
    method: "POST", headers: adminH, body: JSON.stringify({ blockedById: c.id }),
  });
  expect(aAdd.status).toBe(200);
  expect(await aAdd.json()).toHaveLength(2);

  const mDel = await app.request(`/tickets/${a.id}/blocked-by`, {
    method: "DELETE", headers: memberH, body: JSON.stringify({ blockedById: b.id }),
  });
  expect(mDel.status).toBe(200);
  expect(await mDel.json()).toEqual([{ id: c.id, title: "Blocker A", status: "open" }]);

  const aDel = await app.request(`/tickets/${a.id}/blocked-by`, {
    method: "DELETE", headers: adminH, body: JSON.stringify({ blockedById: c.id }),
  });
  expect(aDel.status).toBe(200);
  expect(await aDel.json()).toEqual([]);
});

test("deleting a ticket cascades its blocker links", async () => {
  const { adminH, p1 } = await setup();
  // Insert directly so append-only events rows do not block deleting the ticket itself.
  const [a] = await db.insert(tickets).values({ projectId: p1.id, title: "Waiter" }).returning();
  const [b] = await db.insert(tickets).values({ projectId: p1.id, title: "Soon gone" }).returning();
  await db.insert(schema.ticketBlockers).values({ ticketId: a.id, blockedById: b.id });

  await db.delete(tickets).where(eq(tickets.id, b.id));
  const got = await app.request(`/tickets/${a.id}`, { headers: adminH });
  expect(got.status).toBe(200);
  expect((await got.json()).blockedBy).toEqual([]);
});

test("backup and restore preserves blocker links", async () => {
  const src = await freshDb();
  const [proj] = await src.d.insert(projects).values({ key: "bk", name: "BK" }).returning();
  const [owner] = await src.d.insert(actors).values({ name: "owner", kind: "human", role: "admin", apiKeyHash: randomUUID() }).returning();
  const [a] = await src.d.insert(tickets).values({ projectId: proj.id, title: "A" }).returning();
  const [b] = await src.d.insert(tickets).values({ projectId: proj.id, title: "B" }).returning();
  await src.d.insert((schema as any).ticketBlockers).values({ ticketId: a.id, blockedById: b.id });

  const dump = JSON.parse(JSON.stringify(await dumpDurable(src.d)));
  const tgt = await freshDb();
  const want = countDump(dump);
  expect(want.ticketBlockers).toBe(1);
  expect(await restoreDurable(tgt.d, dump)).toEqual(want);
  expect(await countTables(tgt.d)).toEqual(want);
  const restored = await tgt.d.select().from((schema as any).ticketBlockers);
  expect(restored).toHaveLength(1);
  expect(restored[0].ticketId).toBe(a.id);
  expect(restored[0].blockedById).toBe(b.id);

  await src.client.close();
  await tgt.client.close();
});

test("GET /tickets loads blockedBy in one query, not one per row", async () => {
  const { admin, adminH, p1 } = await setup();
  const b = await createTicket(admin.actor.id, { projectId: p1.id, title: "Shared blocker" });
  const waiters = await Promise.all(
    Array.from({ length: 10 }, (_, i) => createTicket(admin.actor.id, { projectId: p1.id, title: `W${i}` })),
  );
  for (const w of waiters) {
    await app.request(`/tickets/${w.id}/blocked-by`, {
      method: "POST", headers: adminH, body: JSON.stringify({ blockedById: b.id }),
    });
  }

  let selectCount = 0;
  const origSelect = db.select.bind(db);
  const spy = vi.spyOn(db, "select").mockImplementation((...args: any[]) => {
    selectCount++;
    return (origSelect as (...a: any[]) => any)(...args);
  });
  try {
    const res = await app.request(`/tickets?projectId=${p1.id}`, { headers: adminH });
    expect(res.status).toBe(200);
    const rows = await res.json() as any[];
    expect(rows).toHaveLength(11);
    const w0 = rows.find((r) => r.id === waiters[0].id);
    expect(w0.blockedBy).toEqual([{ id: b.id, title: "Shared blocker", status: "open" }]);
    // Must stay constant rather than scaling with the 11 rows.
    expect(selectCount).toBeLessThan(8);
  } finally {
    spy.mockRestore();
  }
});

test("the start waits and begins by itself after the last of two blockers is closed", async () => {
  const { admin, adminH, p1 } = await setup();
  const { releaseWaiting, openBlockers, queueStart, takeBack } = await import("../src/forge/waiting.js");

  const b1 = await createTicket(admin.actor.id, { projectId: p1.id, title: "Blocker One" });
  const b2 = await createTicket(admin.actor.id, { projectId: p1.id, title: "Blocker Two" });
  const target = await createTicket(admin.actor.id, { projectId: p1.id, title: "Target" });

  await app.request(`/tickets/${target.id}/blocked-by`, {
    method: "POST", headers: adminH, body: JSON.stringify({ blockedById: b1.id }),
  });
  await app.request(`/tickets/${target.id}/blocked-by`, {
    method: "POST", headers: adminH, body: JSON.stringify({ blockedById: b2.id }),
  });

  // POST /forge/pipeline returns 202 and queues instead of starting
  const startRes = await app.request("/forge/pipeline", {
    method: "POST",
    headers: adminH,
    body: JSON.stringify({
      ticketId: target.id, planAgent: "auto", workAgent: "auto", reviewAgent: "auto",
      extraPrompt: "keep it small", effort: "standard",
    }),
  });
  expect(startRes.status).toBe(202);
  const startBody = await startRes.json();
  expect(startBody.waiting).toBe(true);
  expect(startBody.runId).toBeNull();
  expect(startBody.waitsFor.map((x: any) => x.title).sort()).toEqual(["Blocker One", "Blocker Two"]);

  // Ticket detail shows waitingStart: true
  const detail = await (await app.request(`/tickets/${target.id}`, { headers: adminH })).json();
  expect(detail.waitingStart).toBe(true);

  const calls: Array<{ actorId: string; ticketId: string; opts: any }> = [];
  const stubStart = async (actorId: string, ticketId: string, opts: any) => {
    calls.push({ actorId, ticketId, opts });
    return { runId: "stub-run" };
  };

  // Sweep with both open -> nothing starts
  await releaseWaiting(stubStart);
  expect(calls).toHaveLength(0);

  // Close first blocker -> still waiting on second
  await updateTicket(admin.actor.id, b1.id, b1.version, { status: "closed" });
  expect((await openBlockers(target.id)).map((x) => x.id)).toEqual([b2.id]);
  await releaseWaiting(stubStart);
  expect(calls).toHaveLength(0);

  // Discard/refuse simulation: blocker moved to planned -> still waiting
  await updateTicket(admin.actor.id, b2.id, b2.version, { status: "planned" });
  await releaseWaiting(stubStart);
  expect(calls).toHaveLength(0);

  // Concurrency cap simulation: ConflictError keeps waiting row
  await updateTicket(admin.actor.id, b2.id, 2, { status: "closed" });
  await releaseWaiting(async () => { throw new ConflictError("concurrency cap reached"); });
  expect((await (await app.request(`/tickets/${target.id}`, { headers: adminH })).json()).waitingStart).toBe(true);

  // Fresh releaseWaiting call simulates restart (reads from DB) and starts with saved opts
  await releaseWaiting(stubStart);
  expect(calls).toHaveLength(1);
  expect(calls[0].ticketId).toBe(target.id);
  expect(calls[0].actorId).toBe(admin.actor.id);
  expect(calls[0].opts.extraPrompt).toBe("keep it small");
  expect(calls[0].opts.effort).toBe("standard");

  // Waiting row cleared after start
  const after = await (await app.request(`/tickets/${target.id}`, { headers: adminH })).json();
  expect(after.waitingStart).toBe(false);

  // Queue again and take back
  await queueStart(admin.actor.id, target.id, { planAgent: "auto", workAgent: "auto", reviewAgent: "auto" });
  const delRes = await app.request(`/forge/tickets/${target.id}/waiting`, { method: "DELETE", headers: adminH });
  expect(delRes.status).toBe(200);
  expect(await delRes.json()).toEqual({ removed: true });
  expect((await (await app.request(`/tickets/${target.id}`, { headers: adminH })).json()).waitingStart).toBe(false);
  expect(await takeBack(target.id)).toBe(false);
});

test("runAnyway bypasses open blockers and does not return 202 waiting", async () => {
  const { admin, adminH, p1 } = await setup();
  const blocker = await createTicket(admin.actor.id, { projectId: p1.id, title: "Still open" });
  const target = await createTicket(admin.actor.id, { projectId: p1.id, title: "Urgent" });
  await app.request(`/tickets/${target.id}/blocked-by`, {
    method: "POST", headers: adminH, body: JSON.stringify({ blockedById: blocker.id }),
  });

  // Without a relay config or agents, startPipeline throws/fails rather than returning 202 waiting.
  const res = await app.request("/forge/pipeline", {
    method: "POST",
    headers: adminH,
    body: JSON.stringify({
      ticketId: target.id, planAgent: "auto", workAgent: "auto", reviewAgent: "auto", runAnyway: true,
    }),
  });
  expect(res.status).not.toBe(202);
  const detail = await (await app.request(`/tickets/${target.id}`, { headers: adminH })).json();
  expect(detail.waitingStart).toBe(false);
});

test("the running server starts a waiting ticket by itself, whatever ends the wait", async () => {
  const { admin, p1 } = await setup();
  const { queueStart, watchWaiting } = await import("../src/forge/waiting.js");
  const started: string[] = [];
  watchWaiting(async (_actor, id) => { started.push(id); });
  const pair = async (n: string) => {
    const blocker = await createTicket(admin.actor.id, { projectId: p1.id, title: `blocker ${n}` });
    const waiter = await createTicket(admin.actor.id, { projectId: p1.id, title: `waiter ${n}` });
    await addBlocker(admin.actor.id, waiter.id, blocker.id);
    return { blocker, waiter };
  };
  const opts = { planAgent: "auto", workAgent: "auto", reviewAgent: "auto" };
  const starts = (id: string) => vi.waitFor(() => expect(started).toContain(id), { timeout: 10_000 });

  const a = await pair("closed");
  await queueStart(admin.actor.id, a.waiter.id, opts);
  await new Promise((r) => setTimeout(r, 200));
  expect(started).toEqual([]);
  await updateTicket(admin.actor.id, a.blocker.id, a.blocker.version, { status: "closed" });
  await starts(a.waiter.id);

  const b = await pair("removed by hand");
  await queueStart(admin.actor.id, b.waiter.id, opts);
  await removeBlocker(admin.actor.id, b.waiter.id, b.blocker.id);
  await starts(b.waiter.id);

  // The blocker closes between the check of the route and the moment the start is written down.
  const c = await pair("closed too early");
  await updateTicket(admin.actor.id, c.blocker.id, c.blocker.version, { status: "closed" });
  await queueStart(admin.actor.id, c.waiter.id, opts);
  await starts(c.waiter.id);
  expect(started).toHaveLength(3);
});

test("a refused blocker keeps the waiting ticket paused", async () => {
  const { admin, adminH, p1 } = await setup();
  const { releaseWaiting } = await import("../src/forge/waiting.js");

  const blocker = await createTicket(admin.actor.id, { projectId: p1.id, title: "Refused blocker" });
  const waiter = await createTicket(admin.actor.id, { projectId: p1.id, title: "Waiter" });
  await app.request(`/tickets/${waiter.id}/blocked-by`, {
    method: "POST", headers: adminH, body: JSON.stringify({ blockedById: blocker.id }),
  });
  await app.request("/forge/pipeline", {
    method: "POST",
    headers: adminH,
    body: JSON.stringify({ ticketId: waiter.id, planAgent: "auto", workAgent: "auto", reviewAgent: "auto" }),
  });

  // Blocker moved to review (e.g., rejected run) — not closed
  await updateTicket(admin.actor.id, blocker.id, blocker.version, { status: "review" });
  const start = vi.fn(async () => ({ runId: "nope" }));
  await releaseWaiting(start);
  expect(start).not.toHaveBeenCalled();
});

test("startPipeline removes the waiting start row even without runAnyway", async () => {
  const { admin, p1 } = await setup();
  const { queueStart, hasWaitingStart } = await import("../src/forge/waiting.js");
  const { startPipeline, stopRun, awaitRun } = await import("../src/forge/runs.js");
  const { updateProjectRepo } = await import("../src/services/projects.js");

  const repo = mkdtempSync(join(tmpdir(), "vibeops-wait-repo-"));
  const sbx = mkdtempSync(join(tmpdir(), "vibeops-wait-sbx-"));
  const prevSbx = process.env.VIBEOPS_SANDBOX_ROOT;
  process.env.VIBEOPS_SANDBOX_ROOT = sbx;
  try {
    const g = (...a: string[]) => execFileSync("git", a, { cwd: repo });
    g("init", "-b", "main");
    g("config", "user.email", "t@t");
    g("config", "user.name", "t");
    writeFileSync(join(repo, "readme.md"), "base\n");
    g("add", "-A");
    g("commit", "-m", "base");
    await updateProjectRepo(p1.id, repo);

    const blocker = await createTicket(admin.actor.id, { projectId: p1.id, title: "Open blocker" });
    const target = await createTicket(admin.actor.id, { projectId: p1.id, title: "Started by hand" });
    await addBlocker(admin.actor.id, target.id, blocker.id);
    await queueStart(admin.actor.id, target.id, { planAgent: "fake", workAgent: "fake", reviewAgent: "fake" });
    expect(await hasWaitingStart(target.id)).toBe(true);

    const fakeAgent = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-agent.mjs");
    const config = {
      workdir: repo,
      agents: {
        fake: {
          cmd: [process.execPath, fakeAgent, "{prompt}"],
          roles: ["plan", "work", "review"] as ("plan" | "work" | "review")[],
          env: { FAKE_MODE: "plan-hang" },
        },
      },
    };
    const { runId } = await startPipeline(admin.actor.id, config, {
      ticketId: target.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    try {
      expect(await hasWaitingStart(target.id)).toBe(false);
    } finally {
      await stopRun(runId);
      await awaitRun(runId).catch(() => {});
    }
  } finally {
    if (prevSbx === undefined) delete process.env.VIBEOPS_SANDBOX_ROOT;
    else process.env.VIBEOPS_SANDBOX_ROOT = prevSbx;
    rmSync(repo, { recursive: true, force: true });
    rmSync(sbx, { recursive: true, force: true });
  }
});

test("releaseWaiting removes waiting start when actor is missing, revoked, or no longer admin", async () => {
  const { admin, member, p1 } = await setup();
  const { releaseWaiting, queueStart, hasWaitingStart } = await import("../src/forge/waiting.js");
  const { revokeActor } = await import("../src/services/actors.js");
  const { listComments } = await import("../src/services/comments.js");
  const { resolveSyncActor } = await import("../src/sync/actor.js");

  const revokedAdmin = await createActor({ name: `bb-rev-${Date.now()}-${Math.random()}`, kind: "human", role: "admin" });
  await revokeActor(revokedAdmin.actor.id);

  const missingTicket = await createTicket(admin.actor.id, { projectId: p1.id, title: "Missing actor waiter" });
  const revokedTicket = await createTicket(admin.actor.id, { projectId: p1.id, title: "Revoked actor waiter" });
  const memberTicket = await createTicket(admin.actor.id, { projectId: p1.id, title: "Demoted actor waiter" });

  const opts = { planAgent: "auto", workAgent: "auto", reviewAgent: "auto" };
  await queueStart(randomUUID(), missingTicket.id, opts);
  await queueStart(revokedAdmin.actor.id, revokedTicket.id, opts);
  await queueStart(member.actor.id, memberTicket.id, opts);

  const syncActor = await resolveSyncActor("test-waiting");
  const start = vi.fn(async () => ({ runId: "should-not-start" }));
  const started = await releaseWaiting(start);
  expect(started).toEqual([]);
  expect(start).not.toHaveBeenCalled();

  const expectedBody = "forge: waiting start removed: the person who asked for it may no longer start runs";
  for (const t of [missingTicket, revokedTicket, memberTicket]) {
    expect(await hasWaitingStart(t.id)).toBe(false);
    const cs = await listComments(t.id);
    expect(cs.map((c) => c.body)).toContain(expectedBody);
    const note = cs.find((c) => c.body === expectedBody)!;
    expect([syncActor.id, admin.actor.id]).toContain(note.authorId);
  }
});

test("addBlocker and setBlockers take the ticket_blockers advisory lock first", async () => {
  const { admin, p1 } = await setup();
  const a = await createTicket(admin.actor.id, { projectId: p1.id, title: "Lock A" });
  const b = await createTicket(admin.actor.id, { projectId: p1.id, title: "Lock B" });
  const c = await createTicket(admin.actor.id, { projectId: p1.id, title: "Lock C" });

  const executed: string[] = [];
  const origTx = db.transaction.bind(db);
  const spy = vi.spyOn(db, "transaction").mockImplementation(((cb: any, opts?: any) =>
    origTx(async (tx: any) => {
      const origExec = tx.execute.bind(tx);
      vi.spyOn(tx, "execute").mockImplementation((query: any) => {
        const chunks = query?.queryChunks ?? [];
        const text = chunks.map((ch: any) => (Array.isArray(ch?.value) ? ch.value.join("") : String(ch))).join("");
        executed.push(text);
        return origExec(query);
      });
      return cb(tx);
    }, opts)) as any);
  try {
    await addBlocker(admin.actor.id, a.id, b.id);
    expect(executed[0]).toContain("pg_advisory_xact_lock(hashtext('ticket_blockers'))");

    executed.length = 0;
    await updateTicket(admin.actor.id, c.id, c.version, { blockedBy: [b.id] });
    expect(executed[0]).toContain("pg_advisory_xact_lock(hashtext('ticket_blockers'))");
  } finally {
    spy.mockRestore();
  }

  // Concurrent opposing edges must not both succeed
  const d = await createTicket(admin.actor.id, { projectId: p1.id, title: "Race D" });
  const e = await createTicket(admin.actor.id, { projectId: p1.id, title: "Race E" });
  const results = await Promise.allSettled([
    addBlocker(admin.actor.id, d.id, e.id),
    addBlocker(admin.actor.id, e.id, d.id),
  ]);
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
});

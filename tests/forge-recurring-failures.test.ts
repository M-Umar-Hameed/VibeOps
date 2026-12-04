import { describe, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { db } from "../src/db/client.js";
import { comments, forgeRuns, tickets } from "../src/db/schema.js";
import { createActor } from "../src/services/actors.js";
import { createProject } from "../src/services/projects.js";
import { createTicket } from "../src/services/tickets.js";
import { app } from "../src/api/app.js";
import { findRecurringFailures, reviewFindingPhrase } from "../src/forge/metrics.js";

function uniq(prefix: string) {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function mkRun(ticketId: string, finishedAt: Date, status: string, cause: string | null) {
  return {
    id: randomUUID(),
    ticketId,
    status,
    stage: "review",
    planAgent: "fake",
    workAgent: "fake",
    reviewAgent: "fake",
    cause,
    startedAt: new Date(finishedAt.getTime() - 60_000),
    finishedAt,
  };
}

describe("findRecurringFailures & POST /forge/recurring-failures/file", () => {
  it("reviewFindingPhrase extracts 6-word lowercased phrase or null", () => {
    expect(reviewFindingPhrase("**Critical:** Missing null check in handler foo bar baz")).toBe(
      "missing null check in handler foo",
    );
    expect(reviewFindingPhrase("1. _Important:_ `TypeError` in *auth* middleware handler extra")).toBe(
      "typeerror in auth middleware handler extra",
    );
    expect(reviewFindingPhrase("Everything looks good.\nVERDICT: PASS")).toBeNull();
    expect(reviewFindingPhrase("Critical:   ")).toBeNull();
  });

  it("groups recurring failures, files one ticket per group, skips open duplicates, and refiles after close", async () => {
    const admin = await createActor({ name: uniq("admin"), kind: "human", role: "admin" });
    const member = await createActor({ name: uniq("member"), kind: "human", role: "member" });
    const adminHeaders = { Authorization: `Bearer ${admin.apiKey}` };
    const memberHeaders = { Authorization: `Bearer ${member.apiKey}` };

    const proj = await createProject({ key: uniq("rf"), name: uniq("recurring") });
    const t1 = await createTicket(admin.actor.id, { projectId: proj.id, title: "T1" });
    const t2 = await createTicket(admin.actor.id, { projectId: proj.id, title: "T2" });
    const t3 = await createTicket(admin.actor.id, { projectId: proj.id, title: "T3" });
    const t4 = await createTicket(admin.actor.id, { projectId: proj.id, title: "T4" });

    const now = new Date();
    await db.insert(forgeRuns).values([
      mkRun(t1.id, new Date(now.getTime() - 30_000), "rejected", "no_changes"),
      mkRun(t2.id, new Date(now.getTime() - 20_000), "rejected", "no_changes"),
      mkRun(t3.id, new Date(now.getTime() - 10_000), "rejected", "no_changes"),
      mkRun(t4.id, new Date(now.getTime() - 5_000), "failed", "stall"),
      mkRun(t4.id, new Date(now.getTime() - 1_000), "failed", "stall"),
    ]);

    const groups = await findRecurringFailures(proj.id);
    expect(groups).toEqual([{ key: "no_changes", count: 3, ticketIds: [t3.id, t2.id, t1.id] }]);

    // Auth & validation checks
    const noAuth = await app.request(`/forge/recurring-failures/file?projectId=${proj.id}`, { method: "POST" });
    expect(noAuth.status).toBe(401);

    const memberRes = await app.request(`/forge/recurring-failures/file?projectId=${proj.id}`, {
      method: "POST",
      headers: memberHeaders,
    });
    expect(memberRes.status).toBe(403);

    const badProj = await app.request("/forge/recurring-failures/file?projectId=not-a-uuid", {
      method: "POST",
      headers: adminHeaders,
    });
    expect(badProj.status).toBe(400);

    const missingProj = await app.request("/forge/recurring-failures/file", {
      method: "POST",
      headers: adminHeaders,
    });
    expect(missingProj.status).toBe(400);

    // First POST files one ticket
    const res1 = await app.request(`/forge/recurring-failures/file?projectId=${proj.id}`, {
      method: "POST",
      headers: adminHeaders,
    });
    expect(res1.status).toBe(200);
    const body1 = (await res1.json()) as {
      filed: { key: string; ticketId: string; title: string }[];
      skipped: { key: string; ticketId: string }[];
    };
    expect(body1.filed).toHaveLength(1);
    expect(body1.filed[0].key).toBe("no_changes");
    expect(body1.filed[0].title).toBe("Recurring forge failure: no_changes");
    expect(body1.skipped).toEqual([]);

    const [created] = await db.select().from(tickets).where(eq(tickets.id, body1.filed[0].ticketId));
    expect(created.title).toBe("Recurring forge failure: no_changes");
    expect(created.body).toContain("3 failed or rejected forge runs");
    expect(created.body).toContain(t1.id);
    expect(created.body).toContain(t2.id);
    expect(created.body).toContain(t3.id);

    // Second POST skips the existing open ticket
    const res2 = await app.request(`/forge/recurring-failures/file?projectId=${proj.id}`, {
      method: "POST",
      headers: adminHeaders,
    });
    expect(res2.status).toBe(200);
    const body2 = (await res2.json()) as typeof body1;
    expect(body2.filed).toEqual([]);
    expect(body2.skipped).toEqual([{ key: "no_changes", ticketId: created.id }]);

    // Close the ticket, POST again -> files a new ticket
    await db.update(tickets).set({ status: "closed" }).where(eq(tickets.id, created.id));
    const res3 = await app.request(`/forge/recurring-failures/file?projectId=${proj.id}`, {
      method: "POST",
      headers: adminHeaders,
    });
    expect(res3.status).toBe(200);
    const body3 = (await res3.json()) as typeof body1;
    expect(body3.filed).toHaveLength(1);
    expect(body3.filed[0].ticketId).not.toBe(created.id);
  });

  it("groups reviewer rejections by first 6 words of Critical/Important finding", async () => {
    const admin = await createActor({ name: uniq("admin-rev"), kind: "human", role: "admin" });
    const proj = await createProject({ key: uniq("rev"), name: uniq("rev-proj") });
    const t1 = await createTicket(admin.actor.id, { projectId: proj.id, title: "R1" });
    const t2 = await createTicket(admin.actor.id, { projectId: proj.id, title: "R2" });
    const t3 = await createTicket(admin.actor.id, { projectId: proj.id, title: "R3" });

    const now = new Date();
    const f1 = new Date(now.getTime() - 30_000);
    const f2 = new Date(now.getTime() - 20_000);
    const f3 = new Date(now.getTime() - 10_000);

    await db.insert(forgeRuns).values([
      mkRun(t1.id, f1, "rejected", "reviewer"),
      mkRun(t2.id, f2, "rejected", "reviewer"),
      mkRun(t3.id, f3, "rejected", "reviewer"),
    ]);

    await db.insert(comments).values([
      {
        id: randomUUID(),
        ticketId: t1.id,
        authorId: admin.actor.id,
        kind: "review",
        body: "**Critical:** Missing null check in handler foo bar baz",
        createdAt: new Date(f1.getTime() - 1_000),
      },
      {
        id: randomUUID(),
        ticketId: t2.id,
        authorId: admin.actor.id,
        kind: "review",
        body: "Important: missing null check in handler foo",
        createdAt: new Date(f2.getTime() - 1_000),
      },
      {
        id: randomUUID(),
        ticketId: t3.id,
        authorId: admin.actor.id,
        kind: "review",
        body: "- Critical: Missing null check in handler foo extra",
        createdAt: new Date(f3.getTime() - 1_000),
      },
    ]);

    const groups = await findRecurringFailures(proj.id);
    expect(groups).toHaveLength(1);
    expect(groups[0].key).toBe("missing null check in handler foo");
    expect(groups[0].count).toBe(3);
  });

  it("excludes stopped, passed, null-cause, and out-of-window runs", async () => {
    const admin = await createActor({ name: uniq("admin-ex"), kind: "human", role: "admin" });
    const proj = await createProject({ key: uniq("ex"), name: uniq("ex-proj") });
    const t1 = await createTicket(admin.actor.id, { projectId: proj.id, title: "E1" });

    const now = new Date();
    const old = new Date(now.getTime() - 8 * 86_400_000);

    await db.insert(forgeRuns).values([
      mkRun(t1.id, now, "stopped", "c1"),
      mkRun(t1.id, now, "stopped", "c1"),
      mkRun(t1.id, now, "stopped", "c1"),
      mkRun(t1.id, now, "passed", "c2"),
      mkRun(t1.id, now, "passed", "c2"),
      mkRun(t1.id, now, "passed", "c2"),
      mkRun(t1.id, now, "failed", null),
      mkRun(t1.id, now, "failed", null),
      mkRun(t1.id, now, "failed", null),
      mkRun(t1.id, old, "failed", "c3"),
      mkRun(t1.id, old, "failed", "c3"),
      mkRun(t1.id, old, "failed", "c3"),
    ]);

    expect(await findRecurringFailures(proj.id)).toEqual([]);
  });
});

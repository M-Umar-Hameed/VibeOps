import { describe, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { db } from "../src/db/client.js";
import { comments, forgeRuns } from "../src/db/schema.js";
import { createActor } from "../src/services/actors.js";
import { createProject } from "../src/services/projects.js";
import { createTicket } from "../src/services/tickets.js";
import { app } from "../src/api/app.js";
import { forgeMetrics, isoWeekKey } from "../src/forge/metrics.js";

function uniq(prefix: string) {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

describe("forgeMetrics", () => {
  const now = new Date("2026-12-02T12:00:00Z"); // 2026-W49 (Mon 2026-11-30)
  const w48Date = new Date("2026-11-25T12:00:00Z"); // 2026-W48
  const w49Date = new Date("2026-12-01T12:00:00Z"); // 2026-W49
  const oldDate = new Date("2026-09-01T12:00:00Z"); // out of 8-week window

  it("isoWeekKey handles year boundaries (2026-12-31 and 2027-01-01 are 2026-W53)", () => {
    expect(isoWeekKey(new Date("2026-12-31T00:00:00Z"))).toBe("2026-W53");
    expect(isoWeekKey(new Date("2027-01-01T23:59:59Z"))).toBe("2026-W53");
    expect(isoWeekKey(w48Date)).toBe("2026-W48");
    expect(isoWeekKey(w49Date)).toBe("2026-W49");
  });

  it("passed runs do not appear in the causes", async () => {
    const admin = await createActor({ name: uniq("admin"), kind: "human", role: "admin" });
    const proj = await createProject({ key: uniq("pc"), name: uniq("proj-c") });
    const tickets3 = await Promise.all([1, 2, 3, 4].map((i) => createTicket(admin.actor.id, { projectId: proj.id, title: `C${i}` })));
    const at = new Date("2026-11-25T12:00:00Z");
    const mk = (ticketId: string, status: string, cause: string | null) => ({
      id: randomUUID(), ticketId, status, stage: "review", planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      cause, startedAt: new Date(at.getTime() - 60_000), finishedAt: at,
    });
    await db.insert(forgeRuns).values([
      mk(tickets3[0].id, "passed", null),
      mk(tickets3[1].id, "passed", "x"),
      mk(tickets3[2].id, "failed", null),
      mk(tickets3[3].id, "rejected", "review_fail"),
    ]);
    const rows = await forgeMetrics({ projectId: proj.id, weeks: 8, now });
    expect(rows).toHaveLength(1);
    expect(rows[0].causes).toEqual({ none: 1, review_fail: 1 });
    expect(rows[0].tickets).toBe(4);
  });

  it("computes per-week metrics, excludes member reviews, filters by project, and enforces auth/validation", async () => {
    const admin = await createActor({ name: uniq("admin"), kind: "human", role: "admin" });
    const member = await createActor({ name: uniq("member"), kind: "human", role: "member" });
    const adminHeaders = { Authorization: `Bearer ${admin.apiKey}` };
    const memberHeaders = { Authorization: `Bearer ${member.apiKey}` };

    const projA = await createProject({ key: uniq("pa"), name: uniq("proj-a") });
    const projB = await createProject({ key: uniq("pb"), name: uniq("proj-b") });
    const emptyProj = await createProject({ key: uniq("pe"), name: uniq("proj-empty") });

    const tA1 = await createTicket(admin.actor.id, { projectId: projA.id, title: "A1" });
    const tA2 = await createTicket(admin.actor.id, { projectId: projA.id, title: "A2" });
    const tA3 = await createTicket(admin.actor.id, { projectId: projA.id, title: "A3" });
    const tA4 = await createTicket(admin.actor.id, { projectId: projA.id, title: "A4" });
    const tB1 = await createTicket(admin.actor.id, { projectId: projB.id, title: "B1" });

    const mkRun = (ticketId: string, finishedAt: Date, status: string, cause: string | null) => ({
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
    });

    await db.insert(forgeRuns).values([
      // W48: 3 tickets in projA; tA1 has null cause, tA2 has check_fail, tA3 has null cause
      mkRun(tA1.id, w48Date, "passed", null),
      mkRun(tA2.id, w48Date, "passed", "check_fail"),
      mkRun(tA3.id, w48Date, "rejected", "review_fail"),
      // Out-of-window run for projA (should be excluded)
      mkRun(tA1.id, oldDate, "passed", "old_cause"),
      // W49: tA4 has 2 runs (first failed, second passed)
      mkRun(tA4.id, new Date("2026-12-01T10:00:00Z"), "rejected", "review_fail"),
      mkRun(tA4.id, new Date("2026-12-01T11:00:00Z"), "passed", null),
      // Project B in W48
      mkRun(tB1.id, w48Date, "passed", "b_cause"),
    ]);

    const mkComment = (
      ticketId: string,
      authorId: string,
      kind: "review" | "comment",
      body: string,
      createdAt: Date,
    ) => ({
      id: randomUUID(),
      ticketId,
      authorId,
      kind,
      body,
      createdAt,
    });

    await db.insert(comments).values([
      // W48: tA1 PASS, tA2 PASS, tA3 member PASS (ignored) + admin FAIL -> 2/3 first-review pass rate
      mkComment(tA1.id, admin.actor.id, "review", "VERDICT: PASS", new Date("2026-11-25T12:01:00Z")),
      mkComment(tA2.id, admin.actor.id, "review", "VERDICT: PASS", new Date("2026-11-25T12:02:00Z")),
      mkComment(tA3.id, member.actor.id, "review", "VERDICT: PASS", new Date("2026-11-25T12:00:00Z")),
      mkComment(tA3.id, admin.actor.id, "review", "VERDICT: FAIL", new Date("2026-11-25T12:03:00Z")),
      // W49: tA4 first review FAIL, second review PASS, then promoted
      mkComment(tA4.id, admin.actor.id, "review", "VERDICT: FAIL", new Date("2026-12-01T10:05:00Z")),
      mkComment(tA4.id, admin.actor.id, "review", "VERDICT: PASS", new Date("2026-12-01T11:05:00Z")),
      mkComment(tA4.id, admin.actor.id, "comment", "forge: promoted", new Date("2026-12-01T11:10:00Z")),
      mkComment(tA1.id, admin.actor.id, "comment", "forge: promoted into main", new Date("2026-12-01T11:11:00Z")),
      mkComment(tA2.id, admin.actor.id, "comment", "forge: promote merge failed, ticket reopened to review", new Date("2026-12-01T11:12:00Z")),
      // Project B review
      mkComment(tB1.id, admin.actor.id, "review", "VERDICT: PASS", new Date("2026-11-25T12:00:00Z")),
    ]);

    const rowsA = await forgeMetrics({ projectId: projA.id, weeks: 8, now });
    expect(rowsA).toEqual([
      {
        week: "2026-W48",
        tickets: 3,
        firstReviewPassRate: 2 / 3,
        meanReviewRounds: null,
        causes: { review_fail: 1 },
        promoted: 0,
      },
      {
        week: "2026-W49",
        tickets: 1,
        firstReviewPassRate: 0,
        meanReviewRounds: 1.5,
        causes: { review_fail: 1 },
        promoted: 2,
      },
    ]);

    const rowsB = await forgeMetrics({ projectId: projB.id, weeks: 8, now });
    expect(rowsB).toEqual([
      {
        week: "2026-W48",
        tickets: 1,
        firstReviewPassRate: 1,
        meanReviewRounds: null,
        causes: {},
        promoted: 0,
      },
    ]);

    expect(await forgeMetrics({ projectId: emptyProj.id, weeks: 8, now })).toEqual([]);

    // Route: 200 with admin headers
    const routeRes = await app.request(`/forge/metrics?projectId=${projA.id}&weeks=8`, {
      headers: adminHeaders,
    });
    expect(routeRes.status).toBe(200);
    expect(await routeRes.json()).toEqual(rowsA);

    const emptyRes = await app.request(`/forge/metrics?projectId=${emptyProj.id}&weeks=8`, {
      headers: adminHeaders,
    });
    expect(emptyRes.status).toBe(200);
    expect(await emptyRes.json()).toEqual([]);

    // Auth: 403 for member, 401 for unauthenticated
    expect((await app.request(`/forge/metrics?projectId=${projA.id}`, { headers: memberHeaders })).status).toBe(403);
    expect((await app.request(`/forge/metrics?projectId=${projA.id}`)).status).toBe(401);

    // Validation: 400 for invalid weeks or projectId
    expect((await app.request("/forge/metrics?weeks=0", { headers: adminHeaders })).status).toBe(400);
    expect((await app.request("/forge/metrics?weeks=abc", { headers: adminHeaders })).status).toBe(400);
    expect((await app.request("/forge/metrics?projectId=notauuid", { headers: adminHeaders })).status).toBe(400);
  });
});

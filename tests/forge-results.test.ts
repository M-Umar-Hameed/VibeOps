import { describe, it, expect, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { db } from "../src/db/client.js";
import { aiUsageLogs, forgeRuns } from "../src/db/schema.js";
import { createActor } from "../src/services/actors.js";
import { createProject } from "../src/services/projects.js";
import { createTicket } from "../src/services/tickets.js";
import { app } from "../src/api/app.js";
import { workerResults } from "../src/forge/metrics.js";

function uniq(prefix: string) {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function makeRun(
  ticketId: string,
  workAgent: string,
  status: string,
  cause: string | null,
  finishedAt: Date,
  durationMs = 60_000,
) {
  return {
    id: randomUUID(),
    ticketId,
    status,
    stage: "review",
    planAgent: "lane-plan:model-plan",
    workAgent,
    reviewAgent: "lane-review:model-review",
    cause,
    startedAt: new Date(finishedAt.getTime() - durationMs),
    finishedAt,
  };
}

function makeUsage(ticketId: string, createdAt: Date, durationMs: number, model = "work") {
  return {
    provider: "lane-a",
    model,
    tokens: 1000,
    cost: 0,
    ticketId,
    durationMs,
    createdAt,
  };
}

describe("workerResults", () => {
  const now = new Date("2026-12-20T12:00:00Z");

  it("ranks workers and counts first try apart from later passes", async () => {
    const admin = await createActor({ name: uniq("admin"), kind: "human", role: "admin" });
    const proj = await createProject({ key: uniq("pr"), name: uniq("proj-r") });
    const [t1, t2, t3, t4, t5] = await Promise.all(
      [1, 2, 3, 4, 5].map((i) => createTicket(admin.actor.id, { projectId: proj.id, title: `T${i}` })),
    );

    const base = new Date("2026-12-10T10:00:00Z");
    await db.insert(forgeRuns).values([
      // Worker A: t1 passes first, t2 rejected then passed, t3 rejected only -> 3 tickets, 1 firstTry, 2 passed
      makeRun(t1.id, "lane-a:model-one", "passed", null, new Date(base.getTime() + 1 * 60_000)),
      makeRun(t2.id, "lane-a:model-one", "rejected", "reviewer", new Date(base.getTime() + 10 * 60_000)),
      makeRun(t2.id, "lane-a:model-one", "passed", null, new Date(base.getTime() + 20 * 60_000)),
      makeRun(t3.id, "lane-a:model-one", "rejected", "checks", new Date(base.getTime() + 30 * 60_000)),
      // Worker B: 2 tickets -> sorts after worker A
      makeRun(t4.id, "lane-b:model-two", "passed", null, new Date(base.getTime() + 40 * 60_000)),
      makeRun(t5.id, "lane-b:model-two", "passed", null, new Date(base.getTime() + 50 * 60_000)),
    ]);

    const rows = await workerResults({ projectId: proj.id, days: 30, now });
    expect(rows).toEqual([
      {
        lane: "lane-a",
        model: "model-one",
        tickets: 3,
        firstTry: 1,
        passed: 2,
        medianMinutes: null,
        mostRefused: "checks",
      },
      {
        lane: "lane-b",
        model: "model-two",
        tickets: 2,
        firstTry: 2,
        passed: 2,
        medianMinutes: null,
        mostRefused: null,
      },
    ]);
  });

  it("ignores runs without a result and preserves first try after non-result runs", async () => {
    const admin = await createActor({ name: uniq("admin"), kind: "human", role: "admin" });
    const proj = await createProject({ key: uniq("pn"), name: uniq("proj-n") });
    const [t1, t2, t3] = await Promise.all(
      [1, 2, 3].map((i) => createTicket(admin.actor.id, { projectId: proj.id, title: `N${i}` })),
    );

    const base = new Date("2026-12-11T10:00:00Z");
    await db.insert(forgeRuns).values([
      // Non-result runs before a pass should not spoil firstTry
      makeRun(t1.id, "lane-a:model-one", "failed", "usage_limit", new Date(base.getTime() + 1 * 60_000)),
      makeRun(t1.id, "lane-a:model-one", "failed", "crash", new Date(base.getTime() + 2 * 60_000)),
      makeRun(t1.id, "lane-a:model-one", "stopped", "stopped", new Date(base.getTime() + 3 * 60_000)),
      makeRun(t1.id, "lane-a:model-one", "interrupted", "interrupted", new Date(base.getTime() + 4 * 60_000)),
      makeRun(t1.id, "lane-a:model-one", "failed", "planner", new Date(base.getTime() + 5 * 60_000)),
      makeRun(t1.id, "lane-a:model-one", "failed", "reviewer_failed", new Date(base.getTime() + 6 * 60_000)),
      makeRun(t1.id, "lane-a:model-one", "rejected", "base_conflict", new Date(base.getTime() + 7 * 60_000)),
      makeRun(t1.id, "lane-a:model-one", "passed", null, new Date(base.getTime() + 10 * 60_000)),
      // Work-stage self-failures DO count as results
      makeRun(t2.id, "lane-a:model-one", "failed", "no_changes", new Date(base.getTime() + 20 * 60_000)),
      makeRun(t2.id, "lane-a:model-one", "failed", "step_timeout", new Date(base.getTime() + 30 * 60_000)),
      // Ticket with only non-result runs creates no worker row
      makeRun(t3.id, "lane-skip:model-skip", "failed", "usage_limit", new Date(base.getTime() + 40 * 60_000)),
      makeRun(t3.id, "lane-skip:model-skip", "stopped", "stopped", new Date(base.getTime() + 50 * 60_000)),
      makeRun(t3.id, "lane-skip:model-skip", "running", null, new Date(base.getTime() + 60 * 60_000)),
    ]);

    const rows = await workerResults({ projectId: proj.id, days: 30, now });
    expect(rows).toEqual([
      {
        lane: "lane-a",
        model: "model-one",
        tickets: 2,
        firstTry: 1,
        passed: 1,
        medianMinutes: null,
        mostRefused: "no_changes",
      },
    ]);
  });

  it("an automatic round after a refusal is not a first try", async () => {
    const admin = await createActor({ name: uniq("admin"), kind: "human", role: "admin" });
    const proj = await createProject({ key: uniq("pa"), name: uniq("proj-a") });
    const t1 = await createTicket(admin.actor.id, { projectId: proj.id, title: "A1" });

    const base = new Date("2026-12-12T10:00:00Z");
    await db.insert(forgeRuns).values([
      makeRun(t1.id, "lane-auto:model-auto", "rejected", "reviewer", new Date(base.getTime() + 10 * 60_000)),
      { ...makeRun(t1.id, "lane-auto:model-auto", "passed", null, new Date(base.getTime() + 20 * 60_000)), autoRound: 1 },
    ]);

    const rows = await workerResults({ projectId: proj.id, days: 30, now });
    expect(rows).toEqual([
      { lane: "lane-auto", model: "model-auto", tickets: 1, firstTry: 0, passed: 1, medianMinutes: null, mostRefused: "reviewer" },
    ]);
  });

  it("computes medianMinutes from work-stage ai_usage_logs for odd and even counts and null when absent", async () => {
    const admin = await createActor({ name: uniq("admin"), kind: "human", role: "admin" });
    const proj = await createProject({ key: uniq("pm"), name: uniq("proj-m") });
    const [t1, t2, t3, t4] = await Promise.all(
      [1, 2, 3, 4].map((i) => createTicket(admin.actor.id, { projectId: proj.id, title: `M${i}` })),
    );

    const r1At = new Date("2026-12-12T10:10:00Z");
    const r2At = new Date("2026-12-12T11:10:00Z");
    const r3At = new Date("2026-12-12T12:10:00Z");
    const r4At = new Date("2026-12-12T13:10:00Z");

    await db.insert(forgeRuns).values([
      // Odd count: 3 work durations -> 2m, 5m (1m+4m), 10m -> median 5.0
      makeRun(t1.id, "lane-odd:m", "passed", null, r1At, 10 * 60_000),
      makeRun(t2.id, "lane-odd:m", "passed", null, r2At, 10 * 60_000),
      makeRun(t3.id, "lane-odd:m", "passed", null, r3At, 15 * 60_000),
      // Ignored non-result run with huge duration
      makeRun(t4.id, "lane-odd:m", "failed", "crash", r4At, 60 * 60_000),
    ]);
    await db.insert(aiUsageLogs).values([
      makeUsage(t1.id, new Date(r1At.getTime() - 2 * 60_000), 120_000),
      // Non-work stage log must not count
      makeUsage(t1.id, new Date(r1At.getTime() - 1 * 60_000), 900_000, "review"),
      makeUsage(t2.id, new Date(r2At.getTime() - 5 * 60_000), 60_000),
      makeUsage(t2.id, new Date(r2At.getTime() - 3 * 60_000), 240_000),
      makeUsage(t3.id, new Date(r3At.getTime() - 2 * 60_000), 600_000),
      makeUsage(t4.id, new Date(r4At.getTime() - 2 * 60_000), 3_600_000),
    ]);

    const oddRows = await workerResults({ projectId: proj.id, days: 30, now });
    expect(oddRows[0].medianMinutes).toBe(5);

    // Even count: add a 4th qualifying run with 12m -> [2, 5, 10, 12] -> median 7.5
    const t5 = await createTicket(admin.actor.id, { projectId: proj.id, title: "M5" });
    const r5At = new Date("2026-12-12T14:10:00Z");
    await db.insert(forgeRuns).values([makeRun(t5.id, "lane-odd:m", "passed", null, r5At, 15 * 60_000)]);
    await db.insert(aiUsageLogs).values([makeUsage(t5.id, new Date(r5At.getTime() - 2 * 60_000), 720_000)]);

    const evenRows = await workerResults({ projectId: proj.id, days: 30, now });
    expect(evenRows[0].medianMinutes).toBe(7.5);
  });

  it("picks mostRefused, breaks ties alphabetically, and merges #effort suffix", async () => {
    const admin = await createActor({ name: uniq("admin"), kind: "human", role: "admin" });
    const proj = await createProject({ key: uniq("pe"), name: uniq("proj-e") });
    const [t1, t2, t3] = await Promise.all(
      [1, 2, 3].map((i) => createTicket(admin.actor.id, { projectId: proj.id, title: `E${i}` })),
    );

    const at = new Date("2026-12-15T10:00:00Z");
    await db.insert(forgeRuns).values([
      makeRun(t1.id, "lane-e:model-x#high", "rejected", "reviewer", new Date(at.getTime() + 1 * 60_000)),
      makeRun(t2.id, "lane-e:model-x", "rejected", "gate", new Date(at.getTime() + 2 * 60_000)),
      makeRun(t3.id, "lane-e:model-x#max", "passed", null, new Date(at.getTime() + 3 * 60_000)),
    ]);

    const rows = await workerResults({ projectId: proj.id, days: 30, now });
    expect(rows).toEqual([
      {
        lane: "lane-e",
        model: "model-x",
        tickets: 3,
        firstTry: 1,
        passed: 1,
        medianMinutes: null,
        mostRefused: "gate",
      },
    ]);
  });

  it("filters by projectId and days window", async () => {
    const admin = await createActor({ name: uniq("admin"), kind: "human", role: "admin" });
    const projA = await createProject({ key: uniq("pa"), name: uniq("proj-a") });
    const projB = await createProject({ key: uniq("pb"), name: uniq("proj-b") });
    const tA = await createTicket(admin.actor.id, { projectId: projA.id, title: "A1" });
    const tB = await createTicket(admin.actor.id, { projectId: projB.id, title: "B1" });

    await db.insert(forgeRuns).values([
      makeRun(tA.id, "lane-a:m", "passed", null, new Date("2026-12-18T10:00:00Z")),
      makeRun(tA.id, "lane-old:m", "passed", null, new Date("2026-11-01T10:00:00Z")),
      makeRun(tB.id, "lane-b:m", "passed", null, new Date("2026-12-18T10:00:00Z")),
    ]);

    const rows = await workerResults({ projectId: projA.id, days: 10, now });
    expect(rows.map((r) => r.lane)).toEqual(["lane-a"]);
  });

  it("enforces admin auth and validates query parameters on GET /forge/results", async () => {
    const admin = await createActor({ name: uniq("admin"), kind: "human", role: "admin" });
    const member = await createActor({ name: uniq("member"), kind: "human", role: "member" });
    const proj = await createProject({ key: uniq("pv"), name: uniq("proj-v") });
    const t = await createTicket(admin.actor.id, { projectId: proj.id, title: "V1" });
    await db.insert(forgeRuns).values([makeRun(t.id, "lane-v:m", "passed", null, new Date())]);

    const adminHeaders = { Authorization: `Bearer ${admin.apiKey}` };
    const memberHeaders = { Authorization: `Bearer ${member.apiKey}` };

    const okRes = await app.request(`/forge/results?projectId=${proj.id}&days=30`, { headers: adminHeaders });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual([
      { lane: "lane-v", model: "m", tickets: 1, firstTry: 1, passed: 1, medianMinutes: null, mostRefused: null },
    ]);

    expect((await app.request(`/forge/results?projectId=${proj.id}`, { headers: memberHeaders })).status).toBe(403);
    expect((await app.request(`/forge/results?projectId=${proj.id}`)).status).toBe(401);
    expect((await app.request("/forge/results?days=0", { headers: adminHeaders })).status).toBe(400);
    expect((await app.request("/forge/results?days=366", { headers: adminHeaders })).status).toBe(400);
    expect((await app.request("/forge/results?days=abc", { headers: adminHeaders })).status).toBe(400);
    expect((await app.request("/forge/results?projectId=x", { headers: adminHeaders })).status).toBe(400);
  });

  it("uses a constant number of queries regardless of ticket count", async () => {
    const admin = await createActor({ name: uniq("admin"), kind: "human", role: "admin" });
    const proj = await createProject({ key: uniq("pq"), name: uniq("proj-q") });
    const tickets = await Promise.all(
      [1, 2, 3, 4, 5, 6].map((i) => createTicket(admin.actor.id, { projectId: proj.id, title: `Q${i}` })),
    );
    const at = new Date("2026-12-18T10:00:00Z");

    await db.insert(forgeRuns).values(
      tickets.slice(0, 2).map((t, i) => makeRun(t.id, "lane-q:m", "passed", null, new Date(at.getTime() + i * 60_000))),
    );
    const spy = vi.spyOn(db, "select");
    try {
      await workerResults({ projectId: proj.id, days: 30, now });
      const countTwo = spy.mock.calls.length;

      await db.insert(forgeRuns).values(
        tickets.slice(2).map((t, i) => makeRun(t.id, "lane-q:m", "passed", null, new Date(at.getTime() + (i + 2) * 60_000))),
      );
      spy.mockClear();
      await workerResults({ projectId: proj.id, days: 30, now });
      const countSix = spy.mock.calls.length;

      expect(countTwo).toBeLessThanOrEqual(2);
      expect(countSix).toBe(countTwo);
    } finally {
      spy.mockRestore();
    }
  });
});

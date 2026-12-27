import { describe, it, expect, afterEach } from "vitest";
import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { db } from "../src/db/client.js";
import { agentSessions, aiUsageLogs, forgeRuns } from "../src/db/schema.js";
import { getAiUsage } from "../src/services/system.js";
import { accountRunCounts } from "../src/api/relay-accounts-routes.js";

const sessionIds: string[] = [];
const runIds: string[] = [];

afterEach(async () => {
  if (sessionIds.length) {
    await db.delete(agentSessions).where(inArray(agentSessions.id, sessionIds));
    sessionIds.length = 0;
  }
  if (runIds.length) {
    await db.delete(forgeRuns).where(inArray(forgeRuns.id, runIds));
    runIds.length = 0;
  }
});

describe("usage numbers", () => {
  it("excludes sessions older than 7 days and keeps separate rows for distinct agents with the same status", async () => {
    const suffix = randomUUID().slice(0, 8);
    const agentA = `usage-a-${suffix}`;
    const agentB = `usage-b-${suffix}`;
    const agentOld = `usage-old-${suffix}`;
    const oldDate = new Date(Date.now() - 10 * 86_400_000);
    const now = new Date();

    const rows = [
      { id: randomUUID(), agentName: agentOld, status: "passed", createdAt: oldDate, updatedAt: oldDate },
      { id: randomUUID(), agentName: agentA, status: "running", createdAt: now, updatedAt: now },
      { id: randomUUID(), agentName: agentB, status: "running", createdAt: now, updatedAt: now },
    ];
    for (const r of rows) sessionIds.push(r.id);
    await db.insert(agentSessions).values(rows);

    const usage = await getAiUsage();
    expect(usage.agents.find((r) => r.agentName === agentOld)).toBeUndefined();
    const runningTotal = usage.agents
      .filter((r) => (r.agentName === agentA || r.agentName === agentB) && r.status === "running")
      .reduce((s, r) => s + Number(r.count), 0);
    expect(runningTotal).toBe(2);
  });

  it("adds up more than two billion tokens", async () => {
    const provider = `big-${randomUUID().slice(0, 8)}`;
    try {
      await db.insert(aiUsageLogs).values([0, 1].map(() => ({ provider, model: "work", tokens: 2_000_000_000, cost: 2_000_000_000 })));
      const row = (await getAiUsage()).usage.find((u) => u.provider === provider);
      expect(row).toMatchObject({ tokens: 4_000_000_000, cost: 4_000_000_000, estimatedTokens: 4_000_000_000 });
    } finally {
      await db.delete(aiUsageLogs).where(eq(aiUsageLogs.provider, provider));
    }
  });

  it("counts account runs across all forge_runs rows beyond 500", async () => {
    const suffix = randomUUID().slice(0, 8);
    const lane = `lane-${suffix}`;
    const acct = `acct-${suffix}`;
    const ticketId = randomUUID();
    const total = 510;
    const base = Date.now() - total * 1000;

    const rows = Array.from({ length: total }, (_, i) => {
      const id = randomUUID();
      runIds.push(id);
      return {
        id,
        ticketId,
        status: "passed",
        stage: "review",
        planAgent: `${lane}:m1`,
        workAgent: `${lane}:m1`,
        reviewAgent: `${lane}:m1`,
        accounts: { work: acct },
        startedAt: new Date(base + i * 1000),
      };
    });
    await db.insert(forgeRuns).values(rows);

    const counts = await accountRunCounts();
    const entry = counts.get(`${lane}\u0000${acct}`);
    expect(entry?.runs).toBe(total);
    expect(entry?.lastRunAt).toBe(new Date(base + (total - 1) * 1000).toISOString());
  });
});

import { describe, it, expect, afterEach } from "vitest";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, appendFileSync, existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { markInterruptedRuns, getRunOutput, awaitRun, stopRun, startTimeReader } from "../src/forge/runs.js";
import { pidAlive } from "../src/db/lifecycle.js";
import { db } from "../src/db/client.js";
import { agentSessions, forgeRuns } from "../src/db/schema.js";
import { createActor } from "../src/services/actors.js";
import { createProject } from "../src/services/projects.js";
import { createTicket } from "../src/services/tickets.js";
import { getTicket } from "../src/services/history.js";
import { listComments } from "../src/services/comments.js";
import { startAgentSession } from "../src/services/usage.js";

process.env.EMBED_PROVIDER = "fake";

const spawned: number[] = [];
const originalStartReader = startTimeReader.read;

// A real, live process for the dead-pid test (the only test needing a real child).
function sleeper(): number {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1e9)"],
    { stdio: "ignore", detached: true });
  child.unref();
  spawned.push(child.pid!);
  return child.pid!;
}

function kill(pid: number) { try { process.kill(pid); } catch { /* already gone */ } }

async function poll(fn: () => boolean, timeoutMs = 20_000) {
  const start = Date.now();
  while (!fn()) {
    if (Date.now() - start > timeoutMs) throw new Error("poll timed out");
    await new Promise((r) => setTimeout(r, 25));
  }
}

function tmpLog(): string {
  const p = join(mkdtempSync(join(tmpdir(), "reattach-log-")), "run.log");
  writeFileSync(p, "pre-restart output\n");
  return p;
}

async function insertRow(v: { pid: number | null; logPath: string; runToken: string; procStartedAt: string | null; ticketId?: string }): Promise<string> {
  const id = randomUUID();
  await db.insert(forgeRuns).values({
    id, ticketId: v.ticketId ?? randomUUID(), status: "running", stage: "work",
    planAgent: "auto", workAgent: "auto", reviewAgent: "auto",
    pid: v.pid, logPath: v.logPath, runToken: v.runToken, procStartedAt: v.procStartedAt,
    startedAt: new Date(), finishedAt: null,
  });
  return id;
}

async function seedInProgressTicket() {
  const id = randomUUID();
  const { actor } = await createActor({ name: `reattach-${id}`, kind: "human", role: "admin" });
  const project = await createProject({ key: `reattach-${id}`, name: "Reattach" });
  return createTicket(actor.id, { projectId: project.id, title: "reattach test", status: "in_progress" });
}

afterEach(() => {
  while (spawned.length) kill(spawned.pop()!);
  startTimeReader.read = originalStartReader;
});

describe("forge boot reattach", () => {
  it("kills a checks process left by a server that died mid-checks, never a recycled pid", async () => {
    const orphan = sleeper();
    const recycled = sleeper();
    const logA = tmpLog(), logB = tmpLog();
    writeFileSync(`${logA}.checks`, `${orphan} ${startTimeReader.read(orphan)}`);
    writeFileSync(`${logB}.checks`, `${recycled} not-its-start-time`);
    await insertRow({ pid: null, logPath: logA, runToken: randomUUID(), procStartedAt: null });
    await insertRow({ pid: null, logPath: logB, runToken: randomUUID(), procStartedAt: null });

    await markInterruptedRuns();

    await poll(() => !pidAlive(orphan));
    expect(pidAlive(recycled)).toBe(true);
    expect(existsSync(`${logA}.checks`)).toBe(false);
  });

  it("live pid + matching start time: reattached via the real OS reader, output continues from the log", async () => {
    const pid = sleeper();                          // real live child
    const started = startTimeReader.read(pid);      // real reader; must be non-null on this platform
    expect(started).not.toBeNull();
    const logPath = tmpLog();
    const id = await insertRow({ pid, logPath, runToken: randomUUID(), procStartedAt: started });

    const marked = await markInterruptedRuns();     // no stub: real reader re-reads the same start time

    const [row] = await db.select().from(forgeRuns).where(eq(forgeRuns.id, id));
    expect(row.status).toBe("running");
    expect(row.finishedAt).toBeNull();
    expect(marked).not.toContain(row.ticketId);
    expect(getRunOutput(id, 0)?.status).toBe("running");

    appendFileSync(logPath, "LIVE-AFTER-REATTACH\n");
    await poll(() => (getRunOutput(id, 0)?.chunk ?? "").includes("LIVE-AFTER-REATTACH"));

    kill(pid);
    await poll(() => getRunOutput(id, 0)?.status !== "running");
    await awaitRun(id);
    const [settled] = await db.select().from(forgeRuns).where(eq(forgeRuns.id, id));
    expect(settled.status).toBe("interrupted");
  });

  it("dead pid: marked interrupted, exactly as today", async () => {
    const pid = sleeper();
    kill(pid);
    await poll(() => { try { process.kill(pid, 0); return false; } catch { return true; } });
    const id = await insertRow({ pid, logPath: tmpLog(), runToken: randomUUID(), procStartedAt: randomUUID() });
    const session = await startAgentSession("work:left-over");

    const marked = await markInterruptedRuns();
    const [row] = await db.select().from(forgeRuns).where(eq(forgeRuns.id, id));
    expect(row.status).toBe("interrupted");
    expect(row.finishedAt).not.toBeNull();
    expect(marked).toContain(row.ticketId);
    const [left] = await db.select().from(agentSessions).where(eq(agentSessions.id, session!));
    expect(left.status).toBe("interrupted");
  });

  it("live pid + NON-matching start time: interrupted, never adopted (recycled-pid guard)", async () => {
    const pid = sleeper();
    const expected = "111111";
    const actual = "222222";                        // different start time = recycled pid
    const id = await insertRow({ pid, logPath: tmpLog(), runToken: randomUUID(), procStartedAt: expected });

    startTimeReader.read = (p: number) => (p === pid ? actual : null);

    const marked = await markInterruptedRuns();
    const [row] = await db.select().from(forgeRuns).where(eq(forgeRuns.id, id));
    expect(row.status).toBe("interrupted");
    expect(marked).toContain(row.ticketId);
    expect(getRunOutput(id, 0)).toBeUndefined();    // stranger never entered the runs map
  });

  it("stopping a reattached run actually kills the process", async () => {
    const ticket = await seedInProgressTicket();
    const pid = sleeper(); // Real live pid
    const logPath = tmpLog();
    const started = "424242";
    const id = await insertRow({ pid, logPath, runToken: randomUUID(), procStartedAt: started, ticketId: ticket.id });

    startTimeReader.read = (p: number) => (p === pid ? started : null);

    const marked = await markInterruptedRuns();
    const [row] = await db.select().from(forgeRuns).where(eq(forgeRuns.id, id));
    expect(row.status).toBe("running");
    expect(marked).not.toContain(row.ticketId);
    expect(pidAlive(pid)).toBe(true);

    const stopped = await stopRun(id);
    expect(stopped).toBe(true);
    expect(pidAlive(pid)).toBe(false);

    await awaitRun(id);
    const [settled] = await db.select().from(forgeRuns).where(eq(forgeRuns.id, id));
    expect(settled.status).toBe("stopped");
    const afterTicket = await getTicket(ticket.id);
    expect(afterTicket.status).toBe("planned");
    const ticketComments = await listComments(ticket.id);
    expect(ticketComments.some((c) => c.kind === "report" && c.body.includes("forge: run stopped"))).toBe(true);
  });

  it("reattached run exiting on its own settles interrupted and leaves ticket unchanged", async () => {
    const ticket = await seedInProgressTicket();
    const pid = sleeper();
    const logPath = tmpLog();
    const started = "434343";
    const id = await insertRow({ pid, logPath, runToken: randomUUID(), procStartedAt: started, ticketId: ticket.id });

    startTimeReader.read = (p: number) => (p === pid ? started : null);

    const marked = await markInterruptedRuns();
    const [row] = await db.select().from(forgeRuns).where(eq(forgeRuns.id, id));
    expect(row.status).toBe("running");
    expect(marked).not.toContain(row.ticketId);

    kill(pid);
    await poll(() => getRunOutput(id, 0)?.status !== "running");
    await awaitRun(id);
    const [settled] = await db.select().from(forgeRuns).where(eq(forgeRuns.id, id));
    expect(settled.status).toBe("interrupted");
    expect((await getTicket(ticket.id)).status).toBe("in_progress");
    expect((await listComments(ticket.id)).some((c) => c.body.includes("forge: run stopped"))).toBe(false);
  });
});

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import type { AgentResult } from "../src/relay/invoke.js";

const stub = vi.hoisted(() => ({ fn: undefined as ((...args: any[]) => Promise<AgentResult>) | undefined }));
vi.mock("../src/relay/dispatch.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../src/relay/dispatch.js")>();
  return {
    ...orig,
    runAgent: (...args: any[]) => (stub.fn ? stub.fn(...args) : (orig.runAgent as any)(...args)),
  };
});

import { startPipeline, awaitRun } from "../src/forge/runs.js";
import { plannerFailure, failureLine } from "../src/forge/run-agents.js";
import { createActor } from "../src/services/actors.js";
import { createProject } from "../src/services/projects.js";
import { createTicket } from "../src/services/tickets.js";
import { listComments } from "../src/services/comments.js";
import { db } from "../src/db/client.js";
import { forgeRuns } from "../src/db/schema.js";
import type { RelayConfig } from "../src/relay/config.js";

process.env.EMBED_PROVIDER = "fake";
const FAKE_AGENT = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-agent.mjs");

function uniq(p: string) { return `${p}-${Date.now()}-${randomUUID().slice(0, 8)}`; }
async function seedTicket(title: string) {
  const { actor } = await createActor({ name: uniq("planfail-actor"), kind: "human", role: "admin" });
  const project = await createProject({ key: uniq("planfail-proj"), name: "Forge" });
  const ticket = await createTicket(actor.id, { projectId: project.id, title });
  return { actorId: actor.id, ticket };
}

async function waitForPersistedRun(runId: string, timeoutMs = 20_000) {
  const start = Date.now();
  for (;;) {
    const [row] = await db.select().from(forgeRuns).where(eq(forgeRuns.id, runId));
    if (row && row.status !== "running") return row;
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for persisted run ${runId}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

let workdir: string, sandboxRoot: string;
beforeEach(() => {
  workdir = mkdtempSync(join(tmpdir(), "planfail-base-"));
  const g = (...a: string[]) => execFileSync("git", a, { cwd: workdir });
  g("init", "-b", "main"); g("config", "user.email", "t@t"); g("config", "user.name", "t");
  writeFileSync(join(workdir, "readme.md"), "base\n");
  g("add", "-A"); g("commit", "-m", "base");
  sandboxRoot = mkdtempSync(join(tmpdir(), "planfail-sbx-"));
  process.env.VIBEOPS_SANDBOX_ROOT = sandboxRoot;
});
afterEach(() => {
  stub.fn = undefined;
  delete process.env.VIBEOPS_SANDBOX_ROOT;
  rmSync(workdir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  rmSync(sandboxRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

function config(): RelayConfig {
  return { workdir, agents: { a: { cmd: [process.execPath, FAKE_AGENT], roles: ["plan", "work", "review"] } } };
}
const names = { planAgent: "a", workAgent: "a", reviewAgent: "a" };

// Runs the pipeline with the planner stubbed to return `res`; returns the persisted row and the single bounce comment.
async function failPlanner(res: AgentResult) {
  stub.fn = async () => res;
  const { actorId, ticket } = await seedTicket("planner failure");
  const { runId } = await startPipeline(actorId, config(), { ticketId: ticket.id, ...names });
  await awaitRun(runId);
  const row = await waitForPersistedRun(runId);
  const reports = (await listComments(ticket.id)).filter((c) => c.kind === "report");
  expect(reports).toHaveLength(1);
  return { row, body: reports[0].body };
}

describe("planner failure records exit code and stderr", () => {
  it("stderr tail and exit code reach the bounce comment; causeDetail carries the exit code", async () => {
    const { row, body } = await failPlanner({ ok: false, output: "", exitCode: 1, stderrTail: "rate limited" });
    expect(body).toContain("rate limited");
    expect(body).toContain("exit 1");
    expect(row.cause).toBe("planner");
    expect(row.causeDetail).toBe("planner failed (exit 1): rate limited");
  });

  it("no output, no stderr: the bounce body is never empty", async () => {
    const { body } = await failPlanner({ ok: false, output: "", exitCode: 2 });
    expect(body).toContain("planner exited with no output (exit 2)");
  });

  it("signal kill: causeDetail names the signal", async () => {
    const { row } = await failPlanner({ ok: false, output: "", exitCode: null, signal: "SIGKILL" });
    expect(row.causeDetail).toBe("planner failed (signal SIGKILL)");
  });
});

describe("failureLine", () => {
  it("takes the last line with an error word, else the last non-empty line", () => {
    expect(failureLine("start\nError: bad thing\nall done\n")).toBe("Error: bad thing");
    expect(failureLine("start\nTypeError: x is not a function\n    at run (a.js:1:1)\n")).toBe("TypeError: x is not a function");
    expect(failureLine("first\n\n  second  \n\n")).toBe("second");
  });

  it("caps at 200 chars and redacts secrets", () => {
    expect(failureLine("error: " + "x".repeat(500))).toHaveLength(200);
    const fake = "sk-ant-" + "api03-" + "A".repeat(28);
    expect(failureLine(`error: token ${fake}`)).not.toContain(fake);
  });

  it("returns undefined on blank input", () => {
    expect(failureLine("")).toBeUndefined();
    expect(failureLine("  \n\r\n ")).toBeUndefined();
  });
});

describe("plannerFailure", () => {
  it("why names the exit code, or the signal when one is set", () => {
    expect(plannerFailure({ ok: false, output: "", exitCode: 1 }).why).toBe("planner failed (exit 1)");
    expect(plannerFailure({ ok: false, output: "", exitCode: null, signal: "SIGKILL" }).why).toBe("planner failed (signal SIGKILL)");
    expect(plannerFailure({ ok: false, output: "" }).why).toBe("planner failed");
  });

  it("nothing known: text says exit unknown", () => {
    expect(plannerFailure({ ok: false, output: "" }).text).toBe("planner exited with no output (exit unknown)");
  });

  it("dedupes: stderr already at the end of the merged output is shown once", () => {
    const f = plannerFailure({ ok: false, output: "log line\nrate limited\n", exitCode: 1, stderrTail: "rate limited\n" });
    expect(f.text.split("rate limited").length - 1).toBe(1);
    expect(f.text).not.toContain("stderr (last");
    expect(f.text).toContain("stdout:");
  });

  it("a 5000-char stderr is trimmed to its last 2000 chars", () => {
    const f = plannerFailure({ ok: false, output: "", exitCode: 1, stderrTail: "x".repeat(5000) });
    expect(f.text).toContain("x".repeat(2000));
    expect(f.text).not.toContain("x".repeat(2001));
  });
});

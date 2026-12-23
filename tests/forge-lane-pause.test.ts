import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { startPipeline, awaitRun } from "../src/forge/runs.js";
import { ensureSandbox, forgeCommit } from "../src/forge/sandbox.js";
import { markExhausted } from "../src/relay/account-state.js";
import { createActor } from "../src/services/actors.js";
import { createProject } from "../src/services/projects.js";
import { createTicket, updateTicket } from "../src/services/tickets.js";
import { addComment } from "../src/services/comments.js";
import { ConflictError } from "../src/services/errors.js";
import { db } from "../src/db/client.js";
import { forgeRuns } from "../src/db/schema.js";
import type { RelayAccount, RelayConfig } from "../src/relay/config.js";

process.env.EMBED_PROVIDER = "fake";

function uniq(p: string) { return `${p}-${Date.now()}-${randomUUID().slice(0, 8)}`; }
async function seedTicket() {
  const { actor } = await createActor({ name: uniq("pause-actor"), kind: "human", role: "admin" });
  const project = await createProject({ key: uniq("pause-proj"), name: "Forge" });
  const ticket = await createTicket(actor.id, { projectId: project.id, title: "lane pause" });
  return { actorId: actor.id, ticket };
}

let workdir: string, sandboxRoot: string;
beforeEach(() => {
  workdir = mkdtempSync(join(tmpdir(), "pause-base-"));
  const g = (...a: string[]) => execFileSync("git", a, { cwd: workdir });
  g("init", "-b", "main"); g("config", "user.email", "t@t"); g("config", "user.name", "t");
  writeFileSync(join(workdir, "readme.md"), "base\n");
  g("add", "-A"); g("commit", "-m", "base");
  sandboxRoot = mkdtempSync(join(tmpdir(), "pause-sbx-"));
  process.env.VIBEOPS_SANDBOX_ROOT = sandboxRoot;
});
afterEach(() => {
  delete process.env.VIBEOPS_SANDBOX_ROOT;
  rmSync(workdir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  rmSync(sandboxRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

// The lane under test fails at once, so a run that is allowed to start ends quickly.
function setup(accounts?: RelayAccount[]) {
  const lane = uniq("lane"), spare = uniq("spare");
  const agent = { cmd: [process.execPath, "-e", "process.exit(1)"], roles: ["plan", "work", "review"] };
  const config: RelayConfig = { workdir, agents: { [lane]: { ...agent, ...(accounts ? { accounts } : {}) }, [spare]: agent } };
  return { lane, spare, config };
}

type Role = "plan" | "work";
type Seed = { minutesAgo: number; cause?: string; detail?: string; stage?: string; account?: string; status?: string };
const CRASH = "worker failed: Error: 401 unauthorized";
const PLANNER = "planner failed (exit 1): Error: 401 unauthorized";

async function seed(ticketId: string, lane: string, role: Role, rows: Seed[]) {
  for (const r of rows) {
    const at = new Date(Date.now() - r.minutesAgo * 60_000);
    await db.insert(forgeRuns).values({
      id: randomUUID(), ticketId, status: r.status ?? "failed", stage: r.stage ?? role,
      planAgent: lane, workAgent: lane, reviewAgent: lane,
      cause: r.cause ?? (role === "plan" ? "planner" : "crash"),
      causeDetail: r.detail ?? (role === "plan" ? PLANNER : CRASH),
      accounts: r.account ? { [role]: r.account } : null,
      startedAt: at, finishedAt: at,
    });
  }
}

async function start(s: ReturnType<typeof setup>, actorId: string, ticketId: string, role: Role, extra: { force?: boolean; resumeStage?: "plan" | "review" } = {}) {
  const names = { planAgent: s.spare, workAgent: s.spare, reviewAgent: s.spare, [`${role}Agent`]: s.lane };
  const { runId } = await startPipeline(actorId, s.config, { ticketId, ...names, ...extra });
  await awaitRun(runId);
  return runId;
}

async function refusal(p: Promise<unknown>): Promise<string> {
  const e = await p.then(() => undefined, (err: unknown) => err);
  expect(e).toBeInstanceOf(ConflictError);
  return (e as Error).message;
}

const TWO: Seed[] = [{ minutesAgo: 5 }, { minutesAgo: 10 }];

describe("lane pause after two identical infrastructure failures", () => {
  it("a lane with two identical infrastructure failures is refused", async () => {
    const s = setup();
    const { actorId, ticket } = await seedTicket();
    await seed(ticket.id, s.lane, "work", TWO);
    const msg = await refusal(start(s, actorId, ticket.id, "work"));
    expect(msg).toContain(`lane "${s.lane}" is paused for work`);
    expect(msg).toContain(CRASH);
    expect(msg).toContain(`Choose another lane (${s.spare})`);
    expect(msg).toContain("start a new run with force");
  });

  it("the same for the plan role", async () => {
    const s = setup();
    const { actorId, ticket } = await seedTicket();
    await seed(ticket.id, s.lane, "plan", TWO);
    const msg = await refusal(start(s, actorId, ticket.id, "plan"));
    expect(msg).toContain(`lane "${s.lane}" is paused for plan`);
    expect(msg).toContain(PLANNER);
  });

  it("a planned ticket starts although its plan lane is paused", async () => {
    const s = setup();
    const { actorId, ticket } = await seedTicket();
    await addComment(actorId, ticket.id, "1. do the thing", "plan");
    await updateTicket(actorId, ticket.id, ticket.version, { status: "planned" });
    await seed(ticket.id, s.lane, "plan", TWO);
    await expect(start(s, actorId, ticket.id, "plan")).resolves.toEqual(expect.any(String));
  });

  it.each<Role>(["plan", "work"])("a resume from plan checks the %s lane", async (role) => {
    const s = setup();
    const { actorId, ticket } = await seedTicket();
    await seed(ticket.id, s.lane, role, TWO);
    const msg = await refusal(start(s, actorId, ticket.id, role, { resumeStage: "plan" }));
    expect(msg).toContain(`lane "${s.lane}" is paused for ${role}`);
  });

  it.each<[string, Role, Seed[]]>([
    ["a different error line", "work", [{ minutesAgo: 5, detail: "worker failed: Error: 500 server error" }, { minutesAgo: 10 }]],
    ["the same line but 61 minutes old", "work", [{ minutesAgo: 61 }, { minutesAgo: 62 }]],
    ["only the newest within the hour", "work", [{ minutesAgo: 5 }, { minutesAgo: 61 }]],
    ["newest run rejected by the reviewer", "work", [{ minutesAgo: 1, status: "rejected", stage: "review", cause: "reviewer", detail: "bad" }, ...TWO]],
    ["only one failure", "work", [{ minutesAgo: 5 }]],
    ["two agent timeouts", "work", [5, 10].map((minutesAgo) => ({ minutesAgo, detail: "worker failed: [forge: agent timed out after 1800s; killed]" }))],
    ["a worker that failed without output", "work", [5, 10].map((minutesAgo) => ({ minutesAgo, detail: "worker failed" }))],
    ["a planner that failed without output", "plan", [5, 10].map((minutesAgo) => ({ minutesAgo, detail: "planner failed (exit 1)" }))],
    ["the other failure never reached the role", "work", [{ minutesAgo: 5 }, { minutesAgo: 10, stage: "plan" }]],
    ["a planner rule break, not a failed planner", "plan", [{ minutesAgo: 5, detail: "planner returned an empty plan" }, { minutesAgo: 10, detail: "planner returned an empty plan" }]],
  ])("does not block: %s", async (_name, role, rows) => {
    const s = setup();
    const { actorId, ticket } = await seedTicket();
    await seed(ticket.id, s.lane, role, rows);
    await expect(start(s, actorId, ticket.id, role)).resolves.toEqual(expect.any(String));
  });

  it("does not block: the same error on another account, so the next account of a lane is free", async () => {
    const dirs = mkdtempSync(join(tmpdir(), "pause-acct-"));
    try {
      const one = { id: "one", label: "One", configDir: join(dirs, "1"), priority: 1 };
      const s = setup([one, { id: "two", label: "Two", configDir: join(dirs, "2"), priority: 2 }]);
      const { actorId, ticket } = await seedTicket();
      const limit = { cause: "usage_limit", detail: "worker failed: usage limit", account: "one" };
      await seed(ticket.id, s.lane, "work", [{ minutesAgo: 5, ...limit }, { minutesAgo: 10, ...limit }]);
      expect(await refusal(start(s, actorId, ticket.id, "work"))).toContain(`lane "${s.lane}" (account one)`);
      await markExhausted(one, new Date(Date.now() + 60 * 60_000), "usage limit");
      await expect(start(s, actorId, ticket.id, "work")).resolves.toEqual(expect.any(String));
    } finally {
      rmSync(dirs, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });

  it("request ids in the error line do not hide a repeat", async () => {
    const s = setup();
    const { actorId, ticket } = await seedTicket();
    await seed(ticket.id, s.lane, "work", [
      { minutesAgo: 5, detail: "worker failed: Error: 401 request req_011CAbc9 at 2026-11-17T10:00:00Z" },
      { minutesAgo: 10, detail: "worker failed: Error: 401 request req_099ZZxy1 at 2026-11-17T09:55:12Z" },
    ]);
    expect(await refusal(start(s, actorId, ticket.id, "work"))).toContain("req_011CAbc9");
  });

  it("force starts anyway", async () => {
    const s = setup();
    const { actorId, ticket } = await seedTicket();
    await seed(ticket.id, s.lane, "work", TWO);
    await expect(start(s, actorId, ticket.id, "work", { force: true })).resolves.toEqual(expect.any(String));
  });

  it("a review-only resume is not blocked", async () => {
    const s = setup();
    const { actorId, ticket } = await seedTicket();
    const sandbox = await ensureSandbox(workdir, ticket.id);
    writeFileSync(join(sandbox, "work.txt"), "done\n");
    await forgeCommit(ticket.id, "work");
    await seed(ticket.id, s.lane, "plan", TWO);
    await seed(ticket.id, s.lane, "work", TWO);
    const names = { planAgent: s.lane, workAgent: s.lane, reviewAgent: s.spare };
    const { runId } = await startPipeline(actorId, s.config, { ticketId: ticket.id, ...names, resumeStage: "review" });
    await awaitRun(runId);
  });
});

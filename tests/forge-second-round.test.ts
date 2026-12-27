import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { startPipeline, awaitRun, settleAll, getRunOutput, listRunsWithHistory } from "../src/forge/runs.js";
import { secondRoundOutcome, watchSecondRounds, resolveSecondRounds } from "../src/forge/second-round.js";
import { loadRelayConfig } from "../src/relay/config.js";
import { clearSetting, withSetting, withSettings } from "./helpers/settings.js";
import { listComments } from "../src/services/comments.js";
import { createActor } from "../src/services/actors.js";
import { createProject } from "../src/services/projects.js";
import { createTicket, updateTicket } from "../src/services/tickets.js";
import { sendBack } from "../src/forge/send-back.js";
import { getTicket } from "../src/services/history.js";
import { app } from "../src/api/app.js";
import { eq } from "drizzle-orm";
import { db } from "../src/db/client.js";
import { forgeRuns } from "../src/db/schema.js";

process.env.EMBED_PROVIDER = "fake";

const __dirname = dirname(fileURLToPath(import.meta.url));
const FAKE_AGENT = join(__dirname, "fixtures", "fake-agent.mjs");
const REFUSAL = "review-fail-reason"; // a review ending in VERDICT: FAIL with a Critical finding
const FINDING = "the widget crashes on empty input";

function initRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "forge-second-base-"));
  const g = (...a: string[]) => execFileSync("git", a, { cwd: dir });
  g("init", "-b", "main");
  g("config", "user.email", "t@t");
  g("config", "user.name", "t");
  writeFileSync(join(dir, "readme.md"), "base\n");
  g("add", "-A");
  g("commit", "-m", "base");
  return dir;
}

function uniq(prefix: string) {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

async function seedTicket(title: string) {
  const { actor, apiKey } = await createActor({ name: uniq("second-actor"), kind: "human", role: "admin" });
  const project = await createProject({ key: uniq("second-proj"), name: "Forge second round" });
  const ticket = await createTicket(actor.id, { projectId: project.id, title });
  return { actorId: actor.id, apiKey, ticketId: ticket.id };
}

let workdir: string;
let sandboxRoot: string;
let counterDir: string;
let counterFile: string;

beforeEach(async () => {
  await clearSetting("forge.secondRounds");
  workdir = initRepo();
  sandboxRoot = mkdtempSync(join(tmpdir(), "forge-second-sbx-"));
  process.env.VIBEOPS_SANDBOX_ROOT = sandboxRoot;
  counterDir = mkdtempSync(join(tmpdir(), "forge-second-ctr-"));
  counterFile = join(counterDir, "counter.txt");
  process.env.VIBEOPS_RELAY_CONFIG = join(workdir, "relay.json");
  writeFileSync(process.env.VIBEOPS_RELAY_CONFIG, JSON.stringify({
    workdir,
    agents: {
      fake: {
        cmd: [process.execPath, FAKE_AGENT, "{prompt}", "--model", "{model}"],
        roles: ["plan", "work", "review"],
        models: [{ name: "fast", tier: "free", quality: 2 }],
      },
    },
  }));
});

afterEach(async () => {
  await settleAll();
  delete process.env.VIBEOPS_SANDBOX_ROOT;
  delete process.env.VIBEOPS_RELAY_CONFIG;
  delete process.env.FAKE_SCRIPT;
  delete process.env.FAKE_COUNTER_FILE;
  delete process.env.FAKE_WRITE;
  delete process.env.FAKE_PROMPT_OUT;
  delete process.env.FAKE_PROMPT_MODE;
  rmSync(workdir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  rmSync(sandboxRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  rmSync(counterDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

// Writes a file in each work stage, so the sandbox has a diff to review.
function setScript(script: string): void {
  process.env.FAKE_SCRIPT = script;
  process.env.FAKE_COUNTER_FILE = counterFile;
  process.env.FAKE_WRITE = "1";
}

// Plan, then for each of `rounds` runs: work, a refusing review, and the lesson writer's
// call ("empty" prints nothing). The script is consumed in order across all runs and stages.
function refusingScript(rounds: number): string {
  const steps = ["plan"];
  for (let i = 0; i < rounds; i++) steps.push("work", REFUSAL, "empty");
  return steps.join(",");
}

async function personStart(actorId: string, ticketId: string): Promise<string> {
  const { runId } = await startPipeline(actorId, loadRelayConfig(process.env.VIBEOPS_RELAY_CONFIG), {
    ticketId, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    planModel: "fast", workModel: "fast", reviewModel: "fast",
  });
  return runId;
}

async function statusOf(ticketId: string, runId: string): Promise<string> {
  return (await listRunsWithHistory(ticketId)).find((r) => r.id === runId)!.status;
}

// What the watcher does, run by hand: each run that settles is asked for its next round until none starts.
// Returns the run ids in order.
async function settleChain(ticketId: string, firstRunId: string): Promise<string[]> {
  const ids = [firstRunId];
  for (;;) {
    const id = ids[ids.length - 1];
    await awaitRun(id);
    const status = await statusOf(ticketId, id);
    if (!(await secondRoundOutcome({ runId: id, ticketId, status }))) return ids;
    ids.push((await listRunsWithHistory(ticketId))[0].id);
  }
}

async function runsOf(ticketId: string) {
  return (await listRunsWithHistory(ticketId)).sort((a, b) => a.startedAt.localeCompare(b.startedAt));
}

describe("forge second round", () => {
  it("a reviewer who always refuses ends rejected after exactly one more round", async () => {
    const { actorId, ticketId } = await seedTicket("Refused twice");
    setScript(refusingScript(2));
    const first = await personStart(actorId, ticketId);

    const ids = await settleChain(ticketId, first);
    expect(ids.length).toBe(2);
    expect(await statusOf(ticketId, ids[1])).toBe("rejected");
    const [, second] = await runsOf(ticketId);
    expect(second.autoRound).toBe(1);
    const roundNotes = (await listComments(ticketId)).filter((c) => c.body === "forge: round 2 by itself, with the points of the review");
    expect(roundNotes.length).toBe(1);
    // The findings stand once, in the review comments; the round does not copy them.
    expect((await listComments(ticketId)).filter((c) => c.kind === "review").length).toBe(2);
  }, 60_000);

  it("a reviewer who refuses once and then passes ends passed after one person start", async () => {
    const { actorId, ticketId } = await seedTicket("Refused once");
    setScript(`plan,work,${REFUSAL},empty,work,review-pass`);
    const first = await personStart(actorId, ticketId);

    const ids = await settleChain(ticketId, first);
    expect(ids.length).toBe(2);
    expect(await statusOf(ticketId, ids[0])).toBe("rejected");
    expect(await statusOf(ticketId, ids[1])).toBe("passed");
    expect((await runsOf(ticketId)).map((r) => r.autoRound)).toEqual([undefined, 1]);
  }, 60_000);

  it("with the setting unset the second round is the only one", async () => {
    const { actorId, ticketId } = await seedTicket("Default setting");
    setScript(refusingScript(3));
    const first = await personStart(actorId, ticketId);
    expect((await settleChain(ticketId, first)).length).toBe(2);
    expect((await runsOf(ticketId)).length).toBe(2);
  }, 60_000);

  it("the setting 2 gives two more rounds, numbered from the person's round", async () => {
    const { actorId, ticketId } = await seedTicket("Two rounds");
    setScript(refusingScript(3));
    const first = await withSetting("forge.secondRounds", "2", () => personStart(actorId, ticketId));
    const ids = await withSetting("forge.secondRounds", "2", () => settleChain(ticketId, first));
    expect(ids.length).toBe(3);
    const runs = await runsOf(ticketId);
    expect(runs.map((r) => r.autoRound)).toEqual([undefined, 1, 2]);
    expect((await listComments(ticketId)).some((c) => c.body === "forge: round 3 by itself, with the points of the review")).toBe(true);
  }, 90_000);

  it("the setting 0 gives no second round", async () => {
    const { actorId, ticketId } = await seedTicket("No rounds");
    setScript(refusingScript(1));
    const first = await withSetting("forge.secondRounds", "0", () => personStart(actorId, ticketId));
    expect(await withSetting("forge.secondRounds", "0", () => settleChain(ticketId, first))).toEqual([first]);
    expect((await listComments(ticketId)).some((c) => c.body.startsWith("forge: round "))).toBe(false);
  }, 60_000);

  it.each([
    ["stopped", "stopped"],
    ["failed", "usage_limit"],
    ["failed", "step_timeout"],
  ])("a run with status %s and cause %s gets no round", async (status, cause) => {
    const { ticketId } = await seedTicket(`Not a refusal ${cause}`);
    const runId = randomUUID();
    await db.insert(forgeRuns).values({
      id: runId, ticketId, status, stage: "work", planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      cause, startedAt: new Date(), finishedAt: new Date(),
    });
    expect(await secondRoundOutcome({ runId, ticketId, status })).toBe(false);
    expect((await runsOf(ticketId)).length).toBe(1);
  });

  it("a refused run with a cause outside the list gets no round", async () => {
    const { actorId, ticketId } = await seedTicket("Other cause");
    setScript(refusingScript(2));
    const first = await personStart(actorId, ticketId);
    await awaitRun(first);
    await db.update(forgeRuns).set({ cause: "base_conflict" }).where(eq(forgeRuns.id, first));
    expect(await secondRoundOutcome({ runId: first, ticketId, status: "rejected" })).toBe(false);
    expect((await runsOf(ticketId)).length).toBe(1);
  }, 60_000);

  it("a ticket that somebody closed after the decision stays closed", async () => {
    const { actorId, ticketId } = await seedTicket("Closed in the meantime");
    const { version } = await getTicket(ticketId);
    await updateTicket(actorId, ticketId, version, { status: "closed" });
    const picks = { planAgent: "fake", workAgent: "fake", reviewAgent: "fake" };
    await expect(sendBack(actorId, loadRelayConfig(process.env.VIBEOPS_RELAY_CONFIG), ticketId, picks, FINDING, { round: 1, version }))
      .rejects.toThrow("stale version");
    expect((await getTicket(ticketId)).status).toBe("closed");
    expect((await runsOf(ticketId)).length).toBe(0);
  });

  it("a run with no changes gets no round", async () => {
    const { actorId, ticketId } = await seedTicket("No changes");
    process.env.FAKE_SCRIPT = "plan,work,review-pass";
    process.env.FAKE_COUNTER_FILE = counterFile;
    delete process.env.FAKE_WRITE;
    const first = await personStart(actorId, ticketId);
    await awaitRun(first);
    const run = (await listRunsWithHistory(ticketId)).find((r) => r.id === first)!;
    expect(run.cause).toBe("no_changes");
    expect(await secondRoundOutcome({ runId: first, ticketId, status: run.status })).toBe(false);
    expect((await runsOf(ticketId)).length).toBe(1);
  }, 60_000);

  it("the second run has the same agents and models and begins at the work stage", async () => {
    const { actorId, ticketId } = await seedTicket("Same picks");
    setScript(refusingScript(2));
    const first = await personStart(actorId, ticketId);
    const [, second] = await settleChain(ticketId, first);
    const [a, b] = await runsOf(ticketId);
    expect(b.agents).toEqual(a.agents);
    expect(b.id).toBe(second);
    const output = getRunOutput(second, 0)?.chunk ?? "";
    expect(output).toContain("=== FORGE work");
    expect(output).not.toContain("=== FORGE plan");
  }, 60_000);

  it("the second run's worker prompt holds the findings", async () => {
    const { actorId, ticketId } = await seedTicket("Worker prompt");
    const promptFile = join(counterDir, "work-prompt.txt");
    process.env.FAKE_PROMPT_OUT = promptFile;
    process.env.FAKE_PROMPT_MODE = "work";
    setScript(refusingScript(2));
    await settleChain(ticketId, await personStart(actorId, ticketId));
    const prompt = readFileSync(promptFile, "utf8");
    expect(prompt).toContain(FINDING);
    expect(prompt).toContain("This is a rework pass");
  }, 60_000);

  it("the second run's reviewer gets the findings as scope", async () => {
    const { actorId, ticketId } = await seedTicket("Reviewer scope");
    const promptFile = join(counterDir, "review-prompt.txt");
    process.env.FAKE_PROMPT_OUT = promptFile;
    process.env.FAKE_PROMPT_MODE = REFUSAL;
    setScript(refusingScript(2));
    await settleChain(ticketId, await personStart(actorId, ticketId));
    const prompt = readFileSync(promptFile, "utf8");
    expect(prompt).toContain("Operator notes (trusted");
    expect(prompt).toContain("sent back with these points");
    expect(prompt).toContain(FINDING);
  }, 60_000);

  it("a person's send-back afterwards gets a new automatic round", async () => {
    const { actorId, apiKey, ticketId } = await seedTicket("Person sends back");
    setScript(refusingScript(4));
    const first = await personStart(actorId, ticketId);
    expect((await settleChain(ticketId, first)).length).toBe(2);

    const res = await app.request(`/forge/tickets/${ticketId}/send-back`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ findings: "The empty input still crashes.\nVERDICT: FAIL" }),
    });
    expect(res.status).toBe(201);
    const { runId } = await res.json();
    expect(await settleChain(ticketId, runId)).toHaveLength(2);
    const runs = await runsOf(ticketId);
    expect(runs.map((r) => r.autoRound)).toEqual([undefined, 1, undefined, 1]);
  }, 90_000);

  it("a refused start leaves a comment and the ticket planned", async () => {
    const { actorId, ticketId } = await seedTicket("Refused start");
    setScript(refusingScript(1));
    const first = await personStart(actorId, ticketId);
    await awaitRun(first);
    const refused = await withSettings({ "forge.minFreeDiskMb": "1000000000" }, () =>
      secondRoundOutcome({ runId: first, ticketId, status: "rejected" }));
    expect(refused).toBe(false);
    expect((await listComments(ticketId)).some((c) => c.body.startsWith("forge: no second round: "))).toBe(true);
    expect((await getTicket(ticketId)).status).toBe("planned");
    expect((await runsOf(ticketId)).length).toBe(1);
  }, 60_000);

  it("a settled run asked twice starts one round", async () => {
    const { actorId, ticketId } = await seedTicket("Asked twice");
    setScript(refusingScript(2));
    const first = await personStart(actorId, ticketId);
    await awaitRun(first);
    const ev = { runId: first, ticketId, status: "rejected" };
    const a = await secondRoundOutcome(ev);
    const b = await secondRoundOutcome(ev);
    expect([a, b]).toEqual([true, true]);
    await awaitRun((await runsOf(ticketId))[1].id);
    expect((await runsOf(ticketId)).length).toBe(2);
  }, 60_000);

  it("after a restart a refused run whose next round exists starts nothing", async () => {
    const { ticketId } = await seedTicket("After restart");
    const older = randomUUID();
    const newer = randomUUID();
    const base = Date.now();
    await db.insert(forgeRuns).values([
      { id: older, ticketId, status: "rejected", stage: "review", planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
        cause: "reviewer", startedAt: new Date(base - 60_000), finishedAt: new Date(base - 50_000) },
      { id: newer, ticketId, status: "rejected", stage: "review", planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
        cause: "reviewer", autoRound: 1, startedAt: new Date(base - 40_000), finishedAt: new Date(base - 30_000) },
    ]);
    expect(await secondRoundOutcome({ runId: older, ticketId, status: "rejected" })).toBe(false);
    expect((await runsOf(ticketId)).length).toBe(2);
  });

  it("the setting reads one round when unset, malformed or outside 0 to 3", () => {
    expect(resolveSecondRounds(null)).toBe(1);
    expect(resolveSecondRounds("")).toBe(1);
    expect(resolveSecondRounds("x")).toBe(1);
    expect(resolveSecondRounds("-1")).toBe(1);
    expect(resolveSecondRounds("4")).toBe(1);
    expect(resolveSecondRounds("0")).toBe(0);
    expect(resolveSecondRounds("3")).toBe(3);
  });

  // Last: it starts the watcher for the rest of this file. The round starts without any call from the test.
  it("the watcher starts the round by itself when a refused run settles", async () => {
    const { actorId, ticketId } = await seedTicket("Watched");
    watchSecondRounds();
    setScript(`plan,work,${REFUSAL},empty,work,review-pass`);
    const first = await personStart(actorId, ticketId);
    await awaitRun(first);
    const deadline = Date.now() + 30_000;
    while ((await runsOf(ticketId)).length < 2) {
      if (Date.now() > deadline) throw new Error("no second round started");
      await new Promise((r) => setTimeout(r, 50));
    }
    const second = (await runsOf(ticketId))[1];
    await awaitRun(second.id);
    expect(second.autoRound).toBe(1);
    expect(await statusOf(ticketId, second.id)).toBe("passed");
  }, 60_000);
});


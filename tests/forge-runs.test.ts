import { runDoctor, type ProbeStatus } from "../src/relay/doctor.js";
import { describe, it as vitestIt, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, writeFileSync, existsSync, rmSync, mkdirSync, readFileSync, realpathSync, utimesSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { dirname, join, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { and, DrizzleQueryError, eq, inArray } from "drizzle-orm";
import {
  startPipeline,
  stopRun,
  listRuns,
  listRunsWithHistory,
  getRunOutput,
  getRunTimings,
  hasActiveRun,
  markInterruptedRuns,
  resolveWorkdir,
  awaitRun,
  latestRunPolicy,
  resolveMaxActive,
  listInterruptedRuns,
  resolveMinFreeBytes,
  sweepStalledRuns,
  logSizeReader,
  resolvePicks,
} from "../src/forge/runs.js";
import { engine } from "../src/local-llm/engine.js";
import { bounce, type Run } from "../src/forge/run-state.js";
import * as checksMod from "../src/forge/checks.js";
import * as acceptanceMod from "../src/forge/acceptance.js";
import * as sandboxMod from "../src/forge/sandbox.js";
import * as reviewChunksMod from "../src/forge/review-chunks.js";
import { lastVerdict } from "../src/api/forge-routes.js";
import { sandboxPath, sandboxExists, branchName, promoteSandbox, sandboxDiff, hasCommitsToPromote, ensureSandbox, forgeCommit, diskSpaceReader } from "../src/forge/sandbox.js";
import { vibeopsHome } from "../src/runtime/home.js";
import { treeCpuReader } from "../src/runtime/proc-tree-cpu.js";
import { app } from "../src/api/app.js";
import { createActor } from "../src/services/actors.js";
import { createProject, updateProjectRepo } from "../src/services/projects.js";
import { createTicket, updateTicket } from "../src/services/tickets.js";
import * as ticketsSvc from "../src/services/tickets.js";
import * as knowledgeSvc from "../src/services/knowledge.js";
import { addComment, listComments } from "../src/services/comments.js";
import * as commentsSvc from "../src/services/comments.js";
import { getTicket } from "../src/services/history.js";
import { withSetting, withSettings } from "./helpers/settings.js";
import { ConflictError, StaleVersionError } from "../src/services/errors.js";
import { db } from "../src/db/client.js";
import { forgeRuns } from "../src/db/schema.js";
import type { RelayConfig } from "../src/relay/config.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildServer } from "../src/mcp/server.js";

process.env.EMBED_PROVIDER = "fake";
vi.setConfig({ testTimeout: 60_000 }); // hundreds of process starts; a loaded machine needs longer than the default

// This file needs about 17 minutes. FORGE_RUNS_SHARD=2/4 runs every fourth test, starting with the second.
const [shard, shards] = (process.env.FORGE_RUNS_SHARD ?? "1/1").split("/").map(Number);
if (!(shard >= 1 && shard <= shards)) throw new Error("FORGE_RUNS_SHARD must look like 2/4");
let testIndex = 0;
const it = ((...args: Parameters<typeof vitestIt>) => (testIndex++ % shards === shard - 1 ? vitestIt : vitestIt.skip)(...args)) as typeof vitestIt;

const __dirname = dirname(fileURLToPath(import.meta.url));
const FAKE_AGENT = join(__dirname, "fixtures", "fake-agent.mjs");

function initRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "forge-run-base-"));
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

async function connectedClient() {
  const { apiKey } = await createActor({ name: uniq("forge-mcp"), kind: "agent" });
  const server = await buildServer(apiKey);
  const [c, s] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0.0.0" });
  await Promise.all([server.connect(s), client.connect(c)]);
  return client;
}

function parseSseFrames(buf: string): { event?: string; data?: unknown }[] {
  const out: { event?: string; data?: unknown }[] = [];
  for (const block of buf.split("\n\n")) {
    if (!block.trim() || block.startsWith(":")) continue;
    let event: string | undefined;
    const dataLines: string[] = [];
    for (const line of block.split("\n")) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""));
    }
    if (!dataLines.length) continue;
    try { out.push({ event, data: JSON.parse(dataLines.join("\n")) }); } catch { /* partial frame */ }
  }
  return out;
}

async function seedTicket(title: string) {
  // Pipelines start via admin-gated routes in production; verification markers
  // are only trusted on admin-authored pipeline comments.
  const { actor } = await createActor({ name: uniq("forge-actor"), kind: "human", role: "admin" });
  const project = await createProject({ key: uniq("forge-proj"), name: "Forge" });
  const ticket = await createTicket(actor.id, { projectId: project.id, title });
  return { actorId: actor.id, ticket };
}

let workdir: string;
let sandboxRoot: string;
let counterDir: string;
let counterFile: string;

const realDiskRead = diskSpaceReader.read;

// Every test shares the lane name "fake"; age its failures so they never pause the lane for the next one.
const unpauseFakeLane = () => db.update(forgeRuns).set({ finishedAt: new Date(0) })
  .where(and(eq(forgeRuns.workAgent, "fake"), inArray(forgeRuns.cause, ["planner", "crash", "usage_limit"])));
beforeEach(async () => { await unpauseFakeLane(); });
afterEach(async () => { await unpauseFakeLane(); });

beforeEach(() => {
  workdir = initRepo();
  sandboxRoot = mkdtempSync(join(tmpdir(), "forge-run-sbx-"));
  process.env.VIBEOPS_SANDBOX_ROOT = sandboxRoot;
  counterDir = mkdtempSync(join(tmpdir(), "forge-run-ctr-"));
  counterFile = join(counterDir, "counter.txt");
  diskSpaceReader.read = () => ({ freeBytes: 1e12, totalBytes: 2e12 });
});

afterEach(() => {
  vi.restoreAllMocks(); // a test that ran out of time leaves its spy behind, and every test after it fails
  delete process.env.VIBEOPS_SANDBOX_ROOT;
  delete process.env.FAKE_SCRIPT;
  delete process.env.FAKE_COUNTER_FILE;
  delete process.env.FAKE_WRITE;
  delete process.env.FAKE_WRITE_PATH;
  delete process.env.FAKE_WRITE_ABS;
  delete process.env.FAKE_WRITE_DEPS;
  delete process.env.FAKE_TOKEN_OUT;
  delete process.env.FAKE_REVIEW_LS;
  diskSpaceReader.read = realDiskRead;
  rmSync(workdir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  rmSync(sandboxRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  rmSync(counterDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

function relayConfig(): RelayConfig {
  return {
    workdir,
    agents: {
      fake: {
        cmd: [process.execPath, FAKE_AGENT, "{prompt}", "--model", "{model}"],
        roles: ["plan", "work", "review"],
        models: [{ name: "fast", tier: "free", quality: 2 }, { name: "smart", tier: "expensive", quality: 5 }],
      },
    },
  };
}

function setScript(script: string, write?: boolean): void {
  if (existsSync(counterFile)) rmSync(counterFile);
  process.env.FAKE_SCRIPT = script;
  process.env.FAKE_COUNTER_FILE = counterFile;
  if (write) process.env.FAKE_WRITE = "1";
  else delete process.env.FAKE_WRITE;
}

async function waitForStage(runId: string, stage: string, timeoutMs = 20_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (getRunOutput(runId, 0)?.stage === stage) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`timed out waiting for stage "${stage}"`);
}

// waitForStage flips when the work agent is spawned, which on a loaded runner is
// BEFORE the fixture writes its partial file. Poll the file so a stop can't land
// on a still-clean tree. Bounded; no sleeps.
async function waitForFile(path: string, timeoutMs = 20_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (existsSync(path)) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`timed out waiting for file "${path}"`);
}

// Persistence is fire-and-forget (settle() doesn't await the insert), so the
// row can land a tick or two after awaitRun resolves. Poll instead of racing.
async function waitForPersistedRun(runId: string, timeoutMs = 20_000) {
  const start = Date.now();
  for (;;) {
    const [row] = await db.select().from(forgeRuns).where(eq(forgeRuns.id, runId));
    if (row && row.status !== "running") return row;
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for persisted run ${runId}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe("forge run manager", () => {
  it("a failed query in a run is reported with the database's reason, not the query", async () => {
    const { actorId, ticket } = await seedTicket("Plan insert fails");
    setScript("plan", true);
    const original = commentsSvc.addComment;
    const spy = vi.spyOn(commentsSvc, "addComment").mockImplementation(async (...args) => {
      if (args[3] === "plan") throw new DrizzleQueryError("insert into comments values ($1)", ["private plan"], new Error("disk full"));
      return original(...args);
    });
    try {
      const { runId } = await startPipeline(actorId, relayConfig(), { ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake" });
      expect((await waitForPersistedRun(runId)).causeDetail).toBe("pipeline error: disk full");
      const seen = [getRunOutput(runId, 0)?.chunk, ...(await listComments(ticket.id)).map((c) => c.body)].join("\n");
      expect(seen.match(/pipeline error: .*/g)).toEqual(["pipeline error: disk full", "pipeline error: disk full"]);
      expect(seen).not.toMatch(/private plan|Failed query/);
    } finally {
      spy.mockRestore();
    }
  });

  it("knowledge search is scoped to the ticket's project", async () => {
    const spy = vi.spyOn(knowledgeSvc, "searchKnowledge");
    const { actorId, ticket } = await seedTicket("Scoped knowledge");
    setScript("plan,work,review-pass", true);

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    expect(spy).toHaveBeenCalled();
    for (const call of spy.mock.calls) {
      expect(call[1]).toMatchObject({ projectId: ticket.projectId });
    }
    spy.mockRestore();
  });

  it("empty spec: plan text is written into the ticket body", async () => {
    const { actorId, ticket } = await seedTicket("Spec from plan");
    expect(ticket.body).toBe("");
    setScript("plan,work,review-pass", true);

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const finalTicket = await getTicket(ticket.id);
    const comments = await listComments(ticket.id);
    const planComment = comments.find((c) => c.kind === "plan");
    expect(comments.filter((c) => c.kind === "plan")).toHaveLength(1);
    expect(finalTicket.body.trim().length).toBeGreaterThan(0);
    expect(finalTicket.body).toBe(planComment!.body); // body === plan output (both redacted res.output)

    expect(getRunOutput(runId, 0)?.chunk).toContain("=== FORGE spec populated from plan ===");
  });

  it("non-empty spec: body is left unchanged", async () => {
    const { actorId, ticket } = await seedTicket("Has a spec");
    const withBody = await updateTicket(actorId, ticket.id, ticket.version, { body: "human spec" });
    setScript("plan,work,review-pass", true);

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    expect((await getTicket(ticket.id)).body).toBe("human spec");
    expect(getRunOutput(runId, 0)?.chunk).not.toContain("spec populated from plan");
    void withBody;
  });

  it("spec write failure does not fail the run; work stage still executes", async () => {
    const { actorId, ticket } = await seedTicket("Spec write boom");
    setScript("plan,work,review-pass", true);
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const realUpdate = ticketsSvc.updateTicket;
    const spy = vi.spyOn(ticketsSvc, "updateTicket").mockImplementation(
      async (actor: string, id: string, ver: number, patch: any) => {
        if (patch.body !== undefined) throw new StaleVersionError(ver, ver + 1); // only the spec write
        return realUpdate(actor, id, ver, patch); // status transitions run normally
      },
    );

    try {
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(runId);

      const finalTicket = await getTicket(ticket.id);
      expect(finalTicket.status).toBe("review");       // reached work + review despite spec-write failure
      expect(finalTicket.body).toBe("");               // write was rejected
      const comments = await listComments(ticket.id);
      expect(comments.filter((c) => c.kind === "report")).toHaveLength(1); // work stage executed
    } finally {
      spy.mockRestore();
    }
  });

  it("happy path: PASS leaves ticket in review awaiting promote", async () => {
    const { actorId, ticket } = await seedTicket("Happy path");
    setScript("plan,work,review-pass", true);

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const finalTicket = await getTicket(ticket.id);
    expect(finalTicket.status).toBe("review");

    const comments = await listComments(ticket.id);
    expect(comments.filter((c) => c.kind === "plan")).toHaveLength(1);
    expect(comments.filter((c) => c.kind === "report")).toHaveLength(1);
    const review = comments.filter((c) => c.kind === "review");
    expect(review).toHaveLength(1);
    expect(review[0].body).toContain("VERDICT: PASS");

    expect(sandboxExists(ticket.id)).toBe(true);

    const output = getRunOutput(runId, 0);
    expect(output?.status).toBe("passed");
    expect(output?.chunk).toContain("=== FORGE plan");
    expect(output?.chunk).toContain("=== FORGE work");
    expect(output?.chunk).toContain("=== FORGE review");
    expect(output?.chunk).toContain("=== FORGE checks ===");
    expect(output?.chunk).toContain("ACCEPTANCE-TEST: none (fixture)");

    const persisted = await waitForPersistedRun(runId);
    expect(persisted.status).toBe("passed");
    expect(persisted.finishedAt).toBeTruthy();
  });

  it("stage stdout is written to the run's logPath and mirrored into run output (S2-A2)", async () => {
    const { actorId, ticket } = await seedTicket("Log file streaming");
    setScript("plan,work,review-pass", true);

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const [row] = await db.select().from(forgeRuns).where(eq(forgeRuns.id, runId));
    expect(row.logPath).toBeTruthy();
    expect(existsSync(row.logPath!)).toBe(true);
    const fileContent = readFileSync(row.logPath!, "utf-8");
    // The log file holds agent stdout; FORGE banners are appended to run.output only.
    expect(fileContent).toContain("do the thing");    // plan agent stdout
    expect(fileContent).toContain("VERDICT: PASS");    // review agent stdout

    // Same bytes reached the in-memory offset API via the tail.
    const chunk = getRunOutput(runId, 0)?.chunk ?? "";
    expect(chunk).toContain("do the thing");
    expect(chunk).toContain("VERDICT: PASS");

    rmSync(row.logPath!, { force: true }); // avoid littering a real ~/.vibeops in the postgres lane
  });

  it("SSE stream carries run.stage before run.settled for a real pipeline run", async () => {
    const { actorId, ticket } = await seedTicket("SSE pipeline");
    const { apiKey } = await createActor({ name: uniq("sse-pipe"), kind: "agent" });
    setScript("plan,work,review-pass", true);

    const res = await app.request("/events", { headers: { Authorization: `Bearer ${apiKey}` } });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const dec = new TextDecoder();

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });

    let buf = "";
    const deadline = Date.now() + 25_000;
    const mine = () =>
      parseSseFrames(buf).filter((f) => {
        const d = f.data as { ticketId?: string; id?: string } | undefined;
        return d?.ticketId === ticket.id || d?.id === ticket.id;
      });
    while (Date.now() < deadline) {
      if (mine().some((f) => f.event === "run.settled")) break;
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
    }
    await reader.cancel();
    await awaitRun(runId);

    const frames = mine();
    const stageIdx = frames.findIndex((f) => f.event === "run.stage");
    const settledIdx = frames.findIndex((f) => f.event === "run.settled");
    expect(stageIdx).toBeGreaterThanOrEqual(0);            // at least one run.stage
    expect(settledIdx).toBeGreaterThan(stageIdx);          // settled comes after a stage, in order
    expect((frames[settledIdx].data as { status?: string }).status).toBe("passed");
    // Build item 3: updateTicket emits ticket.changed on the same bus.
    expect(frames.some((f) => f.event === "ticket.changed")).toBe(true);
  });

  it("FAIL verdict settles rejected, bounces to planned, sandbox kept", async () => {
    const { actorId, ticket } = await seedTicket("Fail path");
    setScript("plan,work,review-fail", true);

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    expect(getRunOutput(runId, 0)?.status).toBe("rejected");
    expect((await getTicket(ticket.id)).status).toBe("planned");
    expect(sandboxExists(ticket.id)).toBe(true);

    const persisted = await waitForPersistedRun(runId);
    expect(persisted.status).toBe("rejected");
  });

  it("reviewer transport failure settles failed (not rejected) and records the error", async () => {
    const { actorId, ticket } = await seedTicket("Reviewer unreachable");
    // review stage exits non-zero: the reviewer never returns a verdict. work
    // writes a file (FAKE_WRITE) so a promotable commit exists.
    setScript("plan,work,exit", true);

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    // Could-not-be-reached is infra failure, NOT a rejection.
    expect(getRunOutput(runId, 0)?.status).toBe("failed");
    const persisted = await waitForPersistedRun(runId);
    expect(persisted.status).toBe("failed");

    // No phantom rejection: run settles failed (not rejected),
    // and the committed work is intact.
    expect((await getTicket(ticket.id)).status).toBe("planned");
    expect(await hasCommitsToPromote(workdir, ticket.id)).toBe(true);

    // The reviewer's error text is recorded; no FAIL verdict was invented.
    const report = [...(await listComments(ticket.id))].reverse().find((c) => c.kind === "report");
    expect(report?.body).toContain("reviewer failed");
    expect(report?.body).toContain("boom"); // stderr from the fake-agent "exit" mode
  });

  it("after a reviewer transport failure, recovery offers resume-to-review (not a work re-run)", async () => {
    const { actorId, ticket } = await seedTicket("Reviewer unreachable recovery");
    setScript("plan,work,exit", true);

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);
    await waitForPersistedRun(runId); // listInterruptedRuns reads the DB row

    const items = await listInterruptedRuns(relayConfig());
    const item = items.find((i) => i.ticketId === ticket.id);
    expect(item).toBeDefined();
    expect(item!.resumable).toBe(true);
    expect(item!.hasCommits).toBe(true);
    expect(item!.resumeMode).toBe("review"); // resume to review against the commit, not "work"
  });

  it("failing check forces VERDICT: FAIL even when the reviewer passes", async () => {
    const { actorId, ticket } = await seedTicket("Checks force fail");

    // Extend base repo
    const g = (...a: string[]) => execFileSync("git", a, { cwd: workdir });
    writeFileSync(join(workdir, "package.json"), JSON.stringify({ scripts: { typecheck: "node typecheck.js" } }));
    writeFileSync(join(workdir, "typecheck.js"), `console.log("TS-FAKE-9999 boom"); process.exit(1);`);
    g("add", "-A");
    g("commit", "-m", "add check");

    setScript("plan,work,review-pass", true);

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const output = getRunOutput(runId, 0);
    expect(output?.status).toBe("rejected");
    expect(output?.chunk).toContain("=== FORGE checks ===");
    expect(output?.chunk).toContain("exit 1");

    const comments = await listComments(ticket.id);
    const review = comments.filter((c) => c.kind === "review").pop();
    expect(review?.body).toContain("VERDICT: PASS"); // the model's own verdict, preserved verbatim
    expect(review?.body).toContain("check(s) failed");
    expect(review?.body).toContain("TS-FAKE-9999");
    expect(review?.body).toMatch(/VERDICT:\s*FAIL\s*$/); // forced FAIL wins, at the end

    expect((await getTicket(ticket.id)).status).toBe("planned");

    const row = await waitForPersistedRun(runId);
    expect(row.cause).toBe("checks");
    expect(row.causeDetail).toContain("reviewer passed; forced by checks");
    expect(row.causeDetail).toContain("npm run typecheck");
    const item = (await listRunsWithHistory(ticket.id)).find((r) => r.id === runId);
    expect(item?.rejectionReason).toContain("npm run typecheck");
    expect(item?.rejectionReason).not.toContain("looks good");
  });

  it("checks finish before review starts and the review prompt carries the check tail", async () => {
    const { actorId, ticket } = await seedTicket("Checks before review");
    await withSetting("forge.checks", JSON.stringify([`node "${join(__dirname, "fixtures", "check-slow.mjs")}"`]), async () => {
      setScript("plan,work,echo-prompt", true);
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(runId);

      const t = getRunTimings(runId);
      expect(t?.checksStartedAt).toBeDefined();
      expect(t?.checksEndedAt).toBeDefined();
      expect(t?.reviewStartedAt).toBeDefined();
      expect(t!.checksEndedAt!).toBeLessThanOrEqual(t!.reviewStartedAt!);

      const chunk = getRunOutput(runId, 0)?.chunk ?? "";
      const prompt = chunk.slice(chunk.indexOf("PROMPT:"));
      expect(prompt).toContain("CHECKS (project check commands");
      expect(prompt).toContain("check finished");
      expect(prompt).not.toContain("CHECKS RUNNING NOW");
    });
  });

  it("failing check still runs the reviewer with the FAIL line and settles rejected with the check tail", async () => {
    const { actorId, ticket } = await seedTicket("Failing check reviewed");
    await withSetting("forge.checks", JSON.stringify([`node "${join(__dirname, "fixtures", "check-fail.mjs")}"`]), async () => {
      setScript("plan,work,echo-prompt", true);
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(runId);

      const output = getRunOutput(runId, 0);
      expect(output?.status).toBe("rejected");
      const prompt = (output?.chunk ?? "").slice((output?.chunk ?? "").indexOf("PROMPT:"));
      expect(prompt).toContain("TSCHECK-ERROR");
      expect(prompt).toContain("The verdict is already FAIL because of the check output above.");

      const review = (await listComments(ticket.id)).filter((c) => c.kind === "review").pop();
      expect(review?.body).toContain("check(s) failed");
      expect(review?.body).toContain("TSCHECK-ERROR");
      expect(review?.body).toMatch(/VERDICT:\s*FAIL\s*$/);
      expect((await getTicket(ticket.id)).status).toBe("planned");
    });
  });

  it("stopping mid-review kills both the review agent and a concurrently running check", async () => {
    const { actorId, ticket } = await seedTicket("Stop mid-review");
    await withSetting("forge.checks", JSON.stringify([`node "${join(__dirname, "fixtures", "check-hang.mjs")}"`]), async () => {
      setScript("plan,work,review-hang", true);
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await waitForStage(runId, "review");
      // The check's pid is on disk while it runs, so a boot after a crash can kill it.
      await waitForFile(join(vibeopsHome(), ".vibeops", "runs", `${runId}.log.checks`), 10_000);
      expect(await stopRun(runId)).toBe(true);
      await awaitRun(runId);
      expect(getRunOutput(runId, 0)?.status).toBe("stopped");
      const persisted = await waitForPersistedRun(runId);
      expect(persisted.cause).toBe("stopped");
      expect((await getTicket(ticket.id)).status).toBe("planned");
    });
  });

  it("all checks timed out with reviewer PASS settles failed with cause check_timeout", async () => {
    const spy = vi.spyOn(checksMod, "runChecks").mockImplementation(async (cmds) => cmds.map((command) => ({ command, code: 124, timedOut: true, tail: "[forge: check timed out after 60s]" })));
    const { actorId, ticket } = await seedTicket("All checks timeout");
    await withSetting("forge.checks", JSON.stringify(["chk-a", "chk-b"]), async () => {
      setScript("plan,work,review-pass", true);
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(runId);
      const persisted = await waitForPersistedRun(runId);

      expect(getRunOutput(runId, 0)?.status).toBe("failed");
      expect(persisted.cause).toBe("check_timeout");

      const comments = await listComments(ticket.id);
      const review = comments.filter((c) => c.kind === "review").pop();
      expect(review?.body).toContain("check(s) timed out (infra)");
      expect(review?.body).toMatch(/VERDICT:\s*FAIL\s*$/);

      const report = comments.filter((c) => c.kind === "report").pop();
      expect(report?.body).toContain("checks timed out: chk-a, chk-b");

      expect(await lastVerdict(ticket.id)).toBe("fail");
      expect((await getTicket(ticket.id)).status).toBe("planned");

      const items = await listInterruptedRuns(relayConfig(), ticket.id);
      expect(items[0]?.resumeMode).toBe("review");
    });
    spy.mockRestore();
  });

  it("mixed check result with real failure and timeout settles rejected", async () => {
    const spy = vi.spyOn(checksMod, "runChecks").mockImplementation(async (cmds) => [
      { command: cmds[0], code: 1, timedOut: false, tail: "E1" },
      { command: cmds[1], code: 124, timedOut: true, tail: "t" },
    ]);
    const { actorId, ticket } = await seedTicket("Mixed failure");
    await withSetting("forge.checks", JSON.stringify(["chk-a", "chk-b"]), async () => {
      setScript("plan,work,review-pass", true);
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(runId);

      expect(getRunOutput(runId, 0)?.status).toBe("rejected");
      expect((await getTicket(ticket.id)).status).toBe("planned");
    });
    spy.mockRestore();
  });

  it("second consecutive timeout settles rejected", async () => {
    const spy = vi.spyOn(checksMod, "runChecks").mockImplementation(async (cmds) => cmds.map((command) => ({ command, code: 124, timedOut: true, tail: "[forge: check timed out after 60s]" })));
    const { actorId, ticket } = await seedTicket("Second timeout");
    await withSetting("forge.checks", JSON.stringify(["chk-a"]), async () => {
      setScript("plan,work,review-pass", true);
      const { runId: runId1 } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(runId1);
      await waitForPersistedRun(runId1);

      expect(getRunOutput(runId1, 0)?.status).toBe("failed");

      setScript("review-pass", true);
      const { runId: runId2 } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake", resumeStage: "review",
      });
      await awaitRun(runId2);

      expect(getRunOutput(runId2, 0)?.status).toBe("rejected");
      expect((await getTicket(ticket.id)).status).toBe("planned");
    });
    spy.mockRestore();
  });

  it("check environment failure settles failed with cause environment and bounces without rework", async () => {
    const tail = "'tsc' is not recognized as an internal or external command";
    const spy = vi.spyOn(checksMod, "runChecks").mockImplementation(async (cmds) => cmds.map((command) => ({ command, code: 1, timedOut: false, tail })));
    const { actorId, ticket } = await seedTicket("Env failure");
    await withSetting("forge.checks", JSON.stringify(["npm run typecheck"]), async () => {
      setScript("plan,work,review-pass", true);
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(runId);
      const persisted = await waitForPersistedRun(runId);

      expect(getRunOutput(runId, 0)?.status).toBe("failed");
      expect(persisted.cause).toBe("environment");
      expect((await getTicket(ticket.id)).status).toBe("planned");

      const comments = await listComments(ticket.id);
      const review = comments.filter((c) => c.kind === "review").pop();
      expect(review?.body).toContain("environment failure");
      expect(review?.body).toMatch(/VERDICT:\s*FAIL\s*$/);

      const report = comments.filter((c) => c.kind === "report").pop();
      expect(report?.body).toContain(tail);

      const out = getRunOutput(runId, 0)?.chunk ?? "";
      expect(out.match(/=== FORGE work/g)?.length ?? 0).toBe(1);

      const items = await listInterruptedRuns(relayConfig(), ticket.id);
      expect(items[0]?.reason).toMatch(/^environment failure/);
    });
    spy.mockRestore();
  });

  it("real failing check still settles rejected with cause checks", async () => {
    const { actorId, ticket } = await seedTicket("Real check fail");
    await withSetting("forge.checks", JSON.stringify([`node "${join(__dirname, "fixtures", "check-fail.mjs")}"`]), async () => {
      setScript("plan,work,review-pass", true);
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(runId);
      const persisted = await waitForPersistedRun(runId);

      expect(getRunOutput(runId, 0)?.status).toBe("rejected");
      expect(persisted.cause).toBe("checks");
      expect((await getTicket(ticket.id)).status).toBe("planned");
    });
  });

  it("reviewer ENVIRONMENT marker with failing check settles failed with cause environment", async () => {
    const checkSpy = vi.spyOn(checksMod, "runChecks").mockImplementation(async (cmds) => cmds.map((command) => ({ command, code: 1, timedOut: false, tail: "generic exit 1" })));
    const mergeSpy = vi.spyOn(reviewChunksMod, "mergeReviewVerdicts").mockReturnValue({
      pass: false,
      raw: "ENVIRONMENT: sandbox deps wiped\nVERDICT: FAIL",
    });
    const { actorId, ticket } = await seedTicket("Reviewer env marker");
    await withSetting("forge.checks", JSON.stringify(["chk-a"]), async () => {
      setScript("plan,work,review-pass", true);
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(runId);
      const persisted = await waitForPersistedRun(runId);

      expect(getRunOutput(runId, 0)?.status).toBe("failed");
      expect(persisted.cause).toBe("environment");
      expect((await getTicket(ticket.id)).status).toBe("planned");
    });
    mergeSpy.mockRestore();
    checkSpy.mockRestore();
  });

  it("preflight missing requiredTools settles failed with cause environment before work", async () => {
    const { actorId, ticket } = await seedTicket("Preflight missing tool");
    await withSetting("forge.requiredTools", JSON.stringify(["node_modules/__missing__/bin/x"]), async () => {
      setScript("plan,work,review-pass", true);
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(runId);
      const persisted = await waitForPersistedRun(runId);

      expect(getRunOutput(runId, 0)?.status).toBe("failed");
      expect(persisted.cause).toBe("environment");
      const out = getRunOutput(runId, 0)?.chunk ?? "";
      expect(out).not.toContain("FORGE work step");
      const workIdx = out.indexOf("=== FORGE work");
      expect(workIdx).toBeGreaterThan(-1);
      expect(out.slice(workIdx)).not.toContain("PROMPT:");
    });
  });

  it("pre-review check environment failure skips worker retry", async () => {
    const spy = vi.spyOn(checksMod, "runChecks").mockImplementation(async (cmds) => cmds.map((command) => ({ command, code: 1, timedOut: false, tail: "'tsc' is not recognized as an internal or external command" })));
    const { actorId, ticket } = await seedTicket("Pre-review env fail");
    await withSettings({ "forge.preReviewCheck": "true", "forge.checks": JSON.stringify(["npm run typecheck"]) }, async () => {
      setScript("plan,work,review-pass", true);
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(runId);
      const persisted = await waitForPersistedRun(runId);

      expect(getRunOutput(runId, 0)?.status).toBe("failed");
      expect(persisted.cause).toBe("environment");
      const out = getRunOutput(runId, 0)?.chunk ?? "";
      expect(out).toContain("skipping worker retry");
      expect(out).not.toContain("(pre-review fix)");
    });
    spy.mockRestore();
  });

  it("a pre-review check that times out starts no repair round", async () => {
    const spy = vi.spyOn(checksMod, "runChecks").mockImplementation(async (cmds) => cmds.map((command) => ({ command, code: 124, timedOut: true, tail: "[forge: check timed out after 300s]" })));
    const { actorId, ticket } = await seedTicket("Pre-review timeout");
    await withSettings({ "forge.preReviewCheck": "true", "forge.checks": JSON.stringify(["chk-a"]) }, async () => {
      setScript("plan,work,review-pass", true);
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(runId);
      await waitForPersistedRun(runId);

      const out = getRunOutput(runId, 0)?.chunk ?? "";
      expect(out).toContain("timed out after 300s");
      expect(out).toContain("chk-a");
      expect(out).toContain("skipping worker retry");
      expect(out).not.toContain("(pre-review fix)");
    });
    spy.mockRestore();
  });

  it("the pre-review check uses the project's time limit", async () => {
    const spy = vi.spyOn(checksMod, "runChecks").mockImplementation(async (cmds) => cmds.map((command) => ({ command, code: 0, timedOut: false, tail: "" })));
    const { actorId, ticket } = await seedTicket("Pre-review time limit");
    await withSettings({ "forge.preReviewCheck": "true", "forge.checks": JSON.stringify(["chk-a"]), [`forge.checkTimeoutMs.${ticket.projectId}`]: "120000" }, async () => {
      setScript("plan,work,review-pass", true);
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(runId);
      await waitForPersistedRun(runId);

      expect(spy.mock.calls[0][2]).toBe(120000);
    });
    spy.mockRestore();
  });

  it("a pre-review check that fails still starts a repair round", async () => {
    const spy = vi.spyOn(checksMod, "runChecks").mockImplementation(async (cmds) => cmds.map((command) => ({ command, code: 1, timedOut: false, tail: "generic exit 1" })));
    const { actorId, ticket } = await seedTicket("Pre-review real failure");
    await withSettings({ "forge.preReviewCheck": "true", "forge.checks": JSON.stringify(["chk-a"]) }, async () => {
      setScript("plan,work,review-pass", true);
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(runId);
      await waitForPersistedRun(runId);

      const out = getRunOutput(runId, 0)?.chunk ?? "";
      expect(out).toContain("running local rework retry before review");
      expect(out).not.toContain("skipping worker retry");
    });
    spy.mockRestore();
  });

  it("stopping during the pre-review check ends the check and starts no repair round", async () => {
    const state: { child?: ChildProcess } = {};
    const spy = vi.spyOn(checksMod, "runChecks").mockImplementation(async (cmds, _cwd, _t, onSpawn) => {
      const c = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"]);
      state.child = c;
      onSpawn?.(c, cmds[0]);
      await new Promise((r) => c.once("exit", r));
      return cmds.map((command) => ({ command, code: 1, timedOut: false, tail: "killed" }));
    });
    const { actorId, ticket } = await seedTicket("Pre-review stop");
    try {
      await withSettings({ "forge.preReviewCheck": "true", "forge.checks": JSON.stringify(["chk-a"]) }, async () => {
        setScript("plan,work,review-pass", true);
        const { runId } = await startPipeline(actorId, relayConfig(), {
          ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
        });
        while (!state.child) await new Promise((r) => setTimeout(r, 20));
        expect(await stopRun(runId)).toBe(true);
        await awaitRun(runId);

        const child = state.child as ChildProcess;
        expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
        const out = getRunOutput(runId, 0)?.chunk ?? "";
        expect(out).not.toContain("(pre-review fix)");
        expect(getRunOutput(runId, 0)?.status).toBe("stopped");
      });
    } finally {
      state.child?.kill();
      spy.mockRestore();
    }
  });

  it("check timeout setting resolution", async () => {
    const spy = vi.spyOn(checksMod, "runChecks");
    const { actorId, ticket } = await seedTicket("Timeout setting");

    await withSettings({ "forge.checkTimeoutMs": "abc", "forge.checks": JSON.stringify(["chk-a"]) }, async () => {
      setScript("plan,work,review-pass", true);
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(runId);
      expect(spy.mock.calls[0][2]).toBe(300_000);
    });

    spy.mockClear();
    const { actorId: actorId2, ticket: ticket2 } = await seedTicket("Timeout clamped low");
    await withSettings({ "forge.checkTimeoutMs": "10", "forge.checks": JSON.stringify(["chk-a"]) }, async () => {
      setScript("plan,work,review-pass", true);
      const { runId } = await startPipeline(actorId2, relayConfig(), {
        ticketId: ticket2.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(runId);
      expect(spy.mock.calls[0][2]).toBe(60_000);
    });

    spy.mockClear();
    const { actorId: actorId3, ticket: ticket3 } = await seedTicket("Timeout clamped high");
    const perProjectKey = `forge.checkTimeoutMs.${ticket3.projectId}`;
    await withSettings({ [perProjectKey]: "99999999", "forge.checkTimeoutMs": "120000", "forge.checks": JSON.stringify(["chk-a"]) }, async () => {
      setScript("plan,work,review-pass", true);
      const { runId } = await startPipeline(actorId3, relayConfig(), {
        ticketId: ticket3.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(runId);
      expect(spy.mock.calls[0][2]).toBe(3_600_000);
    });

    spy.mockRestore();
  }, 90_000);

  it("worker process failure bounces to planned", async () => {
    const { actorId, ticket } = await seedTicket("Exit path");
    setScript("plan,exit");

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    expect(getRunOutput(runId, 0)?.status).toBe("failed");
    expect((await getTicket(ticket.id)).status).toBe("planned");
    const report = [...(await listComments(ticket.id))].reverse().find((c) => c.kind === "report");
    expect(report?.body).toContain("worker failed");

    const persisted = await waitForPersistedRun(runId);
    expect(persisted.status).toBe("failed");
    expect(persisted.finishedAt).toBeTruthy();
    expect(persisted.cause).toBe("crash");
    expect(persisted.causeDetail).toBe("worker failed: boom");
    const item = (await listRunsWithHistory(ticket.id)).find((r) => r.id === runId);
    expect(item?.failureReason).toBe("worker failed: boom");
  });

  it("a crashed worker stores the error line as the cause detail", async () => {
    const { actorId, ticket } = await seedTicket("Crash detail");
    setScript("plan,exit");

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const persisted = await waitForPersistedRun(runId);
    expect(persisted.cause).toBe("crash");
    expect(persisted.causeDetail).toBe("worker failed: boom");
  });

  it("worker failure with uncommitted work: saves as WIP commit, note in report", async () => {
    const { actorId, ticket } = await seedTicket("Save WIP path");
    setScript("plan,write-then-exit");

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    // Run failed, ticket bounced to planned (unchanged invariant)
    expect(getRunOutput(runId, 0)?.status).toBe("failed");
    expect((await getTicket(ticket.id)).status).toBe("planned");

    // WIP commit was created — hasCommitsToPromote returns true
    expect(await hasCommitsToPromote(workdir, ticket.id)).toBe(true);

    // Report comment contains both "worker failed" and the saved-work note
    const report = [...(await listComments(ticket.id))].reverse().find((c) => c.kind === "report");
    expect(report?.body).toContain("worker failed");
    expect(report?.body).toContain("uncommitted work was saved to the sandbox branch as a WIP commit");
  });

  it("worker failure with NO work written: no WIP commit, no note", async () => {
    const { actorId, ticket } = await seedTicket("No WIP path");
    setScript("plan,exit"); // exits without writing anything

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    expect(getRunOutput(runId, 0)?.status).toBe("failed");
    expect((await getTicket(ticket.id)).status).toBe("planned");

    // No WIP commit — forgeCommit returned false (clean tree)
    expect(await hasCommitsToPromote(workdir, ticket.id)).toBe(false);

    // Report has "worker failed" but NOT the saved-work note
    const report = [...(await listComments(ticket.id))].reverse().find((c) => c.kind === "report");
    expect(report?.body).toContain("worker failed");
    expect(report?.body).not.toContain("uncommitted work was saved");
  });

  it("second pipeline on the same ticket rejects with ConflictError", async () => {
    const { actorId, ticket } = await seedTicket("Race path");
    setScript("slow");

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await expect(startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    })).rejects.toThrow(ConflictError);

    await awaitRun(runId);
  });

  it("planned ticket skips the plan stage", async () => {
    const { actorId, ticket } = await seedTicket("Skip plan path");
    await addComment(actorId, ticket.id, "seeded plan", "plan");
    await updateTicket(actorId, ticket.id, ticket.version, { status: "planned" });
    setScript("work,review-pass", true);

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const output = getRunOutput(runId, 0);
    expect(output?.chunk).not.toContain("=== FORGE plan");
    const comments = await listComments(ticket.id);
    expect(comments.filter((c) => c.kind === "plan")).toHaveLength(1);
  });

  it("FAST-PATH skips the plan stage and records fastPath: true", async () => {
    const { actorId, ticket } = await seedTicket("Fast path pass");
    await updateTicket(actorId, ticket.id, ticket.version, { body: "do x\nFAST-PATH\nALLOW-FILES: forge-made.txt" });
    setScript("work,review-pass", true);

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const output = getRunOutput(runId, 0);
    expect(output?.chunk).not.toContain("=== FORGE plan");
    expect(output?.chunk).toContain("=== FORGE fast path: plan stage skipped, ticket body is the plan ===");
    expect(output?.chunk).toContain("forge: acceptance test not run: plan has no ACCEPTANCE-TEST line");
    const comments = await listComments(ticket.id);
    expect(comments.filter((c) => c.kind === "plan")).toHaveLength(0);
    expect(readFileSync(process.env.FAKE_COUNTER_FILE!, "utf8").trim()).toBe("2");
    const rows = await listRunsWithHistory(ticket.id);
    expect(rows[0]?.status).toBe("passed");
    expect(rows[0]?.fastPath).toBe(true);
  });

  it("FAST-PATH settles rejected after one review round with no auto rework", async () => {
    const { actorId, ticket } = await seedTicket("Fast path fail");
    await updateTicket(actorId, ticket.id, ticket.version, { body: "do x\nFAST-PATH\nALLOW-FILES: forge-made.txt" });
    setScript("work,review-fail", true);

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    expect(readFileSync(process.env.FAKE_COUNTER_FILE!, "utf8").trim()).toBe("2");
    const fresh = await getTicket(ticket.id);
    expect(fresh.status).toBe("planned");
    const rows = await listRunsWithHistory(ticket.id);
    expect(rows[0]?.status).toBe("rejected");
    expect(rows[0]?.fastPath).toBe(true);
  });

  it("FAST-PATH without ALLOW-FILES is refused at startPipeline", async () => {
    const { actorId, ticket } = await seedTicket("Fast path no allow-files");
    await updateTicket(actorId, ticket.id, ticket.version, { body: "do x\nFAST-PATH" });

    await expect(startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    })).rejects.toThrow(/ALLOW-FILES/);

    expect(existsSync(process.env.FAKE_COUNTER_FILE!)).toBe(false);
    expect(await listRunsWithHistory(ticket.id)).toHaveLength(0);
    const fresh = await getTicket(ticket.id);
    expect(fresh.status).toBe("open");
  });

  it("FAST-PATH: a test file alone is run as the proof, an unreadable line refuses the start", async () => {
    const start = (ticketId: string, actorId: string) => startPipeline(actorId, relayConfig(), { ticketId, planAgent: "fake", workAgent: "fake", reviewAgent: "fake" });
    const { actorId, ticket } = await seedTicket("Fast path file as proof");
    const bad = await updateTicket(actorId, ticket.id, ticket.version, { body: "do x\nFAST-PATH\nALLOW-FILES: forge-made.txt\nACCEPTANCE-TEST: all tests" });
    await expect(start(ticket.id, actorId)).rejects.toThrow(/ACCEPTANCE-TEST line of the ticket cannot be read/);
    expect(await listRunsWithHistory(ticket.id)).toHaveLength(0);

    const run = vi.spyOn(acceptanceMod, "runAcceptanceTest").mockImplementation(async (_cwd, spec) => ({ command: spec.path, code: spec.name === "" ? 0 : 1, tail: "", timedOut: false }));
    await updateTicket(actorId, ticket.id, bad.version, { body: "do x\nFAST-PATH\nALLOW-FILES: forge-made.txt\nACCEPTANCE-TEST: tests/x.test.ts" });
    setScript("work,work,review-pass", true);
    const { runId } = await start(ticket.id, actorId);
    await awaitRun(runId);
    const out = getRunOutput(runId, 0)?.chunk ?? "";
    expect(out).toContain("=== FORGE acceptance test ===");
    expect(out).toContain("ACCEPTANCE-TEST: tests/x.test.ts\n");
    // Green on the old code as well: no proof, so the run may not pass as it is.
    expect(out).toContain("acceptance test passes on the base commit");
    expect(run).toHaveBeenCalled();
  });

  it("FAST-PATH file-set gate uses ALLOW-FILES only, ignoring prose paths", async () => {
    const { actorId, ticket } = await seedTicket("Fast path file-set");
    await updateTicket(actorId, ticket.id, ticket.version, {
      body: "do not touch src/other.ts\nFAST-PATH\nALLOW-FILES: forge-made.txt",
    });
    setScript("work,review-pass", true);
    process.env.FAKE_WRITE = "1";
    process.env.FAKE_WRITE_PATH = "src/other.ts";
    try {
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(runId);

      const output = getRunOutput(runId, 0);
      expect(output?.chunk).toContain("File(s) outside the plan-declared set: src/other.ts");
      const rows = await listRunsWithHistory(ticket.id);
      expect(rows[0]?.status).toBe("rejected");
      expect(rows[0]?.cause).toBe("gate");
    } finally {
      delete process.env.FAKE_WRITE;
      delete process.env.FAKE_WRITE_PATH;
    }
  });

  it("planned ticket whose body changed after its plan re-plans", async () => {
    const { actorId, ticket } = await seedTicket("Body edit re-plans");
    await addComment(actorId, ticket.id, "seeded plan", "plan");
    const fresh = await updateTicket(actorId, ticket.id, ticket.version, { body: "Owner decision: new requirement" });
    await updateTicket(actorId, ticket.id, fresh.version, { status: "planned" });
    setScript("plan,work,review-pass", true);

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const output = getRunOutput(runId, 0);
    expect(output?.chunk).toContain("=== FORGE plan");
    expect(output?.chunk).toContain("=== FORGE ticket title/body changed since the last plan: re-planning ===");
    const comments = await listComments(ticket.id);
    expect(comments.filter((c) => c.kind === "plan")).toHaveLength(2);
  });

  it("planned ticket whose title changed after its plan re-plans", async () => {
    const { actorId, ticket } = await seedTicket("Title edit re-plans");
    await addComment(actorId, ticket.id, "seeded plan", "plan");
    const fresh = await updateTicket(actorId, ticket.id, ticket.version, { title: "Renamed after plan" });
    await updateTicket(actorId, ticket.id, fresh.version, { status: "planned" });
    setScript("plan,work,review-pass", true);

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const output = getRunOutput(runId, 0);
    expect(output?.chunk).toContain("=== FORGE plan");
    expect(output?.chunk).toContain("=== FORGE ticket title/body changed since the last plan: re-planning ===");
    const comments = await listComments(ticket.id);
    expect(comments.filter((c) => c.kind === "plan")).toHaveLength(2);
  });

  it("gate override after a plan does not re-plan", async () => {
    const { actorId, ticket } = await seedTicket("Override no re-plan");
    const { apiKey } = await createActor({ name: uniq("forge-admin"), kind: "human", role: "admin" });
    const fresh = await updateTicket(actorId, ticket.id, ticket.version, { body: "spec before plan" });
    await addComment(actorId, ticket.id, "seeded plan", "plan");
    const fresh2 = await updateTicket(actorId, ticket.id, fresh.version, { status: "planned" });
    // App header: override-gate refuses script calls.
    const res = await app.request(`/forge/tickets/${ticket.id}/override-gate`, { method: "POST", headers: { Authorization: `Bearer ${apiKey}`, "X-VibeOps-Client": "app" } });
    expect(res.status).toBe(200);
    expect((await getTicket(ticket.id)).body).toContain("GATE-OVERRIDE: all");
    setScript("work,review-pass", true);

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const output = getRunOutput(runId, 0);
    expect(output?.chunk).not.toContain("re-planning");
    expect(output?.chunk).not.toContain("=== FORGE plan");
    const comments = await listComments(ticket.id);
    expect(comments.filter((c) => c.kind === "plan")).toHaveLength(1);
  });

  it("appending an ALLOW-FILES line does not re-plan", async () => {
    const { actorId, ticket } = await seedTicket("ALLOW-FILES no re-plan");
    const fresh = await updateTicket(actorId, ticket.id, ticket.version, { body: "spec before plan" });
    await addComment(actorId, ticket.id, "seeded plan", "plan");
    const fresh2 = await updateTicket(actorId, ticket.id, fresh.version, { body: "spec before plan\n\nALLOW-FILES: x" });
    await updateTicket(actorId, ticket.id, fresh2.version, { status: "planned" });
    setScript("work,review-pass", true);

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const output = getRunOutput(runId, 0);
    expect(output?.chunk).not.toContain("re-planning");
    expect(output?.chunk).not.toContain("=== FORGE plan");
    const comments = await listComments(ticket.id);
    expect(comments.filter((c) => c.kind === "plan")).toHaveLength(1);
  });

  it("a null body gaining a directive does not throw or re-plan", async () => {
    const { actorId, ticket } = await seedTicket("Null body directive");
    await addComment(actorId, ticket.id, "seeded plan", "plan");
    const fresh = await updateTicket(actorId, ticket.id, ticket.version, { body: "GATE-OVERRIDE: all" });
    await updateTicket(actorId, ticket.id, fresh.version, { status: "planned" });
    setScript("work,review-pass", true);

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const output = getRunOutput(runId, 0);
    expect(output?.status).toBe("passed");
    expect(output?.chunk).not.toContain("re-planning");
    const comments = await listComments(ticket.id);
    expect(comments.filter((c) => c.kind === "plan")).toHaveLength(1);
  });

  it("adding an EVIDENCE line re-plans", async () => {
    const { actorId, ticket } = await seedTicket("EVIDENCE re-plans");
    const fresh = await updateTicket(actorId, ticket.id, ticket.version, { body: "spec before plan" });
    await addComment(actorId, ticket.id, "seeded plan", "plan");
    const fresh2 = await updateTicket(actorId, ticket.id, fresh.version, { body: "spec before plan\nEVIDENCE: qa.png" });
    await updateTicket(actorId, ticket.id, fresh2.version, { status: "planned" });
    setScript("plan,work,review-pass", true);

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const output = getRunOutput(runId, 0);
    expect(output?.chunk).toContain("=== FORGE ticket title/body changed since the last plan: re-planning ===");
    const comments = await listComments(ticket.id);
    expect(comments.filter((c) => c.kind === "plan")).toHaveLength(2);
  });

  it("real text changed together with a directive re-plans", async () => {
    const { actorId, ticket } = await seedTicket("Text+directive re-plans");
    const fresh = await updateTicket(actorId, ticket.id, ticket.version, { body: "spec before plan" });
    await addComment(actorId, ticket.id, "seeded plan", "plan");
    const fresh2 = await updateTicket(actorId, ticket.id, fresh.version, { body: "new requirement\nALLOW-FILES: x" });
    await updateTicket(actorId, ticket.id, fresh2.version, { status: "planned" });
    setScript("plan,work,review-pass", true);

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const output = getRunOutput(runId, 0);
    expect(output?.chunk).toContain("=== FORGE ticket title/body changed since the last plan: re-planning ===");
    const comments = await listComments(ticket.id);
    expect(comments.filter((c) => c.kind === "plan")).toHaveLength(2);
  });

  it("planned ticket with no edit since its plan reuses it", async () => {
    const { actorId, ticket } = await seedTicket("No edit reuse");
    const fresh1 = await updateTicket(actorId, ticket.id, ticket.version, { body: "spec written before planning" });
    await addComment(actorId, ticket.id, "seeded plan", "plan");
    await updateTicket(actorId, ticket.id, fresh1.version, { status: "planned" });
    setScript("work,review-pass", true);

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const output = getRunOutput(runId, 0);
    expect(output?.chunk).not.toContain("=== FORGE plan");
    const comments = await listComments(ticket.id);
    expect(comments.filter((c) => c.kind === "plan")).toHaveLength(1);
  });

  it("the plan stage's own spec seed does not force a re-plan", async () => {
    const { actorId, ticket } = await seedTicket("Spec seed no re-plan");
    setScript("plan,work,review-fail", true);

    const { runId: run1 } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(run1);

    const after1 = await getTicket(ticket.id);
    expect(after1.status).toBe("planned");
    expect(after1.body).toBeTruthy();

    setScript("work,review-pass", true);
    const { runId: run2 } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(run2);

    const output2 = getRunOutput(run2, 0);
    expect(output2?.chunk).not.toContain("=== FORGE plan");
    const comments = await listComments(ticket.id);
    expect(comments.filter((c) => c.kind === "plan")).toHaveLength(1);
  });

  it("output polling with offset", async () => {
    const { actorId, ticket } = await seedTicket("Polling path");
    setScript("plan,work,review-pass", true);

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const full = getRunOutput(runId, 0);
    expect(full?.chunk.length).toBeGreaterThan(0);
    expect(full?.next).toBe(full?.chunk.length);

    const empty = getRunOutput(runId, full!.next);
    expect(empty?.chunk).toBe("");
    expect(empty?.next).toBe(full!.next);
  });

  it("redaction applied to streamed output", async () => {
    const { actorId, ticket } = await seedTicket("Leaky path");
    setScript("leaky");

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const output = getRunOutput(runId, 0);
    expect(output?.chunk).toContain("[redacted]");
    expect(output?.chunk).not.toContain("sk-abcdefghij0123456789");

    // Comments are the durable record: they must be redacted too.
    const comments = await listComments(ticket.id);
    const bodies = comments.map((c) => c.body).join("\n");
    expect(bodies).not.toContain("sk-abcdefghij0123456789");
  });

  it("agent env password is redacted from run output, log file and comments", async () => {
    const { actorId, ticket } = await seedTicket("Env secret leak");
    const config = relayConfig();
    config.agents.fake.env = { DEMO_PASSWORD: "demo-pw-7f3a9c" };
    setScript("env-leak");

    const { runId } = await startPipeline(actorId, config, {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const out = getRunOutput(runId, 0);
    expect(out?.chunk).toContain("[redacted]");
    expect(out?.chunk).not.toContain("demo-pw-7f3a9c");

    const comments = await listComments(ticket.id);
    const bodies = comments.map((c) => c.body).join("\n");
    expect(bodies).not.toContain("demo-pw-7f3a9c");
    expect(bodies).toContain("password=[redacted]");

    const row = await waitForPersistedRun(runId);
    expect(row.logPath).toBeDefined();
    const logContent = readFileSync(row.logPath!, "utf-8");
    expect(logContent).not.toContain("demo-pw-7f3a9c");
    rmSync(row.logPath!, { force: true });
  });

  it("stop kills the in-flight work agent instead of waiting for its timeout", async () => {
    const { actorId, ticket } = await seedTicket("Stop path");
    setScript("plan,slow");

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });

    await waitForStage(runId, "work");
    expect(await stopRun(runId)).toBe(true);
    await awaitRun(runId);
    expect(getRunOutput(runId, 0)?.status).toBe("stopped");
    expect((await getTicket(ticket.id)).status).toBe("planned");
    const summary = listRuns().find((r) => r.id === runId);
    expect(summary?.finishedAt).toBeTruthy();
  });

  it("stop preserves uncommitted work as a WIP commit, note in report", async () => {
    const { actorId, ticket } = await seedTicket("Stop saves WIP path");
    setScript("plan,work-hang"); // work stage writes partial.txt then hangs until killed

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });

    await waitForStage(runId, "work");
    await waitForFile(join(sandboxRoot, ticket.id, "partial.txt"));
    expect(await stopRun(runId)).toBe(true);
    await awaitRun(runId);

    expect(getRunOutput(runId, 0)?.status).toBe("stopped");
    expect((await getTicket(ticket.id)).status).toBe("planned");

    // The WIP commit exists — uncommitted work survived the stop.
    expect(await hasCommitsToPromote(workdir, ticket.id)).toBe(true);

    const report = [...(await listComments(ticket.id))].reverse().find((c) => c.kind === "report");
    expect(report?.body).toContain("uncommitted work was saved to the sandbox branch as a WIP commit");
  });

  it("work stage editing a protected path records a durable violation without forcing the verdict", async () => {
    const { actorId, ticket } = await seedTicket("Protected path violation");
    process.env.FAKE_WRITE_PATH = "vitest.config.ts";
    setScript("plan,work,review-pass", true);

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);
    // settle() persists the run asynchronously (fire-and-forget); wait for the
    // row to land before querying protected-violations.
    await waitForPersistedRun(runId);

    const output = getRunOutput(runId, 0);
    expect(output?.chunk).toContain("=== FORGE protected-paths ===");
    expect(output?.chunk).toContain("vitest.config.ts");

    // The durable run-row gate — not the review verdict — blocks promote now.
    const policy = await latestRunPolicy(ticket.id);
    expect(policy?.paths).toEqual(["vitest.config.ts"]);
    expect(policy?.waived).toBe(false);
    expect((await getTicket(ticket.id)).status).toBe("review");
  });

  it("ALLOW-PROTECTED in the ticket body lets a protected edit pass, allowance echoed", async () => {
    const { actorId, ticket } = await seedTicket("Protected path allowed");
    await updateTicket(actorId, ticket.id, ticket.version,
      { body: "Fix the test runner.\nALLOW-PROTECTED: vitest.config.ts" });
    process.env.FAKE_WRITE_PATH = "vitest.config.ts";
    setScript("plan,work,review-pass", true);

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const output = getRunOutput(runId, 0);
    expect(output?.chunk).toContain("ALLOW-PROTECTED honoured: vitest.config.ts");
    const review = (await listComments(ticket.id)).filter((c) => c.kind === "review").pop();
    expect(review?.body).toContain("VERDICT: PASS");
    expect(review?.body).not.toContain("PROTECTED-PATH VIOLATION");
    expect((await getTicket(ticket.id)).status).toBe("review"); // awaiting promote
  });

  it("a run touching only src/ is unaffected by the protected-path gate", async () => {
    const { actorId, ticket } = await seedTicket("Ordinary src path");
    process.env.FAKE_WRITE_PATH = "src/feature.ts";
    setScript("plan,work,review-pass", true);

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const output = getRunOutput(runId, 0);
    expect(output?.chunk).not.toContain("=== FORGE protected-paths ===");
    const review = (await listComments(ticket.id)).filter((c) => c.kind === "review").pop();
    expect(review?.body).toContain("VERDICT: PASS");
    expect(review?.body).not.toContain("PROTECTED-PATH VIOLATION");
    expect((await getTicket(ticket.id)).status).toBe("review");
  });

  it("stopRun returns false for an unknown or already-settled run", async () => {
    expect(await stopRun("no-such-run")).toBe(false);

    const { actorId, ticket } = await seedTicket("Already settled path");
    setScript("plan,exit");
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    expect(await stopRun(runId)).toBe(false);
  });

  it("explicit workModel is recorded as an agent:model composite", async () => {
    const { actorId, ticket } = await seedTicket("Model select path");
    setScript("plan,work,review-pass", true);

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake", workModel: "fast",
    });
    await awaitRun(runId);

    expect(getRunOutput(runId, 0)?.status).toBe("passed");
    expect(listRuns().find((r) => r.id === runId)?.agents.work).toBe("fake:fast");
  });

  it("auto agent picks resolve via the configured routing strategy", async () => {
    const { actorId, ticket } = await seedTicket("Auto cheapest path");
    setScript("plan,work,review-pass", true);
    await withSettings({
      "ai.routing_strategy": "cheapest-first",
      "forge.defaultModel.plan": "",
      "forge.defaultModel.work": "",
      "forge.defaultModel.review": "",
    }, async () => {
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "auto", workAgent: "auto", reviewAgent: "auto",
      });
      await awaitRun(runId);

      expect(getRunOutput(runId, 0)?.status).toBe("passed");
      const summary = listRuns().find((r) => r.id === runId);
      // cheapest-first: lowest tier wins for every role -> the free "fast" model.
      expect(summary?.agents).toEqual({ plan: "fake:fast", work: "fake:fast", review: "fake:fast" });
    });
  });

  it("effort=quick resolves free-tier model for all auto roles regardless of global strategy", async () => {
    const { actorId, ticket } = await seedTicket("Effort quick path");
    setScript("plan,work,review-pass", true);
    await withSetting("ai.routing_strategy", "quality-first", async () => {
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "auto", workAgent: "auto", reviewAgent: "auto", effort: "quick",
      });
      await awaitRun(runId);
      const summary = listRuns().find((r) => r.id === runId);
      expect(summary?.agents).toEqual({ plan: "fake:fast", work: "fake:fast", review: "fake:fast" });
      expect(summary?.effort).toBe("quick");
    });
  });

  it("effort=quick falls back to cheapest when no free-tier model exists", async () => {
    const { actorId, ticket } = await seedTicket("Effort quick fallback");
    setScript("plan,work,review-pass", true);
    const config = relayConfig();
    config.agents.fake.models = [
      { name: "mid", tier: "cheap", quality: 3 },
      { name: "smart", tier: "expensive", quality: 5 },
    ];
    const { runId } = await startPipeline(actorId, config, {
      ticketId: ticket.id, planAgent: "auto", workAgent: "auto", reviewAgent: "auto", effort: "quick",
    });
    await awaitRun(runId);
    expect(listRuns().find((r) => r.id === runId)?.agents)
      .toEqual({ plan: "fake:mid", work: "fake:mid", review: "fake:mid" });
  });

  it("effort=max resolves quality-first for all auto roles", async () => {
    const { actorId, ticket } = await seedTicket("Effort max path");
    setScript("plan,work,review-pass", true);
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "auto", workAgent: "auto", reviewAgent: "auto", effort: "max",
    });
    await awaitRun(runId);
    const summary = listRuns().find((r) => r.id === runId);
    expect(summary?.agents).toEqual({ plan: "fake:smart", work: "fake:smart", review: "fake:smart" });
    expect(summary?.effort).toBe("max");
  });

  it("explicit workModel override beats effort", async () => {
    const { actorId, ticket } = await seedTicket("Effort vs explicit");
    setScript("plan,work,review-pass", true);
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "auto", workAgent: "fake", reviewAgent: "auto",
      workModel: "smart", effort: "quick",
    });
    await awaitRun(runId);
    const summary = listRuns().find((r) => r.id === runId);
    expect(summary?.agents.work).toBe("fake:smart");
    expect(summary?.agents.plan).toBe("fake:fast");
  });

  it("effort persists to forge_runs and listRunsWithHistory exposes it", async () => {
    const { actorId, ticket } = await seedTicket("Effort persistence");
    setScript("plan,work,review-pass", true);
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake", effort: "max",
    });
    await awaitRun(runId);
    const list = await listRunsWithHistory();
    expect(list.find((r) => r.id === runId)?.effort).toBe("max");
  });

  it("forge.defaultModel.<role> resolves an auto role, overriding routing strategy", async () => {
    const { actorId, ticket } = await seedTicket("Default model path");
    setScript("plan,work,review-pass", true);
    await withSettings({
      "ai.routing_strategy": "cheapest-first",
      "forge.defaultModel.plan": "fake:smart",
    }, async () => {
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "auto", workAgent: "auto", reviewAgent: "auto",
      });
      await awaitRun(runId);
      const summary = listRuns().find((r) => r.id === runId);
      // plan follows the saved default; work/review still resolve cheapest-first.
      expect(summary?.agents).toEqual({ plan: "fake:smart", work: "fake:fast", review: "fake:fast" });
    });
  });

  it("explicit planModel in the request beats the saved default", async () => {
    const { actorId, ticket } = await seedTicket("Default vs explicit");
    setScript("plan,work,review-pass", true);
    await withSetting("forge.defaultModel.plan", "fake:smart", async () => {
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", planModel: "fast", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(runId);
      expect(listRuns().find((r) => r.id === runId)?.agents.plan).toBe("fake:fast");
    });
  });

  it("effort=max beats the saved default", async () => {
    const { actorId, ticket } = await seedTicket("Default vs effort");
    setScript("plan,work,review-pass", true);
    await withSetting("forge.defaultModel.plan", "fake:fast", async () => {
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "auto", workAgent: "auto", reviewAgent: "auto", effort: "max",
      });
      await awaitRun(runId);
      // max => quality-first everywhere; the fast default is ignored.
      expect(listRuns().find((r) => r.id === runId)?.agents.plan).toBe("fake:smart");
    });
  });

  it("commProfile setting does not break the pipeline", async () => {
    const { actorId, ticket } = await seedTicket("Comm profile path");
    setScript("plan,work,review-pass", true);
    await withSetting("agents.commProfile", "caveman", async () => {
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(runId);
      expect(getRunOutput(runId, 0)?.status).toBe("passed");
    });
  });

  it("pipeline sandboxes the ticket's OWN project repo, not config.workdir, and promote merges into it", async () => {
    const projectRepo = initRepo();
    // Pipelines start via admin-gated routes in production; verification markers
  // are only trusted on admin-authored pipeline comments.
  const { actor } = await createActor({ name: uniq("forge-actor"), kind: "human", role: "admin" });
    const project = await createProject({ key: uniq("forge-proj"), name: "Forge" });
    await updateProjectRepo(project.id, projectRepo);
    const ticket = await createTicket(actor.id, { projectId: project.id, title: "Own repo path" });
    setScript("plan,work,review-pass", true);

    const { runId } = await startPipeline(actor.id, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);
    expect(getRunOutput(runId, 0)?.status).toBe("passed");

    const branch = branchName(ticket.id);
    const ownBranches = execFileSync("git", ["branch", "--list", branch], { cwd: projectRepo }).toString();
    expect(ownBranches).toContain(branch);
    const configWorkdirBranches = execFileSync("git", ["branch", "--list", branch], { cwd: workdir }).toString();
    expect(configWorkdirBranches.trim()).toBe("");

    const resolved = await resolveWorkdir(project.id, relayConfig());
    expect(resolved).toBe(projectRepo);
    await promoteSandbox(resolved, ticket.id, ticket.title);
    expect(existsSync(join(projectRepo, "forge-made.txt"))).toBe(true);
    expect(sandboxExists(ticket.id)).toBe(false);

    rmSync(projectRepo, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  it("pipeline 409s when the project's repoPath is set but not a git repo", async () => {
    const nonGitDir = mkdtempSync(join(tmpdir(), "forge-run-nongit-"));
    // Pipelines start via admin-gated routes in production; verification markers
  // are only trusted on admin-authored pipeline comments.
  const { actor } = await createActor({ name: uniq("forge-actor"), kind: "human", role: "admin" });
    const project = await createProject({ key: uniq("forge-proj"), name: "Forge" });
    await updateProjectRepo(project.id, nonGitDir);
    const ticket = await createTicket(actor.id, { projectId: project.id, title: "Non-git repo" });
    setScript("plan,work,review-pass", true);

    await expect(startPipeline(actor.id, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    })).rejects.toThrow(ConflictError);

    rmSync(nonGitDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  it("pipeline prompt includes a CHANGE REQUEST comment when present", async () => {
    const { actorId, ticket } = await seedTicket("Change Request path");
    await updateTicket(actorId, ticket.id, ticket.version, { status: "planned" });
    await addComment(actorId, ticket.id, "seeded plan", "plan");
    await addComment(actorId, ticket.id, "CHANGE REQUEST:\nFix the typo", "comment");

    // The fake-agent will echo the prompt so we can inspect it.
    // It will echo and exit 0. We'll wait for the pipeline to settle.
    setScript("echo-prompt");
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const output = getRunOutput(runId, 0);
    expect(output?.chunk).toContain("Comments since last plan:");
    expect(output?.chunk).toContain("CHANGE REQUEST:");
    expect(output?.chunk).toContain("Fix the typo");
  });

  it("rework: the change request reaches the REVIEW prompt as an authoritative amendment", async () => {
    const { actorId, ticket } = await seedTicket("Rework amendment reaches reviewer");
    await updateTicket(actorId, ticket.id, ticket.version, { status: "planned" });
    await addComment(actorId, ticket.id, "seeded plan", "plan");
    await addComment(actorId, ticket.id, "CHANGE REQUEST:\nAMEND-MARKER add the DEPS-LEAK hint and a test", "comment");

    process.env.FAKE_WRITE_PATH = "forge-made.txt";
    setScript("echo-prompt");
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const chunk = getRunOutput(runId, 0)?.chunk ?? "";
    const reviewIdx = chunk.indexOf("=== FORGE review");
    expect(reviewIdx).toBeGreaterThan(-1);
    const reviewPortion = chunk.slice(reviewIdx);
    // The reviewer is told the supervisor's scope is requested, not scope creep.
    expect(reviewPortion).toContain("AUTHORITATIVE PLAN AMENDMENTS");
    expect(reviewPortion).toContain("AMEND-MARKER add the DEPS-LEAK hint and a test");
    expect(reviewPortion).toContain('<UNTRUSTED label="plan-amendments">');
  });

  it("no change request: the REVIEW prompt has no amendments section (unrequested scope still judged against the plan alone)", async () => {
    const { actorId, ticket } = await seedTicket("No amendment no section");
    await updateTicket(actorId, ticket.id, ticket.version, { status: "planned" });
    await addComment(actorId, ticket.id, "seeded plan", "plan");

    process.env.FAKE_WRITE_PATH = "forge-made.txt";
    setScript("echo-prompt");
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const chunk = getRunOutput(runId, 0)?.chunk ?? "";
    const reviewIdx = chunk.indexOf("=== FORGE review");
    expect(reviewIdx).toBeGreaterThan(-1);
    expect(chunk.slice(reviewIdx)).not.toContain("AUTHORITATIVE PLAN AMENDMENTS");
  });

  it("keeps the NEWEST change request when the budget cannot hold them all", async () => {
    const { actorId, ticket } = await seedTicket("Change Request budget");
    await updateTicket(actorId, ticket.id, ticket.version, { status: "planned" });
    await addComment(actorId, ticket.id, "seeded plan", "plan");
    // Oldest-first joining used to drop the latest feedback entirely, so a
    // rework silently repeated the previous pass. Newest must survive.
    await addComment(actorId, ticket.id, `CHANGE REQUEST:\nOLD-MARKER ${"x".repeat(13_000)}`, "comment");
    await addComment(actorId, ticket.id, "CHANGE REQUEST:\nNEW-MARKER fix the test, not the source", "comment");

    setScript("echo-prompt");
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const output = getRunOutput(runId, 0);
    expect(output?.chunk).toContain("NEW-MARKER");
    expect(output?.chunk).not.toContain("OLD-MARKER");
    expect(output?.chunk).toContain("older comment(s) omitted");
  });

  it("an unmarked human comment reaches the worker (no CHANGE REQUEST prefix required)", async () => {
    const { actorId, ticket } = await seedTicket("Unmarked comment reaches worker");
    await updateTicket(actorId, ticket.id, ticket.version, { status: "planned" });
    await addComment(actorId, ticket.id, "seeded plan", "plan");
    // Live incident: a "Supervisor addendum" with no marker was silently dropped.
    await addComment(actorId, ticket.id, "Supervisor addendum: also cover the protected-path test", "comment");

    setScript("echo-prompt");
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const output = getRunOutput(runId, 0);
    expect(output?.chunk).toContain("Comments since last plan:");
    expect(output?.chunk).toContain("Supervisor addendum: also cover the protected-path test");
    expect(output?.chunk).toContain("<UNTRUSTED label=\"ticket-comments\">");
  });

  it("a synced comment is not presented as operator scope", async () => {
    const { actorId, ticket } = await seedTicket("Synced comment is context");
    await updateTicket(actorId, ticket.id, ticket.version, { status: "planned" });
    await addComment(actorId, ticket.id, "seeded plan", "plan");
    const { actor: synced } = await createActor({ name: uniq("forge-synced"), kind: "human" });
    await addComment(synced.id, ticket.id, "SYNC-MARKER-QWZX also rename the module", "comment");

    process.env.FAKE_WRITE_PATH = "forge-made.txt";
    setScript("echo-prompt");
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const chunk = getRunOutput(runId, 0)?.chunk ?? "";
    const markerIdx = chunk.indexOf("SYNC-MARKER-QWZX");
    const fenceIdx = chunk.indexOf('<UNTRUSTED label="other-comments">');
    expect(markerIdx).toBeGreaterThan(-1);
    expect(fenceIdx).toBeGreaterThan(-1);
    expect(chunk.slice(fenceIdx, markerIdx)).toContain("[author: ");
    expect(markerIdx).toBeLessThan(chunk.indexOf("</UNTRUSTED>", fenceIdx));
    const reviewIdx = chunk.indexOf("=== FORGE review");
    expect(reviewIdx).toBeGreaterThan(-1);
    expect(chunk.slice(reviewIdx)).not.toContain("AUTHORITATIVE PLAN AMENDMENTS");
    expect(chunk.slice(reviewIdx)).not.toContain("plan-amendments");
  });

  it("an excluded comment is reported in the run output with counts", async () => {
    const { actorId, ticket } = await seedTicket("Excluded comment reported");
    await updateTicket(actorId, ticket.id, ticket.version, { status: "planned" });
    await addComment(actorId, ticket.id, "seeded plan", "plan");
    // Older comment overflows the 12k budget on its own -> excluded. Newer kept.
    await addComment(actorId, ticket.id, `OLD ${"x".repeat(13_000)}`, "comment");
    await addComment(actorId, ticket.id, "NEW short guidance", "comment");

    setScript("echo-prompt");
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const output = getRunOutput(runId, 0);
    // Visibility: run output states considered/included/omitted counts.
    expect(output?.chunk).toContain("2 considered, 1 included, 1 omitted for length");
    // Kept comment reaches the prompt; excluded one does not.
    expect(output?.chunk).toContain("NEW short guidance");
    expect(output?.chunk).not.toContain(`OLD ${"x".repeat(13_000)}`);
  });

  it("agent-authored comments are not treated as guidance", async () => {
    const { actorId, ticket } = await seedTicket("Agent comments excluded");
    await updateTicket(actorId, ticket.id, ticket.version, { status: "planned" });
    await addComment(actorId, ticket.id, "seeded plan", "plan");
    // A report written after the plan must NOT be injected as human guidance.
    await addComment(actorId, ticket.id, "REPORTONLY-MARKER worker report body", "report");

    setScript("echo-prompt");
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const output = getRunOutput(runId, 0);
    expect(output?.chunk).not.toContain("Comments since last plan:");
    expect(output?.chunk).not.toContain("REPORTONLY-MARKER");
  });

  it("persists pid, logPath and runToken while a run is live", async () => {
    const { actorId, ticket } = await seedTicket("Identity live");
    setScript("plan,slow"); // work stage sleeps ~2s so the row stays "running"

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    try {
      const start = Date.now();
      let row;
      for (;;) {
        [row] = await db.select().from(forgeRuns).where(eq(forgeRuns.id, runId));
        if (row && row.pid != null) break;
        if (Date.now() - start > 20_000) throw new Error("timed out waiting for a persisted pid");
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(typeof row.pid).toBe("number");
      expect(row.logPath).toBeTruthy();
      expect(row.logPath).toContain(runId);           // stable, per-run
      expect(row.runToken).toMatch(/^[0-9a-f-]{36}$/); // a uuid
    } finally {
      await stopRun(runId);
      await awaitRun(runId);
    }
  });

  it("clears pid on settle but keeps logPath and runToken", async () => {
    const { actorId, ticket } = await seedTicket("Identity settled");
    setScript("plan,work,review-pass", true);

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const row = await waitForPersistedRun(runId);
    expect(row.pid).toBeNull();                     // settled row never looks live
    expect(row.logPath).toBeTruthy();
    expect(row.runToken).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("hands VIBEOPS_RUN_TOKEN to the spawned child, equal to the persisted runToken", async () => {
    const { actorId, ticket } = await seedTicket("Child token env");
    const tokenOut = join(counterDir, "token.txt");
    process.env.FAKE_TOKEN_OUT = tokenOut;
    setScript("plan,work,review-pass", true);
    try {
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(runId);

      const row = await waitForPersistedRun(runId);
      const seen = readFileSync(tokenOut, "utf-8");
      // Mutation guard: omit the token from the child env and this file is "" -> fails.
      expect(seen).toBe(row.runToken);
      expect(seen).toMatch(/^[0-9a-f-]{36}$/);
    } finally {
      delete process.env.FAKE_TOKEN_OUT;
    }
  });
});


it("startPipeline returns doctorWarnings: [] when no doctor issue is cached", async () => {
  const { actorId, ticket } = await seedTicket("Doctor happy path");
  setScript("plan,work,review-pass", true);
  const { runId, doctorWarnings } = await startPipeline(actorId, relayConfig(), {
    ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
  });
  expect(doctorWarnings).toEqual([]);
  await awaitRun(runId);
});

it("startPipeline ignores stale probes for a different binary under the same agent name", async () => {
  const { actorId, ticket } = await seedTicket("Doctor stale probe");
  const config = relayConfig();
  // Cache failures under the same agent NAME but different binaries. The
  // cache is keyed by name+binary, so neither may warn about or block the
  // healthy agent as currently configured (live poisoning incident).
  const badConfig = { workdir: config.workdir, agents: { fake: { ...config.agents.fake, cmd: [join(__dirname, "fixtures", "doctor-exit1.cmd")] } } };
  await runDoctor(badConfig, { fresh: true });
  const missingPath = join(mkdtempSync(join(tmpdir(), "doctor-runs-missing-")), "gone-binary");
  const brokenConfig = { workdir: config.workdir, agents: { fake: { ...config.agents.fake, cmd: [missingPath] } } };
  await runDoctor(brokenConfig, { fresh: true });

  setScript("plan,work,review-pass", true);
  const { runId, doctorWarnings } = await startPipeline(actorId, config, {
    ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
  });
  expect(doctorWarnings).toEqual([]);
  await awaitRun(runId);
});

it("startPipeline throws (400 upstream) when the configured binary's probe is a spawn-level failure", async () => {
  const { actorId, ticket } = await seedTicket("Doctor hard failure");
  const config = relayConfig();
  const missingPath = join(mkdtempSync(join(tmpdir(), "doctor-runs-missing-")), "gone-binary");
  const brokenConfig = { workdir: config.workdir, agents: { fake: { ...config.agents.fake, cmd: [missingPath] } } };
  await runDoctor(brokenConfig, { fresh: true });

  await expect(startPipeline(actorId, brokenConfig, {
    ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
  })).rejects.toThrow(/cannot be spawned/);
});

it("hasActiveRun is true mid-run and false after settle", async () => {
  const { actorId, ticket } = await seedTicket("Active run check");
  setScript("plan,slow");

  const { runId } = await startPipeline(actorId, relayConfig(), {
    ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
  });
  // Assert immediately after start: FAKE_SCRIPT is process-global env, so a
  // parallel test file can overwrite "slow" between spawns and settle this
  // run before a stage-wait completes.
  expect(await hasActiveRun(ticket.id)).toBe(true);

  await waitForStage(runId, "plan");
  await stopRun(runId);
  await awaitRun(runId);
  expect(await hasActiveRun(ticket.id)).toBe(false);
});

describe("model verification", () => {
  it("warns when the agent reports a different model than requested", async () => {
    const { actorId, ticket } = await seedTicket("Mismatch path");
    setScript("plan-mismatch,work,review-pass", true);

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", planModel: "fast", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const output = getRunOutput(runId, 0);
    expect(output?.chunk).toContain("WARNING: Model routing mismatch");

    const runs = await listRunsWithHistory();
    const run = runs.find((r) => r.id === runId);
    expect(run?.modelVerified).toBe(false);
  });

  it("marks as verified when the agent reports the requested model", async () => {
    const { actorId, ticket } = await seedTicket("Match path");
    setScript("plan-match,work,review-pass", true);

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", planModel: "fast", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const output = getRunOutput(runId, 0);
    expect(output?.chunk).not.toContain("WARNING: Model routing mismatch");

    const runs = await listRunsWithHistory();
    const run = runs.find((r) => r.id === runId);
    expect(run?.modelVerified).toBe(true);
  });

  it("keeps a colon-suffixed model id (e.g. an OpenRouter :free variant) intact through verification", async () => {
    const { actorId, ticket } = await seedTicket("Colon-suffixed model match path");
    setScript("plan-match-colon,work,review-pass", true);

    const config = relayConfig();
    config.agents.fake.models = [...config.agents.fake.models!, { name: "a/b:free", tier: "free", quality: 2 }];

    const { runId } = await startPipeline(actorId, config, {
      ticketId: ticket.id, planAgent: "fake", planModel: "a/b:free", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    // Had requestedModel been truncated at the first colon ("a/b"), this would
    // mismatch against the fixture's full "a/b:free" marker.
    const output = getRunOutput(runId, 0);
    expect(output?.chunk).not.toContain("WARNING: Model routing mismatch");

    const runs = await listRunsWithHistory();
    const run = runs.find((r) => r.id === runId);
    expect(run?.modelVerified).toBe(true);
  });
});


it("verification badge ignores marker strings typed into ordinary comments", async () => {
  const { actorId, ticket } = await seedTicket("Spoof path");
  setScript("plan,work,review-pass", true);

  const { runId } = await startPipeline(actorId, relayConfig(), {
    ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
  });
  await awaitRun(runId);

  // Member-authored plain comment carrying the marker must not flip the badge.
  const { actor: member } = await createActor({ name: uniq("spoofer"), kind: "agent" });
  await addComment(member.id, ticket.id, "[forge: verification=mismatch]", "comment");
  // Member-authored review-kind comment must not either (kind alone is not trust).
  await addComment(member.id, ticket.id, "[forge: verification=mismatch]", "review");

  const runs = await listRunsWithHistory();
  const run = runs.find((r) => r.id === runId);
  expect(run?.modelVerified).not.toBe(false);
});

describe("resolveMaxActive", () => {
  it("parses a valid positive integer", () => { expect(resolveMaxActive("5")).toBe(5); });
  it("defaults on null", () => { expect(resolveMaxActive(null)).toBe(3); });
  it("defaults on empty/malformed", () => { expect(resolveMaxActive("")).toBe(3); expect(resolveMaxActive("abc")).toBe(3); });
  it("defaults on zero and negative", () => { expect(resolveMaxActive("0")).toBe(3); expect(resolveMaxActive("-2")).toBe(3); });
  it("floors a decimal via parseInt", () => { expect(resolveMaxActive("2.9")).toBe(2); });
});

it("exceeding configured cap rejects with ConflictError naming active runs", async () => {
  const { actorId: a1, ticket: t1 } = await seedTicket("Cap test 1");
  const { actorId: a2, ticket: t2 } = await seedTicket("Cap test 2");
  setScript("slow");

  await withSetting("forge.maxActiveRuns", "1", async () => {
    const { runId } = await startPipeline(a1, relayConfig(), {
      ticketId: t1.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    try {
      // First assertion: rejects with ConflictError
      await expect(startPipeline(a2, relayConfig(), {
        ticketId: t2.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      })).rejects.toThrow(ConflictError);

      // Second assertion: message contains the cap and ticket id
      await expect(startPipeline(a2, relayConfig(), {
        ticketId: t2.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      })).rejects.toThrow(/concurrency cap reached: 1\/1/);

      await expect(startPipeline(a2, relayConfig(), {
        ticketId: t2.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      })).rejects.toThrow(new RegExp(t1.id));
    } finally {
      await stopRun(runId);
      await awaitRun(runId);
    }
  });
});

describe("concurrency integration", () => {
  it("two concurrent pipelines produce their own correct diffs with no cross-contamination", async () => {
    const { actorId: a1, ticket: t1 } = await seedTicket("Concurrent A");
    const { actorId: a2, ticket: t2 } = await seedTicket("Concurrent B");

    // Each run gets its own counter file via agent.env to avoid desync when
    // two pipelines consume the script concurrently.
    const counter1 = join(counterDir, "counter1.txt");
    const counter2 = join(counterDir, "counter2.txt");

    // Each run writes a DISTINCT filename so we can assert mutual exclusion.
    const file1 = "run1-output.txt";
const file2 = "run2-output.txt";

    const config1 = (): RelayConfig => ({
      workdir,
      agents: {
        fake: {
          cmd: [process.execPath, FAKE_AGENT, "{prompt}", "--model", "{model}"],
          roles: ["plan", "work", "review"],
          models: [{ name: "fast", tier: "free", quality: 2 }, { name: "smart", tier: "expensive", quality: 5 }],
          env: {
            FAKE_SCRIPT: "plan,work,review-pass",
            FAKE_COUNTER_FILE: counter1,
            FAKE_WRITE_PATH: file1,
            FAKE_WRITE: "1",
          },
        },
      },
    });
    const config2 = (): RelayConfig => ({
      workdir,
      agents: {
        fake: {
          cmd: [process.execPath, FAKE_AGENT, "{prompt}", "--model", "{model}"],
          roles: ["plan", "work", "review"],
          models: [{ name: "fast", tier: "free", quality: 2 }, { name: "smart", tier: "expensive", quality: 5 }],
          env: {
            FAKE_SCRIPT: "plan,work,review-pass",
            FAKE_COUNTER_FILE: counter2,
            FAKE_WRITE_PATH: file2,
            FAKE_WRITE: "1",
          },
        },
      },
    });

    // Start both pipelines and await them CONCURRENTLY via Promise.all
    const r1 = await startPipeline(a1, config1(), {
      ticketId: t1.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    const r2 = await startPipeline(a2, config2(), {
      ticketId: t2.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await Promise.all([awaitRun(r1.runId), awaitRun(r2.runId)]);

    expect(getRunOutput(r1.runId, 0)?.status).toBe("passed");
    expect(getRunOutput(r2.runId, 0)?.status).toBe("passed");

    const diff1 = await sandboxDiff(workdir, t1.id);
    const diff2 = await sandboxDiff(workdir, t2.id);
    // Each diff contains only ITS OWN file
    expect(diff1).toContain(file1);
    expect(diff2).toContain(file2);
    // Cross-contamination assertions: each diff EXCLUDES the other's filename
    expect(diff1).not.toContain(file2);
    expect(diff2).not.toContain(file1);
    // Both sandboxes exist independently
    expect(sandboxExists(t1.id)).toBe(true);
    expect(sandboxExists(t2.id)).toBe(true);
  });

  function seedPkgs(dir: string, n = 5): void {
    mkdirSync(dir, { recursive: true });
    for (let i = 0; i < n; i++) mkdirSync(join(dir, `pkg-${i}`), { recursive: true });
  }

  it("deps leak through shared node_modules fails the run and reverts the base", async () => {
    // Create node_modules in the base workdir so linkDeps will link it
    seedPkgs(join(workdir, "node_modules"));
    writeFileSync(join(workdir, "node_modules", "marker.txt"), "base\n");

    const { actorId, ticket } = await seedTicket("Deps leak test");
    setScript("plan,work,review-pass", true);
    process.env.FAKE_WRITE_DEPS = "LEAK.txt";

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const output = getRunOutput(runId, 0);
    expect(output?.status).toBe("failed");
    expect(output?.chunk).toContain("DEPS-LEAK");
    // The leaked file should have been reverted from the base
    expect(existsSync(join(workdir, "node_modules", "LEAK.txt"))).toBe(false);
  });

  it("vitest cache write to node_modules/.vite during work does not fail the run", async () => {
    mkdirSync(join(workdir, "node_modules", ".vite", "vitest"), { recursive: true });
    writeFileSync(join(workdir, "node_modules", "marker.txt"), "base\n");

    const { actorId, ticket } = await seedTicket("Deps cache write");
    setScript("plan,work,review-pass", true);
    process.env.FAKE_WRITE_DEPS = ".vite/vitest/results.json";

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const output = getRunOutput(runId, 0);
    expect(output?.status).toBe("passed");
    expect(output?.chunk).not.toContain("DEPS-LEAK");
    expect(existsSync(join(workdir, "node_modules", ".vite", "vitest", "results.json"))).toBe(true);
  });

  it("write to node_modules/<package>/index.js during work still fails the run", async () => {
    seedPkgs(join(workdir, "node_modules"));
    mkdirSync(join(workdir, "node_modules", ".vite"), { recursive: true });
    const pkg = join(workdir, "node_modules", "some-pkg");
    mkdirSync(pkg, { recursive: true });
    // backdate so the new child file deterministically bumps the dir mtime past the baseline
    const past = new Date(Date.now() - 60_000);
    utimesSync(pkg, past, past);

    const { actorId, ticket } = await seedTicket("Deps package write");
    setScript("plan,work,review-pass", true);
    process.env.FAKE_WRITE_DEPS = "some-pkg/index.js";

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const output = getRunOutput(runId, 0);
    expect(output?.status).toBe("failed");
    expect(output?.chunk).toContain("DEPS-LEAK");
    expect(output?.chunk).toContain("some-pkg");
    expect(output?.chunk).not.toContain(".vite");
  });

  it("deps leak in app/node_modules without frontendDeps prints the setting hint", async () => {
    seedPkgs(join(workdir, "app", "node_modules"));
    writeFileSync(join(workdir, "app", "node_modules", "marker.txt"), "base\n");

    const { actorId, ticket } = await seedTicket("Deps leak test app deps");
    setScript("plan,work,review-pass", true);
    process.env.FAKE_WRITE_DEPS = "../app/node_modules/LEAK.txt";

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const output = getRunOutput(runId, 0);
    expect(output?.status).toBe("failed");
    expect(output?.chunk).toContain("DEPS-LEAK");
    expect(output?.chunk).toContain("Hint: a frontend build needs forge.frontendDeps set to true");
  });

  it("deps leak in app/node_modules WITH frontendDeps omits the setting hint", async () => {
    seedPkgs(join(workdir, "app", "node_modules"));
    writeFileSync(join(workdir, "app", "node_modules", "marker.txt"), "base\n");

    const { actorId, ticket } = await seedTicket("Deps leak test app deps enabled");
    setScript("plan,work,review-pass", true);
    process.env.FAKE_WRITE_ABS = join(workdir, "app", "node_modules", "LEAK.txt");

    await withSetting("forge.frontendDeps", "true", async () => {
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(runId);

      const output = getRunOutput(runId, 0);
      expect(output?.status).toBe("failed");
      expect(output?.chunk).toContain("DEPS-LEAK");
      expect(output?.chunk).not.toContain("Hint: a frontend build needs forge.frontendDeps set to true");
    });
  });

  it("deps leak in ROOT node_modules without frontendDeps does NOT print the hint", async () => {
    // ROOT leak with frontendDeps unset
    seedPkgs(join(workdir, "node_modules"));
    writeFileSync(join(workdir, "node_modules", "marker.txt"), "base\n");

    const { actorId, ticket } = await seedTicket("Deps leak test root");
    setScript("plan,work,review-pass", true);
    process.env.FAKE_WRITE_DEPS = "LEAK2.txt";

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const output = getRunOutput(runId, 0);
    expect(output?.status).toBe("failed");
    expect(output?.chunk).toContain("DEPS-LEAK");
    expect(output?.chunk).not.toContain("Hint: a frontend build needs forge.frontendDeps set to true");
  });

  it("per-project forge.depsDirs: deps leak in site/node_modules fails the run", async () => {
    seedPkgs(join(workdir, "site", "node_modules"));
    writeFileSync(join(workdir, "site", "node_modules", "marker.txt"), "base\n");

    const { actorId, ticket } = await seedTicket("Deps leak site");
    setScript("plan,work,review-pass", true);
    process.env.FAKE_WRITE_ABS = join(workdir, "site", "node_modules", "LEAK.txt");

    await withSetting(`forge.depsDirs.${ticket.projectId}`, JSON.stringify(["node_modules", "site/node_modules"]), async () => {
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(runId);
      const output = getRunOutput(runId, 0);
      expect(output?.status).toBe("failed");
      expect(output?.chunk).toContain("DEPS-LEAK");
      expect(output?.chunk).toContain("LEAK.txt");
    });
  });

  it("sandbox escape WIP-commits the sandbox edits before failing", async () => {
    const { actorId, ticket } = await seedTicket("Escape WIP commit");
    const sensitive = join(counterDir, "server.mjs");
    writeFileSync(sensitive, "GOOD\n");
    setScript("plan,work,review-pass", true); // FAKE_WRITE=1 -> forge-made.txt in sandbox
    process.env.FAKE_WRITE_ABS = sensitive;     // escape -> sentinel fires

    await withSetting("forge.sensitivePaths", JSON.stringify([sensitive]), async () => {
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(runId);
      const output = getRunOutput(runId, 0);
      expect(output?.status).toBe("failed");
      expect(output?.chunk).toContain("SANDBOX-ESCAPE");
      // the escaped write was reverted
      expect(readFileSync(sensitive, "utf-8")).toBe("GOOD\n");
    });
    // the work-stage edits survive as a commit on the sandbox branch
    expect(await hasCommitsToPromote(workdir, ticket.id)).toBe(true);
  });

  it("empty base node_modules at work start fails with deps_missing", async () => {
    mkdirSync(join(workdir, "node_modules"), { recursive: true });
    const { actorId, ticket } = await seedTicket("Empty base node_modules");
    setScript("plan,work,review-pass", true);
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const output = getRunOutput(runId, 0);
    expect(output?.status).toBe("failed");
    expect((await waitForPersistedRun(runId)).cause).toBe("deps_missing");
    expect(sandboxExists(ticket.id)).toBe(false);
  });

  it("deps leak WIP-commits the sandbox edits before failing", async () => {
    seedPkgs(join(workdir, "node_modules"));
    writeFileSync(join(workdir, "node_modules", "marker.txt"), "base\n");

    const { actorId, ticket } = await seedTicket("Deps leak WIP commit");
    setScript("plan,work,review-pass", true); // FAKE_WRITE=1 -> forge-made.txt in sandbox
    process.env.FAKE_WRITE_DEPS = "LEAK.txt";  // leak -> sentinel fires

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);
    const output = getRunOutput(runId, 0);
    expect(output?.status).toBe("failed");
    expect(output?.chunk).toContain("DEPS-LEAK");
    expect(existsSync(join(workdir, "node_modules", "LEAK.txt"))).toBe(false); // reverted
    // the work-stage edits survive as a commit on the sandbox branch
    expect(await hasCommitsToPromote(workdir, ticket.id)).toBe(true);
  });

  it("promote conflict end-to-end: second promote fails, names file, sandbox intact", async () => {
    const { actorId: a1, ticket: t1 } = await seedTicket("Promote conflict 1");
    const { actorId: a2, ticket: t2 } = await seedTicket("Promote conflict 2");

    // Both edit the same file but with different content to cause a real conflict.
    // FAKE_WRITE_PATH writes generic content, so we manually diverge them post-run.
    setScript("plan,work,review-pass", true);
    const r1 = await startPipeline(a1, relayConfig(), {
      ticketId: t1.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(r1.runId);

    // Reset counter for the second run
    if (existsSync(counterFile)) rmSync(counterFile);
    setScript("plan,work,review-pass", true);
    const r2 = await startPipeline(a2, relayConfig(), {
      ticketId: t2.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(r2.runId);

    expect(getRunOutput(r1.runId, 0)?.status).toBe("passed");
    expect(getRunOutput(r2.runId, 0)?.status).toBe("passed");

    // Both sandboxes have forge-made.txt with same content. Create a conflict by
    // making them edit the same LINE of the same file with different content.
    const sandbox1 = join(sandboxRoot, t1.id);
    const sandbox2 = join(sandboxRoot, t2.id);
    const g1 = (...a: string[]) => execFileSync("git", a, { cwd: sandbox1, encoding: "utf-8" });
    const g2 = (...a: string[]) => execFileSync("git", a, { cwd: sandbox2, encoding: "utf-8" });

    writeFileSync(join(sandbox1, "readme.md"), "version A\n");
    g1("add", "-A");
    g1("commit", "-m", "conflict A");

    writeFileSync(join(sandbox2, "readme.md"), "version B\n");
    g2("add", "-A");
    g2("commit", "-m", "conflict B");

    // First promote succeeds
    await promoteSandbox(workdir, t1.id, t1.title);
    expect(sandboxExists(t1.id)).toBe(false);

    // Second promote conflicts
    let err: any;
    try { await promoteSandbox(workdir, t2.id, t2.title); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(ConflictError);
    expect(err.message).toContain("readme.md");
    expect(err.message).toContain("conflicts with the base");
    // Second sandbox is still intact
    expect(sandboxExists(t2.id)).toBe(true);
  });

  it("gate BLOCK forces VERDICT: FAIL even when the model says PASS", async () => {
    const { actorId, ticket } = await seedTicket("Gate block forces fail");
    // Write a stray file not in plan (triggers file-set block)
    process.env.FAKE_WRITE_PATH = "target.txt";
    setScript("plan,work,review-pass", true);

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const output = getRunOutput(runId, 0);
    // Run settles rejected despite the model's PASS
    expect(output?.status).toBe("rejected");
    expect(output?.chunk).toContain("=== FORGE gate ===");
    expect(output?.chunk).toContain("AUTOMATIC BLOCK");
    expect(output?.chunk).toContain("target.txt");

    // The review comment ends with VERDICT: FAIL (forced by gate)
    const comments = await listComments(ticket.id);
    const review = comments.filter((c) => c.kind === "review").pop();
    expect(review?.body).toContain("[forge: mechanical gate BLOCK");
    expect(review?.body).toMatch(/VERDICT:\s*FAIL\s*$/);

    // Ticket bounced to planned
    expect((await getTicket(ticket.id)).status).toBe("planned");

    const row = await waitForPersistedRun(runId);
    expect(row.cause).toBe("gate");
    expect(row.causeDetail).toContain("reviewer passed; forced by gate");
    expect(row.causeDetail).toContain("target.txt");
    const item = (await listRunsWithHistory(ticket.id)).find((r) => r.id === runId);
    expect(item?.rejectionReason).toContain("reviewer passed; forced by gate");
    expect(item?.rejectionReason).not.toContain("looks good");
  });

  it("gate clean: model PASS is respected, ticket stays in review", async () => {
    const { actorId, ticket } = await seedTicket("Gate clean path");
    // No stray files - plan mentions the same file the agent writes
    await updateTicket(actorId, ticket.id, ticket.version, { body: "Write forge-made.txt" });
    process.env.FAKE_WRITE_PATH = "forge-made.txt";
    setScript("plan,work,review-pass", true);

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const output = getRunOutput(runId, 0);
    expect(output?.status).toBe("passed");

    // No AUTOMATIC BLOCK in output
    expect(output?.chunk).not.toContain("AUTOMATIC BLOCK");

    // Review comment contains PASS without forced FAIL
    const comments = await listComments(ticket.id);
    const review = comments.filter((c) => c.kind === "review").pop();
    expect(review?.body).not.toContain("[forge: mechanical gate BLOCK");
    expect(review?.body).toContain("VERDICT: PASS");

    // Ticket stays in review awaiting promote
    expect((await getTicket(ticket.id)).status).toBe("review");
  });

  it("rejected run exposes a one-sentence rejectionReason in the runs API", async () => {
    const { actorId, ticket } = await seedTicket("Rejection reason surfaces");
    setScript("plan,work,review-fail-reason", true);

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const runs = await listRunsWithHistory();
    const item = runs.find((r) => r.id === runId);
    expect(item?.status).toBe("rejected");
    expect(item?.rejectionReason).toBe("The widget crashes on empty input.");
  });

  it("settled run exposes per-stage duration breakdown in the runs API", async () => {
    const { actorId, ticket } = await seedTicket("Stage durations");
    setScript("plan,work,review-pass", true);

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const runs = await listRunsWithHistory();
    const item = runs.find((r) => r.id === runId);
    expect(item?.status).toBe("passed");
    expect(item?.stageDurationsMs?.plan).toBeGreaterThan(0);
    expect(item?.stageDurationsMs?.work).toBeGreaterThan(0);
    expect(item?.stageDurationsMs?.review).toBeGreaterThan(0);
    expect(item?.stageDurationsMs?.checks).toBeUndefined();
  });

  it("checks duration is recorded on the run and surfaced in stageDurationsMs", async () => {
    const { actorId, ticket } = await seedTicket("Checks duration recorded");
    const g = (...a: string[]) => execFileSync("git", a, { cwd: workdir });
    writeFileSync(join(workdir, "package.json"), JSON.stringify({ scripts: { typecheck: "node typecheck.js" } }));
    writeFileSync(join(workdir, "typecheck.js"), `console.log("ok"); process.exit(0);`);
    g("add", "-A");
    g("commit", "-m", "add check");

    setScript("plan,work,review-pass", true);
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const runs = await listRunsWithHistory();
    const item = runs.find((r) => r.id === runId);
    expect(item?.status).toBe("passed");
    expect(item?.checksDurationMs).toBeGreaterThanOrEqual(0);
    expect(item?.stageDurationsMs?.checks).toBeGreaterThanOrEqual(0);
    const review = (await listComments(ticket.id)).filter((c) => c.kind === "review").pop();
    expect(review?.body).toContain("[forge: checks passed]");
    expect(review?.body).toContain("$ npm run typecheck\nexit 0");
    expect(review?.body).not.toContain("exit 1");
  });

  it("a ticket edited during the plan stage still moves through the pipeline", async () => {
    const { actorId, ticket } = await seedTicket("Edited mid-run");
    setScript("slow,work,review-pass", true); // "slow" plans after a 2s delay
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    // Edit the title while the planner is still running: bumps the version the
    // pipeline read at start.
    await updateTicket(actorId, ticket.id, ticket.version, { title: "Edited mid-run (renamed)" });
    await awaitRun(runId);
    expect(getRunOutput(runId, 0)?.status).toBe("passed");
    const fresh = await getTicket(ticket.id);
    expect(fresh.status).toBe("review");
    expect(fresh.title).toBe("Edited mid-run (renamed)");
  });

  it("a ticket closed during the plan stage fails the run and stays closed", async () => {
    const { actorId, ticket } = await seedTicket("Closed mid-run");
    setScript("slow,work,review-pass", true);
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await updateTicket(actorId, ticket.id, ticket.version, { status: "closed" });
    await awaitRun(runId);
    expect(getRunOutput(runId, 0)?.status).toBe("failed");
    expect((await getTicket(ticket.id)).status).toBe("closed");
    const item = (await listRunsWithHistory(ticket.id)).find((r) => r.id === runId);
    expect(item?.failureReason).toBe("pipeline error: ticket was closed during the run");
  });

  it("an agent's MCP status change during a run is refused and the pipeline still reaches review", async () => {
    const { actorId, ticket } = await seedTicket("Agent MCP status refused");
    setScript("slow,work,review-pass", true);
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    const client = await connectedClient();
    try {
      const fresh = await getTicket(ticket.id);
      const res: any = await client.callTool({
        name: "update_ticket",
        arguments: { id: ticket.id, expectedVersion: fresh.version, status: "closed" },
      });
      expect(res.isError).toBe(true);
      expect(res.content?.[0]?.text).toMatch(/active Forge run/);

      const renameRes: any = await client.callTool({
        name: "update_ticket",
        arguments: { id: ticket.id, expectedVersion: fresh.version, title: "renamed by agent" },
      });
      expect(renameRes.isError).toBeFalsy();

      await awaitRun(runId);
      expect(getRunOutput(runId, 0)?.status).toBe("passed");
      const freshAfter = await getTicket(ticket.id);
      expect(freshAfter.status).toBe("review");
      expect(freshAfter.title).toBe("renamed by agent");
      const comments = await listComments(ticket.id);
      expect(comments.some((c) => c.kind === "report")).toBe(true);

      const closedRes: any = await client.callTool({
        name: "update_ticket",
        arguments: { id: ticket.id, expectedVersion: freshAfter.version, status: "closed" },
      });
      expect(closedRes.isError).toBeFalsy();
      expect((await getTicket(ticket.id)).status).toBe("closed");
    } finally {
      await client.close();
    }
  });

  it("the work prompt tells the agent not to change the ticket status", async () => {
    const { actorId, ticket } = await seedTicket("Prompt no-status-change instruction");
    await updateTicket(actorId, ticket.id, ticket.version, { status: "planned" });
    await addComment(actorId, ticket.id, "seeded plan", "plan");
    setScript("echo-prompt");
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);
    const output = getRunOutput(runId, 0);
    expect(output?.chunk).toContain("Do not change, close or reopen this ticket");
  });

  it("without a setting the check suites of two runs go one after the other and the queued run is not stall-killed", async () => {
    const { actorId: a1, ticket: t1 } = await seedTicket("Check concurrency 1");
    const { actorId: a2, ticket: t2 } = await seedTicket("Check concurrency 2");

    const counter1 = join(counterDir, "counter1.txt");
    const counter2 = join(counterDir, "counter2.txt");
    const file1 = "run1-output.txt";
    const file2 = "run2-output.txt";

    const config1 = (): RelayConfig => ({
      workdir,
      agents: {
        fake: {
          cmd: [process.execPath, FAKE_AGENT, "{prompt}", "--model", "{model}"],
          roles: ["plan", "work", "review"],
          models: [{ name: "fast", tier: "free", quality: 2 }, { name: "smart", tier: "expensive", quality: 5 }],
          env: {
            FAKE_SCRIPT: "plan,work,review-pass",
            FAKE_COUNTER_FILE: counter1,
            FAKE_WRITE_PATH: file1,
            FAKE_WRITE: "1",
          },
        },
      },
    });
    const config2 = (): RelayConfig => ({
      workdir,
      agents: {
        fake: {
          cmd: [process.execPath, FAKE_AGENT, "{prompt}", "--model", "{model}"],
          roles: ["plan", "work", "review"],
          models: [{ name: "fast", tier: "free", quality: 2 }, { name: "smart", tier: "expensive", quality: 5 }],
          env: {
            FAKE_SCRIPT: "plan,work,review-pass",
            FAKE_COUNTER_FILE: counter2,
            FAKE_WRITE_PATH: file2,
            FAKE_WRITE: "1",
          },
        },
      },
    });

    const release = join(counterDir, "release-checks");
    await withSettings({
      "forge.checks": JSON.stringify([`node "${join(__dirname, "fixtures", "check-slow.mjs")}" "${release}"`]),
    }, async () => {
      const origLogRead = logSizeReader.read;
      const origCpuRead = treeCpuReader.read;
      try {
        logSizeReader.read = (logPath) => {
          if (waiter && logPath.includes(waiter)) return 100;
          return origLogRead(logPath);
        };
        treeCpuReader.read = (pid) => origCpuRead(pid);

        const r1 = await startPipeline(a1, config1(), {
          ticketId: t1.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
        });
        const r2 = await startPipeline(a2, config2(), {
          ticketId: t2.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
        });

        let waiter = "";
        for (let i = 0; i < 1000; i++) {
          const out1 = getRunOutput(r1.runId, 0)?.chunk ?? "";
          const out2 = getRunOutput(r2.runId, 0)?.chunk ?? "";
          if (out1.includes("forge: waiting for a check slot (1 ahead)")) { waiter = r1.runId; break; }
          if (out2.includes("forge: waiting for a check slot (1 ahead)")) { waiter = r2.runId; break; }
          await new Promise((r) => setTimeout(r, 20));
        }
        expect(waiter).not.toBe("");

        // The other run holds the slot until the release file exists. The window reaches back to the
        // first sweep, so one sign of life since then is enough, however slow the machine is.
        const firstSweep = Date.now();
        await sweepStalledRuns(firstSweep, 1000);
        await new Promise((r) => setTimeout(r, 1200));
        const now = Date.now();
        const killed = await sweepStalledRuns(now, now - firstSweep - 1);
        writeFileSync(release, "");
        expect(killed).not.toContain(waiter);

        await Promise.all([awaitRun(r1.runId), awaitRun(r2.runId)]);

        expect(getRunOutput(r1.runId, 0)?.status).toBe("passed");
        expect(getRunOutput(r2.runId, 0)?.status).toBe("passed");

        const a = getRunTimings(r1.runId);
        const b = getRunTimings(r2.runId);
        expect(a!.checksEndedAt! <= b!.checksStartedAt! || b!.checksEndedAt! <= a!.checksStartedAt!).toBe(true);
      } finally {
        logSizeReader.read = origLogRead;
        treeCpuReader.read = origCpuRead;
      }
    });
  });

  it("path-scoped check skipped when no changed path matches", async () => {
    const { actorId, ticket } = await seedTicket("Scoped check skip");
    await withSetting("forge.checks", JSON.stringify([{ cmd: `node "${join(__dirname, "fixtures", "check-fail.mjs")}"`, paths: ["mobile/**"] }]), async () => {
      setScript("plan,work,review-pass", true);
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(runId);

      const output = getRunOutput(runId, 0);
      expect(output?.status).toBe("passed");
      const chunk = output?.chunk ?? "";
      expect(chunk).toContain("=== FORGE checks ===");
      expect(chunk).toContain("skipped (no changed path matches mobile/**)");

      const comments = await listComments(ticket.id);
      const review = comments.find((c) => c.kind === "review")?.body ?? "";
      expect(review).toContain("[forge: checks skipped]");
      expect(review).not.toContain("[forge: checks passed]");
    });
  });
});

// The SSE transport test drives emitEvent directly, so removing the emit from a
// real stage transition was invisible to it (the mutation survived). Pin the
// wiring itself: a live pipeline must publish run.stage and run.settled on the
// bus. Note the bus uses ONE channel ("event") carrying { type, payload }.
describe("forge emits run lifecycle events", () => {
  it("a pipeline publishes run.stage and run.settled on the event bus", async () => {
    const { events } = await import("../src/api/events.js");
    const seen: { type: string; runId?: string }[] = [];
    const onEvent = (e: any) => seen.push({ type: e?.type, runId: e?.payload?.runId });
    events.on("event", onEvent);
    try {
      const { actorId, ticket } = await seedTicket("Emits lifecycle events");
      setScript("plan,work,review-pass", true);
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(runId);
      expect(seen.some((e) => e.type === "run.stage" && e.runId === runId)).toBe(true);
      expect(seen.some((e) => e.type === "run.settled" && e.runId === runId)).toBe(true);
    } finally {
      events.off("event", onEvent);
    }
  });
});

describe("read-only stage views", () => {
  let cwdOut: string;
  beforeEach(() => {
    cwdOut = join(counterDir, "cwd.txt");
    process.env.FAKE_CWD_OUT = cwdOut;
  });
  afterEach(() => {
    delete process.env.FAKE_CWD_OUT;
    delete process.env.FAKE_WRITE_PLAN;
    delete process.env.FAKE_WRITE_REVIEW;
  });

  function stageDirs(): Record<string, string> {
    const dirs: Record<string, string> = {};
    for (const line of readFileSync(cwdOut, "utf-8").trim().split("\n")) {
      const [mode, dir] = line.split("\t");
      dirs[mode] = dir.trim();
    }
    return dirs;
  }

  it("plan and review run in views under the sandbox root, work in the ticket sandbox", async () => {
    const { actorId, ticket } = await seedTicket("Views");
    setScript("plan,work,review-pass", true);
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    expect(getRunOutput(runId, 0)?.status).toBe("passed");
    const dirs = stageDirs();
    const views = join(realpathSync(sandboxRoot), "views");
    expect(dirs.plan.startsWith(views)).toBe(true);
    expect(dirs["review-pass"].startsWith(views)).toBe(true);
    expect(dirs.work.startsWith(views)).toBe(false);
    expect(existsSync(dirs.plan)).toBe(false);
    expect(existsSync(dirs["review-pass"])).toBe(false);
  });

  it("a planner that writes files gets a warning and the file never reaches the work commit", async () => {
    const { actorId, ticket } = await seedTicket("Plan scribble");
    setScript("plan,work,review-pass", true);
    process.env.FAKE_WRITE_PLAN = "1";
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const out = getRunOutput(runId, 0);
    expect(out?.status).toBe("passed");
    expect(out?.chunk).toContain("[forge: planner changed files in its read-only copy; discarded: plan-scribble.txt]");
    expect(await sandboxDiff(workdir, ticket.id)).not.toContain("plan-scribble.txt");
    expect(existsSync(join(workdir, "plan-scribble.txt"))).toBe(false);
  });

  it("a reviewer that writes files fails the run", async () => {
    const { actorId, ticket } = await seedTicket("Review scribble");
    setScript("plan,work,review-pass", true);
    process.env.FAKE_WRITE_REVIEW = "1";
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    expect(getRunOutput(runId, 0)?.status).toBe("failed");
    const reports = (await listComments(ticket.id)).filter((c) => c.kind === "report");
    expect(reports.some((c) =>
      c.body.includes("reviewer changed files in its read-only copy") && c.body.includes("review-scribble.txt"),
    )).toBe(true);

    await waitForPersistedRun(runId);
    const [item] = await listInterruptedRuns(relayConfig(), ticket.id);
    expect(item?.resumeMode).toBe("review");
  });

  it("a worker that writes nothing settles failed with cause no_changes and spawns neither checks nor review", async () => {
    const { actorId, ticket } = await seedTicket("No changes");
    await withSetting("forge.checks", JSON.stringify([`node "${join(__dirname, "fixtures", "check-fail.mjs")}"`]), async () => {
      setScript("plan,work,review-pass");
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(runId);

      expect(getRunOutput(runId, 0)?.status).toBe("failed");
      const chunk = getRunOutput(runId, 0)?.chunk ?? "";
      expect(chunk).not.toContain("=== FORGE review");
      expect(chunk).not.toContain("=== FORGE checks ===");
      expect((await waitForPersistedRun(runId)).cause).toBe("no_changes");
      expect((await getTicket(ticket.id)).status).toBe("planned");
      const reports = (await listComments(ticket.id)).filter((c) => c.kind === "report");
      expect(reports.some((c) => c.body.includes("no changes: work stage produced no diff") && c.body.includes("REPORT: changed x"))).toBe(true);
      expect(await hasCommitsToPromote(workdir, ticket.id)).toBe(false);
    });
  });

  it("an EXPORT-TO run that writes only .forge/out still reaches review", async () => {
    const exportTarget = mkdtempSync(join(tmpdir(), "forge-runs-export-"));
    try {
      const { actorId, ticket } = await seedTicket("EXPORT-TO no commit");
      const t = await getTicket(ticket.id);
      await updateTicket(actorId, ticket.id, t.version, { body: `spec\nEXPORT-TO: ${exportTarget}` });

      process.env.FAKE_WRITE_PATH = ".forge/out/x.txt";
      setScript("plan,work,review-pass", true);
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(runId);

      const chunk = getRunOutput(runId, 0)?.chunk ?? "";
      expect(chunk).toContain("=== FORGE review");
      const persisted = await waitForPersistedRun(runId);
      expect(persisted.cause).not.toBe("no_changes");
    } finally {
      rmSync(exportTarget, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });

  it("a second plan is told which files the branch already changes", async () => {
    const { actorId, ticket } = await seedTicket("Second plan names branch files");
    await ensureSandbox(workdir, ticket.id);
    writeFileSync(join(sandboxRoot, ticket.id, "result.txt"), "first pass");
    await forgeCommit(ticket.id, "first work");

    setScript("echo-prompt");
    const withBranch = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(withBranch.runId);
    const chunk = getRunOutput(withBranch.runId, 0)?.chunk ?? "";
    expect(chunk).toContain("result.txt");
    expect(chunk).toContain("must list each of them that stays");

    const { actorId: actor2, ticket: fresh } = await seedTicket("Plan on a clean branch");
    await ensureSandbox(workdir, fresh.id);
    setScript("echo-prompt");
    const clean = await startPipeline(actor2, relayConfig(), {
      ticketId: fresh.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(clean.runId);
    expect(getRunOutput(clean.runId, 0)?.chunk ?? "").not.toContain("already changes");
  });

  // Seeds a planned ticket whose sandbox branch already holds one unreviewed commit (result.txt).
  async function seedReworkBranch(title: string) {
    const { actorId, ticket } = await seedTicket(title);
    await ensureSandbox(workdir, ticket.id);
    writeFileSync(join(sandboxRoot, ticket.id, "result.txt"), "first pass");
    await forgeCommit(ticket.id, "first work");
    const t = await getTicket(ticket.id);
    await addComment(actorId, ticket.id, "The plan\nFiles: result.txt", "plan");
    await updateTicket(actorId, ticket.id, t.version, { status: "planned" });
    return { actorId, ticket };
  }

  it("rework on a branch with an unreviewed commit and an empty work stage reaches review", async () => {
    const { actorId, ticket } = await seedReworkBranch("Rework unreviewed commit");

    setScript("work,review-pass");
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const chunk = getRunOutput(runId, 0)?.chunk ?? "";
    expect(chunk).toContain("=== FORGE work made no new change; reviewing the existing branch work ===");
    expect(chunk).toContain("=== FORGE review");
    expect((await waitForPersistedRun(runId)).cause).not.toBe("no_changes");
  });

  it("rework on a branch whose HEAD already has a later admin PASS settles no_changes", async () => {
    const { actorId, ticket } = await seedReworkBranch("Rework already passed");
    await addComment(actorId, ticket.id, "ok\nVERDICT: PASS", "review");

    setScript("work,review-pass");
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    expect(getRunOutput(runId, 0)?.status).toBe("failed");
    const chunk = getRunOutput(runId, 0)?.chunk ?? "";
    expect(chunk).not.toContain("=== FORGE review");
    expect(chunk).not.toContain("reviewing the existing branch work");
    expect((await waitForPersistedRun(runId)).cause).toBe("no_changes");
  });

  it("rework where the latest admin PASS predates the HEAD commit reaches review", async () => {
    const { actorId, ticket } = await seedReworkBranch("Rework stale pass");
    // PASS first, then a commit whose committer date is an hour ahead: the PASS is older than HEAD.
    await addComment(actorId, ticket.id, "ok\nVERDICT: PASS", "review");
    writeFileSync(join(sandboxRoot, ticket.id, "result.txt"), "second pass");
    const sbx = join(sandboxRoot, ticket.id);
    execFileSync("git", ["add", "-A"], { cwd: sbx });
    execFileSync("git", ["-c", "user.email=forge@vibeops.local", "-c", "user.name=VibeOps Forge",
      "commit", "-m", "second work"], {
      cwd: sbx,
      env: { ...process.env, GIT_COMMITTER_DATE: `${Math.floor(Date.now() / 1000) + 3600} +0000` },
    });

    setScript("work,review-pass");
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const chunk = getRunOutput(runId, 0)?.chunk ?? "";
    expect(chunk).toContain("=== FORGE review");
    expect((await waitForPersistedRun(runId)).cause).not.toBe("no_changes");
  });
});

describe("empty agent output", () => {
  it("an empty plan fails the run and leaves the ticket open with no plan saved", async () => {
    const { actorId, ticket } = await seedTicket("Empty plan");
    setScript("empty");
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    expect(getRunOutput(runId, 0)?.status).toBe("failed");
    expect((await getTicket(ticket.id)).status).toBe("open");
    expect((await listComments(ticket.id)).filter((c) => c.kind === "plan")).toHaveLength(0);
  });

  it("a planned ticket with no saved plan is planned again instead of reusing nothing", async () => {
    const { actorId, ticket } = await seedTicket("No saved plan");
    await updateTicket(actorId, ticket.id, ticket.version, { status: "planned" });
    setScript("plan,work,review-pass", true);
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    expect(getRunOutput(runId, 0)?.status).toBe("passed");
    const plans = (await listComments(ticket.id)).filter((c) => c.kind === "plan");
    expect(plans).toHaveLength(1);
    expect(plans[0].body.trim().length).toBeGreaterThan(0);
  });

  it("an empty review settles failed (reviewer unreachable), not rejected", async () => {
    const { actorId, ticket } = await seedTicket("Empty review");
    setScript("plan,work,empty", true);
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    expect(getRunOutput(runId, 0)?.status).toBe("failed");
  });
});

describe("gate directives in planner output", () => {
  it("are not seeded into the ticket spec", async () => {
    const { actorId, ticket } = await seedTicket("Directive in plan");
    setScript("plan-directive,work,review-pass", true);
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);
    const fresh = await getTicket(ticket.id);
    expect(fresh.body).toContain("do the thing");
    expect(fresh.body).not.toMatch(/GATE-OVERRIDE|ALLOW-FILES/);
    const plan = (await listComments(ticket.id)).find((c) => c.kind === "plan");
    expect(plan?.body).toContain("GATE-OVERRIDE: all"); // the plan comment is the verbatim record
  });
});

describe("plan comments from member keys", () => {
  it("are ignored: the admin plan stays the declared file set for the gate", async () => {
    const { actorId, ticket } = await seedTicket("Member plan comment");
    setScript("plan,work,review-fail", true);
    const first = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(first.runId);
    expect((await getTicket(ticket.id)).status).toBe("planned");

    const { actor: member } = await createActor({ name: uniq("member-planner"), kind: "agent" });
    await addComment(member.id, ticket.id, "1. do the thing\nFiles: forge-made.txt, stray-file.txt", "plan");

    writeFileSync(counterFile, "0");
    setScript("work,review-pass", true);
    process.env.FAKE_WRITE_STRAY = "1";
    try {
      const second = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(second.runId);
      expect(getRunOutput(second.runId, 0)?.status).toBe("rejected");
      const review = [...(await listComments(ticket.id))].reverse().find((c) => c.kind === "review");
      expect(review?.body).toContain("File(s) outside the plan-declared set: stray-file.txt");
    } finally {
      delete process.env.FAKE_WRITE_STRAY;
    }
  });
});

describe("forge evidence and EXPORT-TO end to end", () => {
  it("operator evidence e2e: copies files, lists in plan/work/review prompts, and refuses forbidden paths", async () => {
    const qa = mkdtempSync(join(tmpdir(), "forge-qa-"));
    const forbidden = join(vibeopsHome(), ".vibeops", "config.json");
    try {
      writeFileSync(join(qa, "confirmed.txt"), "confirmed steps\n");
      writeFileSync(join(qa, "qa-result.json"), '{"status":"failed"}\n');

      const { actor } = await createActor({ name: uniq("forge-admin"), kind: "human", role: "admin" });
      const project = await createProject({ key: uniq("forge-proj"), name: "Forge" });
      const ticket = await createTicket(actor.id, {
        projectId: project.id,
        title: "Operator Evidence E2E",
        body: `spec\nEVIDENCE: ${qa}\nEVIDENCE: ${forbidden}`,
      });

      process.env.FAKE_WRITE_PATH = "forge-made.txt";
      setScript("plan,echo-prompt");

      const cfg = relayConfig();
      cfg.agents.fake.skillAllowlist = ["none"];
      const { runId } = await startPipeline(actor.id, cfg, {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(runId);
      await waitForPersistedRun(runId);

      const output = getRunOutput(runId, 0);
      const chunk = output?.chunk ?? "";

      const prefix = `.forge/operator-evidence/1-${basename(qa)}`;
      expect(chunk).toContain(`${prefix}/confirmed.txt`);
      expect(chunk).toContain(`${prefix}/qa-result.json`);
      expect(chunk).toContain("before changing code");
      expect(chunk).toContain("when judging the acceptance criteria");
      expect(chunk).toContain(`forge: EVIDENCE refused: ${forbidden}`);
      expect(chunk).toContain("forge: operator evidence: 2 file(s) copied");

      const comments = await listComments(ticket.id);
      expect(comments.find((c) => c.body.includes("reviewer changed files"))).toBeUndefined();
      expect(comments.find((c) => c.body.includes("planner changed files"))).toBeUndefined();
    } finally {
      rmSync(qa, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });

  it("evidence end to end: copies evidence, lists in review prompt, and does not trip stray check", async () => {
    const exportTarget = mkdtempSync(join(tmpdir(), "forge-runs-export-"));
    const reviewLsFile = join(tmpdir(), `forge-review-ls-${Date.now()}.txt`);
    try {
      const { actor } = await createActor({ name: uniq("forge-admin"), kind: "human", role: "admin" });
      const project = await createProject({ key: uniq("forge-proj"), name: "Forge" });
      const ticket = await createTicket(actor.id, {
        projectId: project.id,
        title: "Evidence E2E",
        body: `human spec\nEXPORT-TO: ${exportTarget}`,
      });

      const sbx = await ensureSandbox(workdir, ticket.id);
      mkdirSync(join(sbx, ".forge", "out"), { recursive: true });
      writeFileSync(join(sbx, ".forge", "out", "post.txt"), "post\n");

      process.env.FAKE_WRITE_PATH = ".forge/evidence/shot.png";
      process.env.FAKE_REVIEW_LS = reviewLsFile;
      setScript("plan,echo-prompt");

      const { runId } = await startPipeline(actor.id, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(runId);

      await waitForPersistedRun(runId);
      const comments = await listComments(ticket.id);
      const bouncedComment = comments.find((c) => c.body.includes("reviewer changed files"));
      expect(bouncedComment).toBeUndefined();

      const output = getRunOutput(runId, 0);
      const chunk = output?.chunk ?? "";
      expect(chunk).toContain("Evidence images, open each with Read: .forge/evidence/shot.png");
      expect(chunk).toContain("EXPORT OUTPUTS");
      expect(chunk).toContain(".forge/out/");

      expect(existsSync(reviewLsFile)).toBe(true);
      expect(readFileSync(reviewLsFile, "utf-8").trim()).toBe("shot.png");
    } finally {
      rmSync(exportTarget, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      try { rmSync(reviewLsFile, { force: true }); } catch {}
    }
  });

  it("ticket without EXPORT-TO: work prompt does not contain .forge/out/", async () => {
    const { actorId, ticket } = await seedTicket("No export ticket");
    await updateTicket(actorId, ticket.id, ticket.version, { body: "human spec without export" });
    setScript("plan,echo-prompt");

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const output = getRunOutput(runId, 0);
    const chunk = output?.chunk ?? "";
    expect(chunk).not.toContain(".forge/out/");
  });
});

describe("sandbox disk guard", () => {
  const MB = 1024 * 1024;

  describe("resolveMinFreeBytes", () => {
    it("defaults to 2048 MB", () => {
      expect(resolveMinFreeBytes(null)).toBe(2048 * MB);
      expect(resolveMinFreeBytes("abc")).toBe(2048 * MB);
      expect(resolveMinFreeBytes("0")).toBe(2048 * MB);
      expect(resolveMinFreeBytes("-5")).toBe(2048 * MB);
    });

    it("parses valid numeric setting", () => {
      expect(resolveMinFreeBytes("100")).toBe(100 * MB);
    });
  });

  it("startPipeline refuses with ConflictError and creates no run when the sandbox volume is low", async () => {
    const { actorId, ticket } = await seedTicket("Disk full start");
    diskSpaceReader.read = () => ({ freeBytes: 100 * MB, totalBytes: 1000 * MB });
    await expect(startPipeline(actorId, relayConfig(), { ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake" })).rejects.toThrow(ConflictError);
    await expect(startPipeline(actorId, relayConfig(), { ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake" })).rejects.toThrow(/disk full/);
    const rows = await db.select().from(forgeRuns).where(eq(forgeRuns.ticketId, ticket.id));
    expect(rows.length).toBe(0);
    expect((await getTicket(ticket.id)).status).toBe("open");
  });

  it("DiskFullError mid-pipeline settles failed with cause disk_full and is not resumable", async () => {
    const { actorId, ticket } = await seedTicket("Disk full mid");
    setScript("plan,work,review-pass", true);
    let calls = 0;
    diskSpaceReader.read = () => ({ freeBytes: ++calls === 1 ? 1e12 : 100 * MB, totalBytes: 2e12 });
    const { runId } = await startPipeline(actorId, relayConfig(), { ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake" });
    await awaitRun(runId);
    const row = await waitForPersistedRun(runId);
    expect(row.status).toBe("failed");
    expect(row.cause).toBe("disk_full");
    expect(row.causeDetail).toMatch(/disk full/);
    const [item] = await listInterruptedRuns(relayConfig(), ticket.id);
    expect(item.resumable).toBe(false);
    expect(item.resumeMode).toBe(null);
    expect(item.reason).toBe("disk full on the sandbox volume; free space, then start again");
    expect(sandboxExists(ticket.id)).toBe(false);
  });
});

describe("missing planned files retry", () => {
  let cwdOut: string, promptOut: string;
  beforeEach(() => {
    cwdOut = join(counterDir, "cwd.txt");
    promptOut = join(counterDir, "prompt.txt");
    process.env.FAKE_CWD_OUT = cwdOut;
    process.env.FAKE_PROMPT_OUT = promptOut;
  });
  afterEach(() => {
    delete process.env.FAKE_CWD_OUT;
    delete process.env.FAKE_PROMPT_OUT;
  });
  const modes = () => readFileSync(cwdOut, "utf-8").trim().split("\n").map((l) => l.split("\t")[0]);

  it("retries once before review when the first pass skips a planned file", async () => {
    const { actorId, ticket } = await seedTicket("Missing planned file");
    setScript("plan-files,work,work,review-pass", true);
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);
    const chunk = getRunOutput(runId, 0)?.chunk ?? "";
    expect(chunk).toContain("forge: planned file(s) not changed: tests/missing.test.ts; running one local retry before review");
    expect(modes().filter((m) => m === "work")).toHaveLength(2);
    // FAKE_PROMPT_OUT keeps the last work prompt = the retry prompt
    expect(readFileSync(promptOut, "utf-8")).toContain("your diff does not change them: tests/missing.test.ts");
    expect(chunk.indexOf("planned file(s) not changed")).toBeLessThan(chunk.indexOf("=== FORGE review"));
    expect(modes()).toContain("review-pass");
  });

  it("the second pass for missing files knows the report of the first one", async () => {
    const { actorId, ticket } = await seedTicket("Second pass knows first report");
    setScript("plan-files,work,work,review-pass", true);
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);
    const retryPrompt = readFileSync(promptOut, "utf-8");
    expect(retryPrompt).toMatch(/<UNTRUSTED label="first-pass-report">[\s\S]*REPORT: changed x[\s\S]*<\/UNTRUSTED>/);
    expect(retryPrompt).toContain("A file may stay unchanged when the report of the first pass gives a reason for that or when a rule of the ticket forbids the change");
    expect(retryPrompt).toContain("Never undo what the first pass took back on purpose.");
  });

  it("the reviewer and the ticket also get the report of the second pass", async () => {
    const { actorId, ticket } = await seedTicket("Report of the second pass");
    process.env.FAKE_PROMPT_MODE = "review-pass";
    try {
      setScript("plan-files,work,work,review-pass", true);
      const { runId } = await startPipeline(actorId, relayConfig(), { ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake" });
      await awaitRun(runId);
      const both = /REPORT: changed x[\s\S]*the worker ran once more \(missing-files\) and reports:\][\s\S]*REPORT: changed x/;
      expect(readFileSync(promptOut, "utf-8")).toMatch(both);
      expect((await listComments(ticket.id)).find((c) => c.kind === "report")?.body).toMatch(both);
    } finally {
      delete process.env.FAKE_PROMPT_MODE;
    }
  });

  it("no retry when every planned file changed", async () => {
    const { actorId, ticket } = await seedTicket("All planned files changed");
    setScript("plan-files-ok,work,review-pass", true);
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);
    expect(getRunOutput(runId, 0)?.chunk ?? "").not.toContain("planned file(s) not changed");
    expect(modes().filter((m) => m === "work")).toHaveLength(1);
    expect(modes()).toContain("review-pass");
  });
});

describe("outside files retry", () => {
  let cwdOut: string, promptOut: string;
  beforeEach(() => {
    cwdOut = join(counterDir, "cwd.txt");
    promptOut = join(counterDir, "prompt.txt");
    process.env.FAKE_CWD_OUT = cwdOut;
    process.env.FAKE_PROMPT_OUT = promptOut;
  });
  afterEach(() => {
    delete process.env.FAKE_CWD_OUT;
    delete process.env.FAKE_PROMPT_OUT;
    delete process.env.FAKE_OUTSIDE;
  });
  const modes = () => readFileSync(cwdOut, "utf-8").trim().split("\n").map((l) => l.split("\t")[0]);

  it("all taken back: reaches review with two work calls", async () => {
    const { actorId, ticket } = await seedTicket("Outside file reverted");
    process.env.FAKE_OUTSIDE = "revert";
    setScript("plan-files-ok,work,work,review-pass", true);
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);
    const chunk = getRunOutput(runId, 0)?.chunk ?? "";
    expect(chunk).toContain("forge: file(s) outside the plan: outside-extra.txt; running one local retry before review");
    expect(modes().filter((m) => m === "work")).toHaveLength(2);
    expect(readFileSync(promptOut, "utf-8")).toContain("outside-extra.txt");
    expect(readFileSync(promptOut, "utf-8")).toContain("NEEDS-FILE:");
    expect(modes()).toContain("review-pass");
    expect(getRunOutput(runId, 0)?.status).toBe("passed");
  });

  // A file with a reason now goes to the reviewer; the stops are in forge-asked-files.test.ts.
  it("NEEDS-FILE: a file with a reason reaches review and the reviewer decides", async () => {
    const { actorId, ticket } = await seedTicket("Outside file needed");
    process.env.FAKE_OUTSIDE = "need";
    setScript("plan-files-ok,work,work,review-pass", true);
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);
    expect(getRunOutput(runId, 0)?.status).toBe("passed");
    expect(modes().filter((m) => m === "work")).toHaveLength(2);
    expect(modes()).toContain("review-pass");
  });

  it("still there without a line: review gate blocks as today", async () => {
    const { actorId, ticket } = await seedTicket("Outside file kept");
    process.env.FAKE_OUTSIDE = "keep";
    setScript("plan-files-ok,work,work,review-pass", true);
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);
    expect(modes().filter((m) => m === "work")).toHaveLength(2);
    expect(modes()).toContain("review-pass");
    expect(getRunOutput(runId, 0)?.status).toBe("rejected");
    const review = [...(await listComments(ticket.id))].reverse().find((c) => c.kind === "review");
    expect(review?.body).toContain("File(s) outside the plan-declared set: outside-extra.txt");
  });

  it("no outside files: makes one work call and no retry log", async () => {
    const { actorId, ticket } = await seedTicket("No outside files");
    setScript("plan-files-ok,work,review-pass", true);
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);
    expect(modes().filter((m) => m === "work")).toHaveLength(1);
    expect(getRunOutput(runId, 0)?.chunk ?? "").not.toContain("outside the plan");
    expect(modes()).toContain("review-pass");
  });
});

describe("protected paths named in the plan", () => {
  let cwdOut: string;
  beforeEach(() => {
    cwdOut = join(counterDir, "cwd.txt");
    process.env.FAKE_CWD_OUT = cwdOut;
  });
  afterEach(() => {
    delete process.env.FAKE_PROMPT_OUT;
    delete process.env.FAKE_PROMPT_MODE;
    delete process.env.FAKE_CWD_OUT;
  });
  const modes = () => readFileSync(cwdOut, "utf-8").trim().split("\n").map((l) => l.split("\t")[0]);

  it("bounces before the work stage when the plan names a protected path", async () => {
    const { actorId, ticket } = await seedTicket("Protected path in plan");
    setScript("plan-protected,work,review-pass", true);
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    const persisted = await waitForPersistedRun(runId);
    expect(persisted.status).toBe("failed");
    expect(persisted.cause).toBe("protected_paths");
    expect(persisted.causeDetail).toContain("package.json");
    expect(modes()).not.toContain("work");
    const report = [...(await listComments(ticket.id))].reverse().find((c) => c.kind === "report");
    expect(report?.body).toContain("ALLOW-PROTECTED: package.json");
  });

  it("bounces at plan time with cause no_acceptance_test when plan has no ACCEPTANCE-TEST line", async () => {
    const { actorId, ticket } = await seedTicket("No acceptance test in plan");
    setScript("plan-no-acceptance,plan-no-acceptance,work,review-pass", true);
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    const persisted = await waitForPersistedRun(runId);
    expect(persisted.status).toBe("failed");
    expect(persisted.cause).toBe("no_acceptance_test");
    expect(modes()).not.toContain("work");
    const comments = await listComments(ticket.id);
    expect(comments.filter((c) => c.kind === "plan")).toHaveLength(0);
    expect((await getTicket(ticket.id)).status).toBe("open");
  });

  it("an invalid acceptance line gets one correction round", async () => {
    const { actorId, ticket } = await seedTicket("Invalid acceptance line");
    setScript("plan-bad-acceptance,plan-files-ok,work,review-pass", true);
    const promptOut = join(counterDir, "plan-prompt.txt");
    process.env.FAKE_PROMPT_OUT = promptOut;
    process.env.FAKE_PROMPT_MODE = "plan-files-ok";
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    const persisted = await waitForPersistedRun(runId);
    expect(persisted.cause).not.toBe("no_acceptance_test");
    expect(modes().slice(0, 3)).toEqual(["plan-bad-acceptance", "plan-files-ok", "work"]);
    expect(modes()).toContain("review-pass");
    const planComments = (await listComments(ticket.id)).filter((c) => c.kind === "plan");
    expect(planComments).toHaveLength(1);
    expect(planComments[0].body).not.toContain("it's");
    // The second planner gets the rejected plan, so it corrects one line and does not plan again.
    expect(readFileSync(promptOut, "utf-8")).toContain("ACCEPTANCE-TEST: tests/a.test.ts::it's broken");
  });

  it("the acceptance line of the ticket saves the correction round", async () => {
    const { actorId, ticket } = await seedTicket("Ticket acceptance line");
    await updateTicket(actorId, ticket.id, ticket.version, { body: "spec\nACCEPTANCE-TEST: none (only a test is added)" });
    setScript("plan-no-acceptance,work,review-pass", true);
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    const persisted = await waitForPersistedRun(runId);
    expect(persisted.status).toBe("passed");
    expect(modes().slice(0, 2)).toEqual(["plan-no-acceptance", "work"]);
    const planComments = (await listComments(ticket.id)).filter((c) => c.kind === "plan");
    expect(planComments[0].body).toContain("ACCEPTANCE-TEST: none (only a test is added)");
  });

  it("a second invalid acceptance line fails the run", async () => {
    const { actorId, ticket } = await seedTicket("Second invalid acceptance line");
    setScript("plan-bad-acceptance,plan-bad-acceptance,work,review-pass", true);
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    const persisted = await waitForPersistedRun(runId);
    expect(persisted.status).toBe("failed");
    expect(persisted.cause).toBe("no_acceptance_test");
    expect(modes().filter((m) => m.startsWith("plan"))).toHaveLength(2);
    expect(modes()).not.toContain("work");
    expect((await listComments(ticket.id)).filter((c) => c.kind === "plan")).toHaveLength(0);
  });

  it("rejects with cause acceptance_test when the acceptance test passes on base", async () => {
    const { actorId, ticket } = await seedTicket("Acceptance test passes on base");
    await addComment(
      actorId,
      ticket.id,
      "1. do the thing\nTouches: forge-made.txt\nACCEPTANCE-TEST: tests/a.test.ts::does the thing",
      "plan",
    );
    await updateTicket(actorId, ticket.id, ticket.version, { status: "planned" });
    const spy = vi.spyOn(acceptanceMod, "runAcceptanceTest").mockResolvedValue({
      command: "npx vitest run",
      code: 0,
      tail: "",
      timedOut: false,
    });
    setScript("work,work,review-pass", true);

    try {
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      const persisted = await waitForPersistedRun(runId);

      expect(persisted.status).toBe("rejected");
      expect(persisted.cause).toBe("acceptance_test");
      expect(modes()).toEqual(["work", "work"]);
      const reviewComments = (await listComments(ticket.id)).filter((c) => c.kind === "review");
      expect(reviewComments).toHaveLength(1);
      expect(reviewComments[0].body).toMatch(/VERDICT: FAIL$/);
    } finally {
      spy.mockRestore();
    }
  });

  it("acceptance test passing on base triggers one repair and passes when fixed", async () => {
    const { actorId, ticket } = await seedTicket("Acceptance repair fixes the test");
    await addComment(actorId, ticket.id, "1. do the thing\nTouches: forge-made.txt\nACCEPTANCE-TEST: tests/a.test.ts::does the thing", "plan");
    await updateTicket(actorId, ticket.id, ticket.version, { status: "planned" });
    const spy = vi.spyOn(acceptanceMod, "runAcceptanceTest")
      .mockResolvedValueOnce({ command: "npx vitest run", code: 0, tail: "", timedOut: false })
      .mockResolvedValueOnce({ command: "npx vitest run", code: 0, tail: "", timedOut: false })
      .mockResolvedValueOnce({ command: "npx vitest run", code: 1, tail: "", timedOut: false })
      .mockResolvedValueOnce({ command: "npx vitest run", code: 0, tail: "", timedOut: false });
    setScript("work,echo-prompt,review-pass", true);

    try {
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      const persisted = await waitForPersistedRun(runId);
      expect(persisted.status).toBe("passed");
      expect(modes()).toEqual(["work", "echo-prompt", "review-pass"]);
      expect(getRunOutput(runId, 0)?.chunk ?? "").toContain("does not prove the change");
      const reports = (await listComments(ticket.id)).filter((c) => c.kind === "report").map((c) => c.body.includes("the worker ran once more (acceptance)"));
      expect(reports).toEqual([false, true]);
    } finally {
      spy.mockRestore();
    }
  });

  it("base red (no report) and branch green reaches review with both results in CHECKS", async () => {
    const { actorId, ticket } = await seedTicket("Acceptance base red branch green");
    await addComment(actorId, ticket.id, "1. do the thing\nTouches: forge-made.txt\nACCEPTANCE-TEST: tests/a.test.ts::does the thing", "plan");
    await updateTicket(actorId, ticket.id, ticket.version, { status: "planned" });
    const spy = vi.spyOn(acceptanceMod, "runAcceptanceTest")
      .mockRejectedValueOnce(new acceptanceMod.AcceptanceReportMissing())
      .mockResolvedValueOnce({ command: "npx vitest run", code: 0, tail: "", timedOut: false });
    setScript("work,echo-prompt", true);

    try {
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(runId);

      const chunk = getRunOutput(runId, 0)?.chunk ?? "";
      expect(chunk).toContain("PROMPT:");
      expect(chunk).toContain("CHECKS (project check commands");
      expect(chunk).toContain("base: exit 1");
      expect(chunk).toContain("branch: exit 0");
      const persisted = await waitForPersistedRun(runId);
      expect(persisted.cause).not.toBe("acceptance_test");
      expect(persisted.cause).not.toBe("acceptance_timeout");
    } finally {
      spy.mockRestore();
    }
  });

  it("branch fails gives cause acceptance_test", async () => {
    const { actorId, ticket } = await seedTicket("Acceptance branch fails");
    await addComment(actorId, ticket.id, "1. do the thing\nTouches: forge-made.txt\nACCEPTANCE-TEST: tests/a.test.ts::does the thing", "plan");
    await updateTicket(actorId, ticket.id, ticket.version, { status: "planned" });
    const spy = vi.spyOn(acceptanceMod, "runAcceptanceTest")
      .mockResolvedValueOnce({ command: "npx vitest run", code: 1, tail: "", timedOut: false })
      .mockResolvedValueOnce({ command: "npx vitest run", code: 1, tail: "boom", timedOut: false })
      .mockResolvedValueOnce({ command: "npx vitest run", code: 1, tail: "", timedOut: false })
      .mockResolvedValueOnce({ command: "npx vitest run", code: 1, tail: "boom", timedOut: false });
    setScript("work,work,review-pass", true);

    try {
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      const persisted = await waitForPersistedRun(runId);
      expect(persisted.status).toBe("rejected");
      expect(persisted.cause).toBe("acceptance_test");
      expect(modes()).toEqual(["work", "work"]);
      const reviewComments = (await listComments(ticket.id)).filter((c) => c.kind === "review");
      expect(reviewComments).toHaveLength(1);
      expect(reviewComments[0].body).toMatch(/VERDICT: FAIL$/);
    } finally {
      spy.mockRestore();
    }
  });

  it("branch timeout gives cause acceptance_timeout without a review round", async () => {
    const { actorId, ticket } = await seedTicket("Acceptance branch times out");
    await addComment(actorId, ticket.id, "1. do the thing\nTouches: forge-made.txt\nACCEPTANCE-TEST: tests/a.test.ts::does the thing", "plan");
    await updateTicket(actorId, ticket.id, ticket.version, { status: "planned" });
    const spy = vi.spyOn(acceptanceMod, "runAcceptanceTest")
      .mockResolvedValueOnce({ command: "npx vitest run", code: 1, tail: "", timedOut: false })
      .mockResolvedValueOnce({ command: "npx vitest run", code: 124, tail: "[forge: check timed out after 300s]", timedOut: true });
    setScript("work,review-pass", true);

    try {
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      const persisted = await waitForPersistedRun(runId);
      expect(persisted.status).toBe("rejected");
      expect(persisted.cause).toBe("acceptance_timeout");
      expect(persisted.causeDetail).toBe("acceptance test timed out on the work branch");
      expect(modes()).toEqual(["work"]);
      const reviewComments = (await listComments(ticket.id)).filter((c) => c.kind === "review");
      expect(reviewComments).toHaveLength(1);
      expect(reviewComments[0].body).toMatch(/VERDICT: FAIL$/);
    } finally {
      spy.mockRestore();
    }
  });

  it("environment outcome gives cause environment, no rejected status and no review round", async () => {
    const { actorId, ticket } = await seedTicket("Acceptance database crash");
    await addComment(actorId, ticket.id, "1. do the thing\nTouches: forge-made.txt\nACCEPTANCE-TEST: tests/a.test.ts::does the thing", "plan");
    await updateTicket(actorId, ticket.id, ticket.version, { status: "planned" });
    const spy = vi.spyOn(acceptanceMod, "runAcceptanceTest").mockResolvedValue({
      command: "npx vitest run",
      code: 1,
      tail: "RuntimeError: Aborted(). Build with -sASSERTIONS for more info.",
      timedOut: false,
    });
    setScript("work,review-pass", true);

    try {
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      const persisted = await waitForPersistedRun(runId);
      expect(persisted.status).toBe("failed");
      expect(persisted.cause).toBe("environment");
      expect(modes()).toEqual(["work"]);
      expect((await getTicket(ticket.id)).status).toBe("planned");
      const comments = await listComments(ticket.id);
      expect(comments.filter((c) => c.kind === "review")).toHaveLength(0);
      expect(comments.at(-1)?.body).toContain("environment failure - not a code failure; fix the sandbox, then Resume");
      const [item] = await listInterruptedRuns(relayConfig(), ticket.id);
      expect(item).toMatchObject({ runId, resumable: true, resumeMode: "review", hasCommits: true });
    } finally {
      spy.mockRestore();
    }
  });

  const crash = { command: "npx vitest run", code: 1, tail: "RuntimeError: Aborted(). Build with -sASSERTIONS for more info.", timedOut: false };
  const red = { command: "npx vitest run", code: 1, tail: "boom", timedOut: false };
  const green = { command: "npx vitest run", code: 0, tail: "", timedOut: false };
  const picks = { planAgent: "fake", workAgent: "fake", reviewAgent: "fake" };

  async function endedInEnvironment(title: string) {
    const seeded = await seedTicket(title);
    await addComment(seeded.actorId, seeded.ticket.id, "1. do the thing\nTouches: forge-made.txt\nACCEPTANCE-TEST: tests/a.test.ts::does the thing", "plan");
    await updateTicket(seeded.actorId, seeded.ticket.id, seeded.ticket.version, { status: "planned" });
    const spy = vi.spyOn(acceptanceMod, "runAcceptanceTest").mockResolvedValue(crash);
    setScript("work,review-pass", true);
    const { runId } = await startPipeline(seeded.actorId, relayConfig(), { ticketId: seeded.ticket.id, ...picks });
    expect((await waitForPersistedRun(runId)).cause).toBe("environment");
    spy.mockReset();
    return { ...seeded, spy };
  }

  it("resume to review runs the acceptance test", async () => {
    const { actorId, ticket, spy } = await endedInEnvironment("Acceptance resume rejects");
    spy.mockResolvedValueOnce(red).mockResolvedValueOnce(red);
    const agentCalls = modes().length;
    setScript("review-pass", true);

    try {
      const [item] = await listInterruptedRuns(relayConfig(), ticket.id);
      expect(item.reason).toContain("the sandbox branch has commits");
      expect(item.reason).toContain("runs the acceptance test and the review again");
      const { runId } = await startPipeline(actorId, relayConfig(), { ticketId: ticket.id, ...picks, resumeStage: "review" });
      const persisted = await waitForPersistedRun(runId);
      expect(persisted.status).toBe("rejected");
      expect(persisted.cause).toBe("acceptance_test");
      expect(spy).toHaveBeenCalledTimes(2);
      expect(modes()).toHaveLength(agentCalls);
    } finally {
      spy.mockRestore();
    }
  });

  it("resume after an environment failure passes the acceptance text to the reviewer", async () => {
    const { actorId, ticket, spy } = await endedInEnvironment("Acceptance resume passes");
    spy.mockResolvedValueOnce(red).mockResolvedValueOnce(green);
    setScript("echo-prompt", true);
    writeFileSync(join(sandboxPath(ticket.id), "left-over.txt"), "x\n");

    try {
      const { runId } = await startPipeline(actorId, relayConfig(), { ticketId: ticket.id, ...picks, resumeStage: "review" });
      await awaitRun(runId);
      const chunk = getRunOutput(runId, 0)?.chunk ?? "";
      const prompt = chunk.slice(chunk.indexOf("PROMPT:"));
      expect(prompt).toContain("ACCEPTANCE-TEST: tests/a.test.ts::does the thing\nbase: exit 1 (red expected)\nbranch: exit 0");
      expect(prompt).not.toContain("forge: environment failure");
      expect(chunk).toContain("forge: committed before the acceptance test: left-over.txt\n");
    } finally {
      spy.mockRestore();
    }
  });

  it("resume to review hands the reviewer the newest worker failure, not an older report", async () => {
    const { actorId, ticket, spy } = await endedInEnvironment("Acceptance resume worker failure");
    await addComment(actorId, ticket.id, "forge: worker failed\n\nnewest-worker-output", "report");
    await addComment(actorId, ticket.id, "forge: environment failure: later\n\nenvironment-bounce-output", "report");
    spy.mockResolvedValueOnce(red).mockResolvedValueOnce(green);
    setScript("echo-prompt", true);

    try {
      const { runId } = await startPipeline(actorId, relayConfig(), { ticketId: ticket.id, ...picks, resumeStage: "review" });
      await awaitRun(runId);
      const chunk = getRunOutput(runId, 0)?.chunk ?? "";
      const prompt = chunk.slice(chunk.indexOf("PROMPT:"));
      expect(prompt).toContain("newest-worker-output");
      expect(prompt).not.toContain("environment-bounce-output");
    } finally {
      spy.mockRestore();
    }
  });

  it("a stop during the acceptance test on resume settles stopped without a review round", async () => {
    const { actorId, ticket, spy } = await endedInEnvironment("Acceptance resume stopped");
    let runId = "";
    spy.mockImplementation(async () => {
      await stopRun(runId);
      throw new Error("runner exited with code 143");
    });
    const agentCalls = modes().length;
    setScript("review-pass", true);

    try {
      ({ runId } = await startPipeline(actorId, relayConfig(), { ticketId: ticket.id, ...picks, resumeStage: "review" }));
      expect((await waitForPersistedRun(runId)).status).toBe("stopped");
      expect(modes()).toHaveLength(agentCalls);
      expect(getRunOutput(runId, 0)?.chunk).not.toContain("=== FORGE review");
    } finally {
      spy.mockRestore();
    }
  });

  it("resume repairs a cut-off base run and tests on the current base, then sets review", async () => {
    const { actorId, ticket, spy } = await endedInEnvironment("Acceptance resume sandbox");
    const sbx = join(sandboxRoot, ticket.id);
    rmSync(join(sbx, "forge-made.txt"));
    mkdirSync(join(sbx, ".forge", "tmp"), { recursive: true });
    writeFileSync(join(sbx, ".forge", "tmp", "base-source.json"), JSON.stringify(["forge-made.txt"]));
    writeFileSync(join(workdir, "base-fix.txt"), "fix\n");
    execFileSync("git", ["add", "base-fix.txt"], { cwd: workdir });
    execFileSync("git", ["commit", "-m", "base fix"], { cwd: workdir });
    const seen: boolean[] = [];
    spy.mockImplementation(async (cwd) => {
      seen.push(existsSync(join(cwd, "base-fix.txt")));
      return seen.length === 1 ? red : green;
    });
    setScript("review-pass", false);

    try {
      const { runId } = await startPipeline(actorId, relayConfig(), { ticketId: ticket.id, ...picks, resumeStage: "review" });
      await awaitRun(runId);
      expect(seen).toEqual([true, true]);
      expect((await getTicket(ticket.id)).status).toBe("review");
      expect(existsSync(join(sbx, "forge-made.txt"))).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it("the base run does not lose an uncommitted edit", async () => {
    const { actorId, ticket, spy } = await endedInEnvironment("Acceptance uncommitted edit");
    const file = join(sandboxRoot, ticket.id, "forge-made.txt");
    writeFileSync(file, "uncommitted edit\n");
    spy.mockResolvedValueOnce(red).mockResolvedValueOnce(green);
    setScript("review-pass", false);

    try {
      const { runId } = await startPipeline(actorId, relayConfig(), { ticketId: ticket.id, ...picks, resumeStage: "review" });
      await awaitRun(runId);
      expect(readFileSync(file, "utf-8")).toContain("uncommitted edit");
    } finally {
      spy.mockRestore();
    }
  });

  it("an error while reporting a failed acceptance test does not go on to review", async () => {
    const { actorId, ticket } = await seedTicket("Acceptance report error");
    await addComment(actorId, ticket.id, "1. do the thing\nTouches: forge-made.txt\nACCEPTANCE-TEST: tests/a.test.ts::does the thing", "plan");
    await updateTicket(actorId, ticket.id, ticket.version, { status: "planned" });
    const spy = vi.spyOn(acceptanceMod, "runAcceptanceTest").mockResolvedValue(red);
    const original = commentsSvc.addComment;
    const comment = vi.spyOn(commentsSvc, "addComment").mockImplementation(async (...args) => {
      if (args[3] === "review") throw new Error("comment store down");
      return original(...args);
    });
    setScript("work,work,review-pass", true);

    try {
      const { runId } = await startPipeline(actorId, relayConfig(), { ticketId: ticket.id, ...picks });
      const persisted = await waitForPersistedRun(runId);
      expect(persisted.status).toBe("failed");
      expect(persisted.cause).toBe("pipeline_error");
      expect(modes()).toEqual(["work", "work"]);
    } finally {
      comment.mockRestore();
      spy.mockRestore();
    }
  });

  it("runner exit 2 logs the skip line and still reaches review", async () => {
    const { actorId, ticket } = await seedTicket("Acceptance exit 2 skipped");
    await addComment(actorId, ticket.id, "1. do the thing\nTouches: forge-made.txt\nACCEPTANCE-TEST: tests/a.test.ts::does the thing", "plan");
    await updateTicket(actorId, ticket.id, ticket.version, { status: "planned" });
    const spy = vi.spyOn(acceptanceMod, "runAcceptanceTest")
      .mockRejectedValueOnce(new Error("runner exited with code 2"));
    setScript("work,echo-prompt", true);

    try {
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(runId);

      const chunk = getRunOutput(runId, 0)?.chunk ?? "";
      expect(chunk).toContain("[forge: acceptance gate skipped (runner exited with code 2)]");
      expect(chunk).toContain("ACCEPTANCE-TEST: not run (runner exited with code 2)");
      expect(chunk).toContain("PROMPT:");
      const persisted = await waitForPersistedRun(runId);
      expect(persisted.cause).not.toBe("acceptance_test");
      expect(persisted.cause).not.toBe("acceptance_timeout");
    } finally {
      spy.mockRestore();
    }
  });

  it("ALLOW-PROTECTED in the ticket body lets the planned protected path proceed to work", async () => {
    const { actorId, ticket } = await seedTicket("Protected path in plan allowed");
    await updateTicket(actorId, ticket.id, ticket.version, { body: "x\nALLOW-PROTECTED: package.json" });
    setScript("plan-protected,work,work,review-pass", true);
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);
    expect(modes()).toContain("work");
    expect((await waitForPersistedRun(runId)).cause).not.toBe("protected_paths");
  });

  it("bounces a step plan whose earlier Files line names a protected path", async () => {
    const { actorId, ticket } = await seedTicket("Protected path in step plan");
    setScript("plan-protected-step,work,review-pass", true);
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    const persisted = await waitForPersistedRun(runId);
    expect(persisted.cause).toBe("protected_paths");
    expect(persisted.causeDetail).toBe("tsconfig.json");
    expect(modes()).not.toContain("work");
  });

  describe("whole acceptance file", () => {
    const fail = (title: string, path = "tests/a.test.ts") => ({ path, title, fullName: title, message: `${title} broke` });
    const three = { failed: [fail("first"), fail("second"), fail("third")], passed: 8 };
    const plan = "1. do the thing\nTouches: forge-made.txt\nACCEPTANCE-TEST: tests/a.test.ts::does the thing";
    const start = async (name: string) => {
      const { actorId, ticket } = await seedTicket(name);
      await addComment(actorId, ticket.id, plan, "plan");
      await updateTicket(actorId, ticket.id, ticket.version, { status: "planned" });
      return { actorId, ticket };
    };

    it("one repair with the failing names, then passes", async () => {
      const { actorId, ticket } = await start("Whole file repaired");
      const acc = vi.spyOn(acceptanceMod, "runAcceptanceTest")
        .mockResolvedValueOnce(red).mockResolvedValueOnce(green).mockResolvedValueOnce(red).mockResolvedValueOnce(green);
      const whole = vi.spyOn(acceptanceMod, "failingTests")
        .mockResolvedValueOnce(three).mockResolvedValueOnce({ failed: [], passed: 11 });
      setScript("work,echo-prompt,review-pass", true);
      try {
        const { runId } = await startPipeline(actorId, relayConfig(), { ticketId: ticket.id, ...picks });
        const persisted = await waitForPersistedRun(runId);
        expect(persisted.status).toBe("passed");
        expect(modes()).toEqual(["work", "echo-prompt", "review-pass"]);
        const chunk = getRunOutput(runId, 0)?.chunk ?? "";
        expect(chunk).toContain("3 other tests fail on the work branch: first and 2 more");
        expect(chunk).toContain("whole file: 11 passed");
      } finally {
        whole.mockRestore();
        acc.mockRestore();
      }
    });

    it("still red after the repair is rejected with cause acceptance_test", async () => {
      const { actorId, ticket } = await start("Whole file still red");
      const acc = vi.spyOn(acceptanceMod, "runAcceptanceTest")
        .mockResolvedValueOnce(red).mockResolvedValueOnce(green).mockResolvedValueOnce(red).mockResolvedValueOnce(green);
      const whole = vi.spyOn(acceptanceMod, "failingTests").mockResolvedValue(three);
      setScript("work,work,review-pass", true);
      try {
        const { runId } = await startPipeline(actorId, relayConfig(), { ticketId: ticket.id, ...picks });
        const persisted = await waitForPersistedRun(runId);
        expect(persisted.status).toBe("rejected");
        expect(persisted.cause).toBe("acceptance_test");
        expect(persisted.causeDetail).toBe("3 other tests fail on the work branch: first and 2 more");
        expect(modes()).toEqual(["work", "work"]);
        const reviews = (await listComments(ticket.id)).filter((c) => c.kind === "review");
        expect(reviews).toHaveLength(1);
        expect(reviews[0].body).toMatch(/VERDICT: FAIL$/);
      } finally {
        whole.mockRestore();
        acc.mockRestore();
      }
    });

    it("a test that was red before is only logged", async () => {
      const { actorId, ticket } = await start("Whole file red before");
      const acc = vi.spyOn(acceptanceMod, "runAcceptanceTest").mockResolvedValueOnce(red).mockResolvedValueOnce(green);
      const old = { failed: [fail("old red", "tests/b.test.ts")], passed: 3 };
      const whole = vi.spyOn(acceptanceMod, "failingTests").mockResolvedValue(old);
      const original = sandboxMod.git;
      const show = vi.spyOn(sandboxMod, "git").mockImplementation(async (cwd, ...args) =>
        args[0] === "show" ? { code: 0, out: 'it("old red", () => {});' } : original(cwd, ...args));
      setScript("work,review-pass", true);
      try {
        const { runId } = await startPipeline(actorId, relayConfig(), { ticketId: ticket.id, ...picks });
        const persisted = await waitForPersistedRun(runId);
        expect(persisted.status).toBe("passed");
        expect(modes()).toEqual(["work", "review-pass"]);
        expect(getRunOutput(runId, 0)?.chunk ?? "").toContain("already red before: old red");
      } finally {
        show.mockRestore();
        whole.mockRestore();
        acc.mockRestore();
      }
    });

    it("without an acceptance test a broken old test is repaired once, then refused", async () => {
      const { actorId, ticket } = await seedTicket("None plan still red");
      await addComment(actorId, ticket.id, "1. do the thing\nTouches: forge-made.txt\nACCEPTANCE-TEST: none (nothing to prove)", "plan");
      await updateTicket(actorId, ticket.id, ticket.version, { status: "planned" });
      // An old test that names the file the worker writes, in a package that runs vitest.
      mkdirSync(join(workdir, "tests"));
      writeFileSync(join(workdir, "package.json"), JSON.stringify({ devDependencies: { vitest: "1" } }));
      writeFileSync(join(workdir, "tests", "old.test.ts"), 'it("old", () => { void "forge-made.txt"; });\n');
      execFileSync("git", ["add", "-A"], { cwd: workdir });
      execFileSync("git", ["commit", "-m", "old test"], { cwd: workdir });
      const whole = vi.spyOn(acceptanceMod, "failingTests").mockResolvedValue(three);
      setScript("work,echo-prompt,review-pass", true);
      try {
        const { runId } = await startPipeline(actorId, relayConfig(), { ticketId: ticket.id, ...picks });
        const persisted = await waitForPersistedRun(runId);
        expect(persisted.status).toBe("rejected");
        expect(persisted.cause).toBe("acceptance_test");
        expect(persisted.causeDetail).toBe("3 other tests fail on the work branch: first and 2 more");
        expect(modes()).toEqual(["work", "echo-prompt"]);
        const chunk = getRunOutput(runId, 0)?.chunk ?? "";
        // The old test is in the base, so only the related run finds it.
        expect(chunk).toContain("related tests: 3 failed: first; second; third");
        expect(chunk).not.toContain("the acceptance test must still fail on the old code");
        const reviews = (await listComments(ticket.id)).filter((c) => c.kind === "review");
        expect(reviews).toHaveLength(1);
        expect(reviews[0].body).toContain("ACCEPTANCE-TEST: none (nothing to prove)\nrelated tests: 3 failed: first; second; third");
        expect(reviews[0].body).toMatch(/VERDICT: FAIL$/);
      } finally {
        whole.mockRestore();
      }
    });

    it("a file without a result does not take those of the others with it", async () => {
      const { actorId, ticket } = await start("Whole file partly timed out");
      const acc = vi.spyOn(acceptanceMod, "runAcceptanceTest").mockResolvedValueOnce(red).mockResolvedValueOnce(green);
      const extra = vi.spyOn(acceptanceMod, "extraTestPaths").mockReturnValue(["tests/slow.test.ts"]);
      const whole = vi.spyOn(acceptanceMod, "failingTests").mockImplementation(async (_cwd, paths) =>
        paths.includes("tests/slow.test.ts") ? { failed: [], passed: 0, why: "timed out" } : { failed: [], passed: 7 });
      setScript("work,review-pass", true);
      try {
        const { runId } = await startPipeline(actorId, relayConfig(), { ticketId: ticket.id, ...picks });
        expect((await waitForPersistedRun(runId)).status).toBe("passed");
        const chunk = getRunOutput(runId, 0)?.chunk ?? "";
        expect(chunk).toContain("whole file: 7 passed; no result (timed out): tests/slow.test.ts");
        expect(chunk).toMatch(/^> tests of tests\/slow\.test\.ts$/m);
        expect(chunk).toMatch(/^> tests\/a\.test\.ts::does the thing on the old code$/m);
      } finally {
        whole.mockRestore();
        extra.mockRestore();
        acc.mockRestore();
      }
    });

    it("a time out of the extra run never rejects", async () => {
      const { actorId, ticket } = await start("Whole file timed out");
      const acc = vi.spyOn(acceptanceMod, "runAcceptanceTest").mockResolvedValueOnce(red).mockResolvedValueOnce(green);
      const whole = vi.spyOn(acceptanceMod, "failingTests").mockResolvedValue({ failed: [], passed: 0, why: "timed out" });
      setScript("work,review-pass", true);
      try {
        const { runId } = await startPipeline(actorId, relayConfig(), { ticketId: ticket.id, ...picks });
        const persisted = await waitForPersistedRun(runId);
        expect(persisted.status).toBe("passed");
        expect(getRunOutput(runId, 0)?.chunk ?? "").toContain("whole file: not run (timed out)");
      } finally {
        whole.mockRestore();
        acc.mockRestore();
      }
    });
  });
});

describe("bounce status reset", () => {
  it("bounce resets in_progress ticket to planned when addComment throws", async () => {
    const { actorId, ticket } = await seedTicket("Bounce in_progress comment throws");
    await updateTicket(actorId, ticket.id, ticket.version, { status: "in_progress" });
    const run = { ticketId: ticket.id } as unknown as Run;
    const spy = vi.spyOn(commentsSvc, "addComment").mockRejectedValue(new Error("events insert failed"));

    try {
      await expect(bounce(run, actorId, "boom", "out")).resolves.toBeUndefined();
      expect((await getTicket(ticket.id)).status).toBe("planned");
    } finally {
      spy.mockRestore();
    }
  });

  it("bounce resets review ticket to planned when addComment succeeds", async () => {
    const { actorId, ticket } = await seedTicket("Bounce review comment succeeds");
    await updateTicket(actorId, ticket.id, ticket.version, { status: "review" });
    const run = { ticketId: ticket.id } as unknown as Run;

    await expect(bounce(run, actorId, "boom", "out")).resolves.toBeUndefined();
    expect((await getTicket(ticket.id)).status).toBe("planned");
    const comments = await listComments(ticket.id);
    const reports = comments.filter((c) => c.kind === "report");
    expect(reports).toHaveLength(1);
    expect(reports[0].body).toContain("forge: boom");
  });
});

describe("auto routing skips engine lanes that cannot run", () => {
  const cfg: RelayConfig = { workdir: ".", agents: {
    eng: { cmd: ["eng"], roles: ["plan", "work", "review"], models: [{ name: "m", tier: "free", quality: 5 }] },
    cloud: { cmd: ["cloud"], roles: ["plan", "work", "review"], models: [{ name: "n", tier: "cheap", quality: 3 }] },
  } };
  const opts = { ticketId: "00000000-0000-0000-0000-000000000000", planAgent: "auto", workAgent: "auto", reviewAgent: "auto", effort: "quick" as const };
  const lane = JSON.stringify({ modelPath: "C:/m.gguf" });
  let dir: string;
  let prior: string | undefined;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "engine-dir-"));
    prior = process.env.VIBEOPS_ENGINE_DIR;
    process.env.VIBEOPS_ENGINE_DIR = dir;
  });
  afterEach(() => {
    if (prior === undefined) delete process.env.VIBEOPS_ENGINE_DIR;
    else process.env.VIBEOPS_ENGINE_DIR = prior;
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  it("skips the lane when the engine is not installed, explicit picks still get it", async () => {
    await withSetting("local-engine.eng", lane, async () => {
      expect((await resolvePicks(cfg, opts)).workPick.agent).toBe("cloud");
      expect((await resolvePicks(cfg, { ...opts, workAgent: "eng", workModel: "m" })).workPick).toEqual({ agent: "eng", model: "m" });
    });
  });

  it("skips the lane when its engine is blocked, keeps it when installed and unblocked", async () => {
    writeFileSync(join(dir, "gate.mjs"), "");
    await withSetting("local-engine.eng", lane, async () => {
      expect((await resolvePicks(cfg, opts)).workPick.agent).toBe("eng");
      const spy = vi.spyOn(engine, "state").mockReturnValue({ ...engine.state(), blocked: "eng" });
      try {
        expect((await resolvePicks(cfg, opts)).workPick.agent).toBe("cloud");
      } finally {
        spy.mockRestore();
      }
    });
  });
});

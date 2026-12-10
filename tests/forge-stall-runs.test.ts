import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, writeFileSync, appendFileSync, rmSync, existsSync } from "node:fs";
import { treeCpuReader } from "../src/runtime/proc-tree-cpu.js";
import { hasCommitsToPromote, sandboxPath } from "../src/forge/sandbox.js";
import {
  worktreeFingerprintReader, resolveRunStallWindowMs,
  transcriptReader, claudeProjectDirName, workerTranscriptDir,
} from "../src/forge/stall-sweep.js";
import { tmpdir, homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { eq } from "drizzle-orm";
import {
  startPipeline, stopRun, awaitRun, getRunOutput,
  sweepStalledRuns, logSizeReader, resolveStallWindowMs, listRunsWithHistory, getRunTimings,
} from "../src/forge/runs.js";
import { withSetting } from "./helpers/settings.js";
import { createActor } from "../src/services/actors.js";
import { createProject } from "../src/services/projects.js";
import { createTicket } from "../src/services/tickets.js";
import { getTicket } from "../src/services/history.js";
import { listComments } from "../src/services/comments.js";
import { db } from "../src/db/client.js";
import { forgeRuns } from "../src/db/schema.js";
import type { RelayConfig } from "../src/relay/config.js";

process.env.EMBED_PROVIDER = "fake";
const __dirname = dirname(fileURLToPath(import.meta.url));
const FAKE_AGENT = join(__dirname, "fixtures", "fake-agent.mjs");
const WINDOW = 30 * 60_000;

function initRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "forge-stall-base-"));
  const g = (...a: string[]) => execFileSync("git", a, { cwd: dir });
  g("init", "-b", "main"); g("config", "user.email", "t@t"); g("config", "user.name", "t");
  writeFileSync(join(dir, "readme.md"), "base\n"); g("add", "-A"); g("commit", "-m", "base");
  return dir;
}
function uniq(p: string) { return `${p}-${Date.now()}-${Math.random().toString(36).slice(2)}`; }
async function seedTicket(title: string) {
  const { actor } = await createActor({ name: uniq("stall-actor"), kind: "human", role: "admin" });
  const project = await createProject({ key: uniq("stall-proj"), name: "Forge" });
  const ticket = await createTicket(actor.id, { projectId: project.id, title });
  return { actorId: actor.id, ticket };
}

let workdir: string, sandboxRoot: string, counterDir: string, counterFile: string;
beforeEach(() => {
  workdir = initRepo();
  sandboxRoot = mkdtempSync(join(tmpdir(), "forge-stall-sbx-"));
  process.env.VIBEOPS_SANDBOX_ROOT = sandboxRoot;
  counterDir = mkdtempSync(join(tmpdir(), "forge-stall-ctr-"));
  counterFile = join(counterDir, "counter.txt");
});
afterEach(() => {
  delete process.env.VIBEOPS_SANDBOX_ROOT;
  delete process.env.FAKE_SCRIPT; delete process.env.FAKE_COUNTER_FILE; delete process.env.FAKE_WRITE;
  rmSync(workdir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  rmSync(sandboxRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  rmSync(counterDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

function relayConfig(): RelayConfig {
  return { workdir, agents: { fake: {
    cmd: [process.execPath, FAKE_AGENT, "{prompt}", "--model", "{model}"],
    roles: ["plan", "work", "review"],
    models: [{ name: "fast", tier: "free", quality: 2 }, { name: "smart", tier: "expensive", quality: 5 }],
  } } };
}
function setScript(script: string, write?: boolean) {
  process.env.FAKE_SCRIPT = script; process.env.FAKE_COUNTER_FILE = counterFile;
  if (write) process.env.FAKE_WRITE = "1"; else delete process.env.FAKE_WRITE;
}
async function waitForStage(runId: string, stage: string, timeoutMs = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (getRunOutput(runId, 0)?.stage === stage) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`timed out waiting for stage "${stage}"`);
}
async function waitForPid(runId: string, timeoutMs = 5000, stage = "work") {
  const start = Date.now();
  for (;;) {
    const [row] = await db.select().from(forgeRuns).where(eq(forgeRuns.id, runId));
    if (row?.stage === stage && row?.pid != null) return;
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for pid");
    await new Promise((r) => setTimeout(r, 20));
  }
}
async function waitForFile(path: string, timeoutMs = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (existsSync(path)) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`timed out waiting for file "${path}"`);
}

describe("forge stall detection", () => {
  it("a silent run with no activity is swept, WIP-committed and reported with the stall reason", async () => {
    const { actorId, ticket } = await seedTicket("stall detect");
    setScript("plan,work-hang");
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await waitForStage(runId, "work");
    await waitForPid(runId); // run.child now set -> sweep's killTree(child) branch fires
    await waitForFile(join(sandboxRoot, ticket.id, "partial.txt"));

    const origLog = logSizeReader.read;
    const origCpu = treeCpuReader.read;
    const origFp = worktreeFingerprintReader.read;
    logSizeReader.read = () => 100; // constant: never grows
    treeCpuReader.read = () => 5;
    worktreeFingerprintReader.read = async () => "1:5"; // constant: worktree unchanged
    try {
      const t0 = 1_700_000_000_000;
      expect(await sweepStalledRuns(t0, WINDOW)).toEqual([]);            // first sight: seed only
      expect(getRunOutput(runId, 0)?.status).toBe("running");
      expect(await sweepStalledRuns(t0 + WINDOW + 60_000, WINDOW)).toEqual([runId]); // 31m silent
    } finally {
      logSizeReader.read = origLog;
      treeCpuReader.read = origCpu;
      worktreeFingerprintReader.read = origFp;
    }

    await awaitRun(runId);
    expect(getRunOutput(runId, 0)?.status).toBe("failed");
    expect((await getTicket(ticket.id)).status).toBe("planned");
    expect(await hasCommitsToPromote(workdir, ticket.id)).toBe(true);
    const report = [...(await listComments(ticket.id))].reverse()
      .find((c) => c.kind === "report" && c.body.includes("stopped by the stall timer after"));
    expect(report).toBeTruthy();
    expect(report!.body).toContain("work stage");
    expect(report!.body).toContain("uncommitted work was saved to the sandbox branch as a WIP commit");
    const item = (await listRunsWithHistory(ticket.id)).find((r) => r.id === runId);
    expect(item?.failureReason).toMatch(/^stopped by the stall timer after \d+ minutes without activity in work stage/);
  }, 20_000);

  describe("resolveRunStallWindowMs", () => {
    const GLOBAL = 90 * 60_000;
    const baseAgent = { cmd: ["node"], roles: ["work"] };

    it("falls back to 20 minutes for legacy local agent names when agents config is absent", () => {
      expect(resolveRunStallWindowMs({ stage: "work", agents: { work: "qwen:x" } }, GLOBAL)).toBe(1_200_000);
    });

    it("defaults local: true work lanes to 20 minutes", () => {
      expect(resolveRunStallWindowMs({ stage: "work", agents: { work: "custom:m" } }, GLOBAL, { custom: { ...baseAgent, local: true } })).toBe(1_200_000);
    });

    it("uses per-agent stallWindowMs over the local default", () => {
      expect(resolveRunStallWindowMs({ stage: "work", agents: { work: "custom:m" } }, GLOBAL, { custom: { ...baseAgent, local: true, stallWindowMs: 600_000 } })).toBe(600_000);
    });

    it("uses per-agent stallWindowMs on non-local lanes", () => {
      expect(resolveRunStallWindowMs({ stage: "work", agents: { work: "claude:opus" } }, GLOBAL, { claude: { ...baseAgent, stallWindowMs: 300_000 } })).toBe(300_000);
    });

    it("keeps the global window for hosted work lanes", () => {
      expect(resolveRunStallWindowMs({ stage: "work", agents: { work: "claude:opus" } }, GLOBAL, { claude: { ...baseAgent, local: false } })).toBe(GLOBAL);
    });

    it("keeps the global window for plan and review stages even on a local agent", () => {
      const agents = { qwen: { ...baseAgent, local: true } };
      expect(resolveRunStallWindowMs({ stage: "plan", agents: { work: "qwen:x" } }, GLOBAL, agents)).toBe(GLOBAL);
      expect(resolveRunStallWindowMs({ stage: "review", agents: { work: "qwen:x" } }, GLOBAL, agents)).toBe(GLOBAL);
    });
  });

  it("sweeps a local work run after 20 minutes even when the global window is 90 minutes", async () => {
    const { actorId, ticket } = await seedTicket("local stall 20m");
    setScript("plan,work-hang");
    const cfg = relayConfig();
    cfg.agents.fake.local = true;
    const { runId } = await startPipeline(actorId, cfg, {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await waitForStage(runId, "work");
    await waitForPid(runId);
    await waitForFile(join(sandboxRoot, ticket.id, "partial.txt"));

    const origLog = logSizeReader.read;
    const origCpu = treeCpuReader.read;
    const origFp = worktreeFingerprintReader.read;
    logSizeReader.read = () => 100;
    treeCpuReader.read = () => 5;
    worktreeFingerprintReader.read = async () => "1:5";
    try {
      const t0 = 1_700_000_000_000;
      const GLOBAL = 90 * 60_000;
      expect(await sweepStalledRuns(t0, GLOBAL, cfg.agents)).toEqual([]);
      expect(await sweepStalledRuns(t0 + 20 * 60_000 + 60_000, GLOBAL, cfg.agents)).toEqual([runId]);
    } finally {
      logSizeReader.read = origLog;
      treeCpuReader.read = origCpu;
      worktreeFingerprintReader.read = origFp;
    }

    await awaitRun(runId);
    expect(getRunOutput(runId, 0)?.status).toBe("failed");
  }, 20_000);

  it("does not sweep a hosted work run after 21 minutes when the global window is 90 minutes", async () => {
    const { actorId, ticket } = await seedTicket("hosted stall 90m");
    setScript("plan,work-hang");
    const cfg = relayConfig();
    cfg.agents.fake.local = false;
    const { runId } = await startPipeline(actorId, cfg, {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await waitForStage(runId, "work");
    await waitForPid(runId);
    await waitForFile(join(sandboxRoot, ticket.id, "partial.txt"));

    const origLog = logSizeReader.read;
    const origCpu = treeCpuReader.read;
    const origFp = worktreeFingerprintReader.read;
    logSizeReader.read = () => 100;
    treeCpuReader.read = () => 5;
    worktreeFingerprintReader.read = async () => "1:5";
    try {
      const t0 = 1_700_000_000_000;
      const GLOBAL = 90 * 60_000;
      expect(await sweepStalledRuns(t0, GLOBAL, cfg.agents)).toEqual([]);
      expect(await sweepStalledRuns(t0 + 21 * 60_000, GLOBAL, cfg.agents)).toEqual([]);
    } finally {
      logSizeReader.read = origLog;
      treeCpuReader.read = origCpu;
      worktreeFingerprintReader.read = origFp;
      await stopRun(runId);
      await awaitRun(runId);
    }
  }, 20_000);

  it("a work stage whose worktree keeps changing is not swept, even with a silent log and idle CPU", async () => {
    const { actorId, ticket } = await seedTicket("worktree changing");
    setScript("plan,work-hang");
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await waitForStage(runId, "work");
    await waitForPid(runId);

    const origLog = logSizeReader.read;
    const origCpu = treeCpuReader.read;
    const origFp = worktreeFingerprintReader.read;
    logSizeReader.read = () => 100;
    treeCpuReader.read = () => 5;
    let k = 0;
    worktreeFingerprintReader.read = async () => `${++k}:${k}`;
    try {
      const t0 = 1_700_000_000_000;
      expect(await sweepStalledRuns(t0, WINDOW)).toEqual([]);
      expect(await sweepStalledRuns(t0 + WINDOW + 60_000, WINDOW)).toEqual([]);
      expect(await sweepStalledRuns(t0 + 2 * WINDOW + 120_000, WINDOW)).toEqual([]);
      expect(getRunOutput(runId, 0)?.status).toBe("running");
    } finally {
      logSizeReader.read = origLog;
      treeCpuReader.read = origCpu;
      worktreeFingerprintReader.read = origFp;
      await stopRun(runId);
      await awaitRun(runId);
    }
  }, 20_000);

  it("a null worktree fingerprint is no signal: the clock is not reset and the sweep does not throw", async () => {
    const { actorId, ticket } = await seedTicket("worktree null");
    setScript("plan,work-hang");
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await waitForStage(runId, "work");
    await waitForPid(runId);

    const origLog = logSizeReader.read;
    const origCpu = treeCpuReader.read;
    const origFp = worktreeFingerprintReader.read;
    logSizeReader.read = () => 100;
    treeCpuReader.read = () => 5;
    worktreeFingerprintReader.read = async () => null;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const t0 = 1_700_000_000_000;
      expect(await sweepStalledRuns(t0, WINDOW)).toEqual([]);
      expect(await sweepStalledRuns(t0 + WINDOW + 60_000, WINDOW)).toEqual([runId]);
      expect(warn.mock.calls.some((c) => String(c[0]).includes("stall sweep skipped"))).toBe(false);
    } finally {
      logSizeReader.read = origLog;
      treeCpuReader.read = origCpu;
      worktreeFingerprintReader.read = origFp;
      warn.mockRestore();
    }
    await awaitRun(runId);
    expect(getRunOutput(runId, 0)?.status).toBe("failed");
  }, 20_000);

  it("the worktree fingerprint is not consulted outside the work stage", async () => {
    const { actorId, ticket } = await seedTicket("worktree plan stage");
    setScript("plan-hang");
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await waitForStage(runId, "plan");
    await waitForPid(runId, 5000, "plan");

    const origLog = logSizeReader.read;
    const origCpu = treeCpuReader.read;
    const origFp = worktreeFingerprintReader.read;
    logSizeReader.read = () => 100;
    treeCpuReader.read = () => 5;
    const fp = vi.fn(async () => `${Math.random()}`);
    worktreeFingerprintReader.read = fp;
    try {
      const t0 = 1_700_000_000_000;
      expect(await sweepStalledRuns(t0, WINDOW)).toEqual([]);
      expect(await sweepStalledRuns(t0 + WINDOW + 60_000, WINDOW)).toEqual([runId]);
      expect(fp).not.toHaveBeenCalled();
    } finally {
      logSizeReader.read = origLog;
      treeCpuReader.read = origCpu;
      worktreeFingerprintReader.read = origFp;
    }
    await awaitRun(runId);
    expect(getRunOutput(runId, 0)?.status).toBe("failed");
  }, 20_000);

  it("a silent run with a live busy child process is not swept", async () => {
    const { actorId, ticket } = await seedTicket("busy child silent");
    setScript("plan,work-busy-silent");
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await waitForStage(runId, "work");
    await waitForPid(runId);

    const origLog = logSizeReader.read;
    logSizeReader.read = () => 100;
    try {
      const t0 = 1_700_000_000_000;
      expect(await sweepStalledRuns(t0, WINDOW)).toEqual([]);
      await new Promise((r) => setTimeout(r, 2500));
      expect(await sweepStalledRuns(t0 + WINDOW + 60_000, WINDOW)).toEqual([]);
      await new Promise((r) => setTimeout(r, 2500));
      expect(await sweepStalledRuns(t0 + 2 * WINDOW + 120_000, WINDOW)).toEqual([]);
      expect(getRunOutput(runId, 0)?.status).toBe("running");
    } finally {
      logSizeReader.read = origLog;
      expect(await stopRun(runId)).toBe(true);
      await awaitRun(runId);
    }
  }, 30_000);

  it("a run whose checks are still executing is not swept, however long they are silent", async () => {
    const { actorId, ticket } = await seedTicket("checks running not swept");
    await withSetting("forge.checks", JSON.stringify([`node "${join(__dirname, "fixtures", "check-hang.mjs")}"`]), async () => {
      setScript("plan,work,review-pass", true);
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await waitForStage(runId, "review");
      const start = Date.now();
      while (getRunTimings(runId)?.checksStartedAt === undefined) {
        if (Date.now() - start > 5000) throw new Error("timed out waiting for checksStartedAt");
        await new Promise((r) => setTimeout(r, 20));
      }
      await new Promise((r) => setTimeout(r, 300)); // let the check child spawn -> run.checksChild set

      const origLog = logSizeReader.read;
      const origCpu = treeCpuReader.read;
      logSizeReader.read = () => 100;
      treeCpuReader.read = () => 5;
      try {
        const t0 = 1_700_000_000_000;
        expect(await sweepStalledRuns(t0, WINDOW)).toEqual([]);
        expect(await sweepStalledRuns(t0 + WINDOW + 60_000, WINDOW)).toEqual([]);
        expect(getRunOutput(runId, 0)?.status).toBe("running");
      } finally {
        logSizeReader.read = origLog;
        treeCpuReader.read = origCpu;
      }

      expect(await stopRun(runId)).toBe(true);
      await awaitRun(runId);
      expect(getRunOutput(runId, 0)?.status).toBe("stopped");
    });
  }, 20_000);

  it("does NOT kill a run whose log is still growing, even far past the window", async () => {
    const { actorId, ticket } = await seedTicket("still growing");
    setScript("plan,work-hang");
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await waitForStage(runId, "work");
    await waitForPid(runId);

    const orig = logSizeReader.read;
    let n = 100;
    logSizeReader.read = () => (n += 50); // grows on every read
    try {
      const t0 = 1_700_000_000_000;
      await sweepStalledRuns(t0, WINDOW);
      await sweepStalledRuns(t0 + WINDOW * 10, WINDOW);                  // far past window, but grew
      expect(getRunOutput(runId, 0)?.status).toBe("running");
      expect(await sweepStalledRuns(t0 + WINDOW * 11, WINDOW)).toEqual([]);
    } finally { logSizeReader.read = orig; }

    expect(await stopRun(runId)).toBe(true); // clean up the hung child
    await awaitRun(runId);
  }, 20_000);

  it("leaves a run that legitimately completes quickly untouched", async () => {
    const { actorId, ticket } = await seedTicket("fast run");
    setScript("plan,work,review-pass", true);
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);
    expect(getRunOutput(runId, 0)?.status).toBe("passed");
    // Settled -> not active -> sweep is a no-op no matter how far the clock is pushed.
    expect(await sweepStalledRuns(Date.now() + 10 * 60 * 60_000, WINDOW)).toEqual([]);
  }, 20_000);

  it("resolveStallWindowMs falls back to 30m on unset/garbage", () => {
    expect(resolveStallWindowMs(null)).toBe(30 * 60_000);
    expect(resolveStallWindowMs("0")).toBe(30 * 60_000);
    expect(resolveStallWindowMs("abc")).toBe(30 * 60_000);
    expect(resolveStallWindowMs("60000")).toBe(60_000);
  });

  it("logs and survives a per-run sweep error instead of swallowing it", async () => {
    const { actorId, ticket } = await seedTicket("sweep error");
    setScript("plan,work-hang");
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await waitForStage(runId, "work");
    await waitForPid(runId);

    const orig = logSizeReader.read;
    logSizeReader.read = () => { throw new Error("boom-read"); }; // replaces the whole method -> throws inside the loop
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const out = await sweepStalledRuns(Date.now(), WINDOW); // must resolve, not reject
      expect(out).toEqual([]);
      expect(warn.mock.calls.some((c) => String(c[0]).includes("boom-read"))).toBe(true);
    } finally {
      logSizeReader.read = orig;
      warn.mockRestore();
    }

    expect(await stopRun(runId)).toBe(true); // clean up the hung child
    await awaitRun(runId);
  }, 20_000);

  it("a local work run whose transcript grows is not stalled past the window", async () => {
    const { actorId, ticket } = await seedTicket("transcript growing");
    setScript("plan,work-hang");
    const cfgDir = mkdtempSync(join(tmpdir(), "forge-stall-tr-"));
    const cfg = relayConfig();
    cfg.agents.fake.local = true;
    cfg.agents.fake.env = { CLAUDE_CONFIG_DIR: cfgDir };

    const origLog = logSizeReader.read;
    const origCpu = treeCpuReader.read;
    const origFp = worktreeFingerprintReader.read;
    const origTr = transcriptReader.read;
    let runId = "";
    try {
      ({ runId } = await startPipeline(actorId, cfg, {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      }));
      await waitForStage(runId, "work");
      await waitForPid(runId);

      logSizeReader.read = () => 100;
      treeCpuReader.read = () => 5;
      worktreeFingerprintReader.read = async () => "1:5";
      let n = 0;
      const seenDirs: string[] = [];
      transcriptReader.read = (dir) => {
        seenDirs.push(dir);
        n += 100;
        return { size: n, mtimeMs: n };
      };

      const t0 = 1_700_000_000_000;
      expect(await sweepStalledRuns(t0, WINDOW, cfg.agents)).toEqual([]);
      expect(await sweepStalledRuns(t0 + 21 * 60_000, WINDOW, cfg.agents)).toEqual([]);
      expect(await sweepStalledRuns(t0 + 42 * 60_000, WINDOW, cfg.agents)).toEqual([]);
      expect(getRunOutput(runId, 0)?.status).toBe("running");
      expect(seenDirs[0]).toBe(join(cfgDir, "projects", claudeProjectDirName(sandboxPath(ticket.id))));
    } finally {
      logSizeReader.read = origLog;
      treeCpuReader.read = origCpu;
      worktreeFingerprintReader.read = origFp;
      transcriptReader.read = origTr;
      if (runId) {
        await stopRun(runId);
        await awaitRun(runId);
      }
      rmSync(cfgDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }, 20_000);

  it("a local work run whose transcript does not grow is stalled at the 20m window", async () => {
    const { actorId, ticket } = await seedTicket("transcript constant");
    setScript("plan,work-hang");
    const cfgDir = mkdtempSync(join(tmpdir(), "forge-stall-tr-"));
    const cfg = relayConfig();
    cfg.agents.fake.local = true;
    cfg.agents.fake.env = { CLAUDE_CONFIG_DIR: cfgDir };

    const origLog = logSizeReader.read;
    const origCpu = treeCpuReader.read;
    const origFp = worktreeFingerprintReader.read;
    const origTr = transcriptReader.read;
    let runId = "";
    try {
      ({ runId } = await startPipeline(actorId, cfg, {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      }));
      await waitForStage(runId, "work");
      await waitForPid(runId);

      logSizeReader.read = () => 100;
      treeCpuReader.read = () => 5;
      worktreeFingerprintReader.read = async () => "1:5";
      transcriptReader.read = () => ({ size: 500, mtimeMs: 1 });

      const t0 = 1_700_000_000_000;
      expect(await sweepStalledRuns(t0, WINDOW, cfg.agents)).toEqual([]);
      expect(await sweepStalledRuns(t0 + 21 * 60_000, WINDOW, cfg.agents)).toEqual([runId]);
    } finally {
      logSizeReader.read = origLog;
      treeCpuReader.read = origCpu;
      worktreeFingerprintReader.read = origFp;
      transcriptReader.read = origTr;
      rmSync(cfgDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
    await awaitRun(runId);
    expect(getRunOutput(runId, 0)?.status).toBe("failed");
  }, 20_000);

  it("a missing transcript folder changes nothing", async () => {
    const { actorId, ticket } = await seedTicket("transcript missing");
    setScript("plan,work-hang");
    const cfgDir = mkdtempSync(join(tmpdir(), "forge-stall-tr-"));
    const cfg = relayConfig();
    cfg.agents.fake.local = true;
    cfg.agents.fake.env = { CLAUDE_CONFIG_DIR: cfgDir };

    const origLog = logSizeReader.read;
    const origCpu = treeCpuReader.read;
    const origFp = worktreeFingerprintReader.read;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let runId = "";
    try {
      ({ runId } = await startPipeline(actorId, cfg, {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      }));
      await waitForStage(runId, "work");
      await waitForPid(runId);

      logSizeReader.read = () => 100;
      treeCpuReader.read = () => 5;
      worktreeFingerprintReader.read = async () => "1:5";

      const t0 = 1_700_000_000_000;
      expect(await sweepStalledRuns(t0, WINDOW, cfg.agents)).toEqual([]);
      expect(await sweepStalledRuns(t0 + 21 * 60_000, WINDOW, cfg.agents)).toEqual([runId]);
      expect(warn.mock.calls.some((c) => String(c[0]).includes("stall sweep skipped"))).toBe(false);
    } finally {
      logSizeReader.read = origLog;
      treeCpuReader.read = origCpu;
      worktreeFingerprintReader.read = origFp;
      warn.mockRestore();
      rmSync(cfgDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
    await awaitRun(runId);
    expect(getRunOutput(runId, 0)?.status).toBe("failed");
  }, 20_000);

  it("transcript is not consulted outside the work stage", async () => {
    const { actorId, ticket } = await seedTicket("transcript plan stage");
    setScript("plan-hang");
    const cfgDir = mkdtempSync(join(tmpdir(), "forge-stall-tr-"));
    const cfg = relayConfig();
    cfg.agents.fake.local = true;
    cfg.agents.fake.env = { CLAUDE_CONFIG_DIR: cfgDir };

    const origLog = logSizeReader.read;
    const origCpu = treeCpuReader.read;
    const origFp = worktreeFingerprintReader.read;
    const origTr = transcriptReader.read;
    let runId = "";
    try {
      ({ runId } = await startPipeline(actorId, cfg, {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      }));
      await waitForStage(runId, "plan");
      await waitForPid(runId, 5000, "plan");

      logSizeReader.read = () => 100;
      treeCpuReader.read = () => 5;
      worktreeFingerprintReader.read = async () => "1:5";
      const trStub = vi.fn(() => ({ size: 999, mtimeMs: 999 }));
      transcriptReader.read = trStub;

      const t0 = 1_700_000_000_000;
      expect(await sweepStalledRuns(t0, WINDOW, cfg.agents)).toEqual([]);
      expect(await sweepStalledRuns(t0 + WINDOW + 60_000, WINDOW, cfg.agents)).toEqual([runId]);
      expect(trStub).not.toHaveBeenCalled();
    } finally {
      logSizeReader.read = origLog;
      treeCpuReader.read = origCpu;
      worktreeFingerprintReader.read = origFp;
      transcriptReader.read = origTr;
      rmSync(cfgDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
    await awaitRun(runId);
    expect(getRunOutput(runId, 0)?.status).toBe("failed");
  }, 20_000);

  it("claudeProjectDirName and transcriptReader unit checks", () => {
    expect(claudeProjectDirName("H:\\VibeOps\\.vibeops\\sandbox\\abc")).toBe("H--VibeOps--vibeops-sandbox-abc");
    const dir = mkdtempSync(join(tmpdir(), "forge-tr-unit-"));
    try {
      expect(transcriptReader.read(dir)).toBeNull();
      expect(transcriptReader.read(join(dir, "missing"))).toBeNull();

      writeFileSync(join(dir, "a.jsonl"), "12345");
      writeFileSync(join(dir, "b.jsonl"), "6789");
      writeFileSync(join(dir, "ignore.txt"), "not counted");
      const first = transcriptReader.read(dir);
      expect(first).not.toBeNull();
      expect(first!.size).toBe(9);

      appendFileSync(join(dir, "a.jsonl"), "01");
      const second = transcriptReader.read(dir);
      expect(second).not.toBeNull();
      expect(second!.size).toBe(11);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });

  it("workerTranscriptDir resolves account configDir, env CLAUDE_CONFIG_DIR with {workdir}, and ~/.claude fallback", () => {
    const ticketId = "00000000-0000-0000-0000-000000000001";
    const sbx = sandboxPath(ticketId);
    const enc = claudeProjectDirName(sbx);

    const acctDir = workerTranscriptDir(
      { ticketId, accounts: { work: "a1" }, agents: { work: "claude:opus" } },
      {
        claude: {
          cmd: ["claude"],
          roles: ["work"],
          env: { CLAUDE_CONFIG_DIR: "/env/dir" },
          accounts: [{ id: "a1", label: "A1", configDir: "/acct/dir", priority: 1 }],
        },
      },
    );
    expect(acctDir).toBe(join("/acct/dir", "projects", enc));

    const envDir = workerTranscriptDir(
      { ticketId, agents: { work: "qwen:coder" } },
      {
        qwen: {
          cmd: ["claude"],
          roles: ["work"],
          env: { CLAUDE_CONFIG_DIR: "{workdir}/.cfg" },
        },
      },
    );
    expect(envDir).toBe(join(`${sbx}/.cfg`, "projects", enc));

    const fallbackDir = workerTranscriptDir(
      { ticketId, agents: { work: "qwen:coder" } },
      { qwen: { cmd: ["claude"], roles: ["work"] } },
    );
    expect(fallbackDir).toBe(join(homedir(), ".claude", "projects", enc));
  });
});

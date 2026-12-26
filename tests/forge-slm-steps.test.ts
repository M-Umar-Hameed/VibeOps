import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { startPipeline, awaitRun, getRunOutput } from "../src/forge/runs.js";
import {
  completedStepCount,
  slmPlanViolation,
  slmStepTimeoutMs,
  slmStepDirective,
  slmCorrection,
  testsRecovered,
  SLM_NO_RED_STEP_RULE,
  SLM_NO_TEST_ONLY_STEP_RULE,
} from "../src/forge/run-pipeline.js";
import { branchName, ensureSandbox, forgeCommit, diskSpaceReader } from "../src/forge/sandbox.js";
import { createActor } from "../src/services/actors.js";
import { createProject } from "../src/services/projects.js";
import { createTicket, updateTicket } from "../src/services/tickets.js";
import { addComment } from "../src/services/comments.js";
import { withSetting } from "./helpers/settings.js";
import type { RelayConfig } from "../src/relay/config.js";

process.env.EMBED_PROVIDER = "fake";

const MULTI_STEP_PLAN = [
  "### Step 1: Create module A",
  "Create `src/a.ts` exporting `a`.",
  "",
  "### Step 2: Create module B",
  "Create `src/b.ts` exporting `b`.",
  "",
  "ACCEPTANCE-TEST: none (fixture)",
  "Files: src/a.ts, src/b.ts",
].join("\n");

const THREE_STEP_PLAN = [
  "### Step 1: Create module A",
  "Create `src/a.ts` exporting `a`.",
  "",
  "### Step 2: Create module B",
  "Create `src/b.ts` exporting `b`.",
  "",
  "### Step 3: Create module C",
  "Create `src/c.ts` exporting `c`.",
  "",
  "ACCEPTANCE-TEST: none (fixture)",
  "Files: src/a.ts, src/b.ts, src/c.ts",
].join("\n");

const STUB_SOURCE = `
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

if (process.argv.includes("--version")) {
  console.log("step-stub 1.0.0");
  process.exit(0);
}

const prompt = process.argv[2] === "--model" ? readFileSync(0, "utf-8") : (process.argv[2] ?? "");
const logPath = process.env.STEP_CALLS_LOG;
const record = (role) => {
  if (logPath) appendFileSync(logPath, JSON.stringify({ role, prompt, cwd: process.cwd() }) + "\\n");
};

const writeRel = (rel, content) => {
  const full = join(process.cwd(), rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
};

if (prompt.includes("Implement this plan")) {
  record("work");
  if (process.env.STEP_HANG === "2" && prompt.includes("Step 2 of 3 ONLY")) {
    await new Promise((r) => setTimeout(r, 10_000));
  }
  if (process.env.STEP_BUSY && prompt.includes("Step 2 of 3 ONLY")) {
    const mode = process.env.STEP_BUSY;
    const end = Date.now() + (mode === "writes" ? 4_000 : mode === "silent" ? 20_000 : 30_000);
    let n = 0;
    while (Date.now() < end) {
      if (mode === "silent") console.log("working " + (++n));
      else writeRel("src/b.ts", "export const b = " + (++n) + ";\\n");
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  if (prompt.includes("CURRENT TASK: Step 1 of 2 ONLY") || prompt.includes("CURRENT TASK: Step 1 of 3 ONLY")) {
    writeRel("src/a.ts", "export const a = 1;\\n");
  } else if (prompt.includes("CURRENT TASK: Step 2 of 2 ONLY") || prompt.includes("CURRENT TASK: Step 2 of 3 ONLY")) {
    writeRel("src/b.ts", "export const b = 2;\\n");
  } else if (prompt.includes("CURRENT TASK: Step 3 of 3 ONLY")) {
    writeRel("src/c.ts", "export const c = 3;\\n");
  } else if (prompt.includes("REWORK INSTRUCTIONS")) {
    writeRel("src/b.ts", "export const b = 22;\\n");
  } else {
    writeRel("src/a.ts", "export const a = 1;\\n");
    writeRel("src/b.ts", "export const b = 2;\\n");
  }
  console.log("implemented\\nREPORT: done");
} else if (prompt.includes("VERDICT:")) {
  record("review");
  if (prompt.includes("src/a.ts") && prompt.includes("src/b.ts")) {
    console.log("reviewed combined diff\\nVERDICT: PASS");
  } else {
    console.log("missing expected diff files\\nVERDICT: FAIL\\n- missing files");
  }
} else {
  record("plan");
  console.log(process.env.STEP_PLAN === "3" ? ${JSON.stringify(THREE_STEP_PLAN)} : ${JSON.stringify(MULTI_STEP_PLAN)});
}
`;

function initRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "forge-slm-base-"));
  const g = (...a: string[]) => execFileSync("git", a, { cwd: dir });
  g("init", "-b", "main");
  g("config", "user.email", "t@t");
  g("config", "user.name", "t");
  writeFileSync(join(dir, "readme.md"), "base\n");
  g("add", "-A");
  g("commit", "-m", "base");
  return dir;
}

function uniq(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

async function seedTicket(title: string) {
  const { actor } = await createActor({ name: uniq("slm-actor"), kind: "human", role: "admin" });
  const project = await createProject({ key: uniq("slm-proj"), name: "SLM" });
  const ticket = await createTicket(actor.id, { projectId: project.id, title });
  return { actorId: actor.id, ticket };
}

type CallRecord = { role: "plan" | "work" | "review"; prompt: string; cwd: string };

let workdir: string;
let sandboxRoot: string;
let scratchDir: string;
let stubPath: string;
let callsLogPath: string;

const realDiskRead = diskSpaceReader.read;

beforeEach(() => {
  workdir = initRepo();
  sandboxRoot = mkdtempSync(join(tmpdir(), "forge-slm-sbx-"));
  scratchDir = mkdtempSync(join(tmpdir(), "forge-slm-stub-"));
  stubPath = join(scratchDir, "step-stub.mjs");
  callsLogPath = join(scratchDir, "calls.jsonl");
  writeFileSync(stubPath, STUB_SOURCE);
  process.env.VIBEOPS_SANDBOX_ROOT = sandboxRoot;
  diskSpaceReader.read = () => ({ freeBytes: 1e12, totalBytes: 2e12 });
});

afterEach(() => {
  delete process.env.VIBEOPS_SANDBOX_ROOT;
  diskSpaceReader.read = realDiskRead;
  rmSync(workdir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  rmSync(sandboxRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  rmSync(scratchDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

function relayConfig(env?: Record<string, string>, opts?: { local?: boolean; timeoutMs?: number }): RelayConfig {
  const agentBase = {
    cmd: [process.execPath, stubPath, "{prompt}", "--model", "{model}"],
    roles: ["plan", "work", "review"],
    env: { STEP_CALLS_LOG: callsLogPath, ...env },
  };
  return {
    workdir,
    agents: {
      fake: {
        ...agentBase,
        models: [{ name: "smart", tier: "expensive", quality: 5 }],
      },
      deepseek: {
        ...agentBase,
        ...(opts?.local !== undefined && { local: opts.local }),
        ...(opts?.timeoutMs !== undefined && { timeoutMs: opts.timeoutMs }),
        models: [{ name: "deepseek-9b", tier: "cheap", quality: 3 }],
      },
      custom: {
        ...agentBase,
        models: [{ name: "deepseek-9b", tier: "cheap", quality: 3 }],
      },
    },
  };
}

function readCalls(): CallRecord[] {
  return readFileSync(callsLogPath, "utf-8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as CallRecord);
}

describe("forge SLM step-by-step runner", () => {
  it("executes multi-step plans one session per step for SLM workers and commits between steps", async () => {
    const { actorId, ticket } = await seedTicket("SLM multi-step");
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id,
      planAgent: "fake",
      workAgent: "deepseek",
      reviewAgent: "fake",
    });
    await awaitRun(runId);

    expect(getRunOutput(runId, 0)?.status).toBe("passed");

    const calls = readCalls();
    const workCalls = calls.filter((c) => c.role === "work");
    const reviewCalls = calls.filter((c) => c.role === "review");
    expect(workCalls).toHaveLength(2);
    expect(reviewCalls).toHaveLength(1);

    const planSliceOf = (prompt: string) =>
      prompt.split("\nPlan:\n")[1]?.split(/\n(?:Memory|Relevant knowledge):/)[0] ?? "";

    const step1Plan = planSliceOf(workCalls[0].prompt);
    expect(step1Plan).toContain("CURRENT TASK: Step 1 of 2 ONLY");
    expect(step1Plan).toContain("Files: src/a.ts");
    expect(step1Plan).not.toContain("src/b.ts");

    expect(workCalls[1].prompt).toContain("CURRENT TASK: Step 2 of 2 ONLY");
    expect(workCalls[1].prompt).toContain("Completed steps: 1");
    expect(workCalls[1].prompt).toContain("Already changed files: src/a.ts");
    expect(workCalls[1].prompt).toContain("Files: src/b.ts");

    const commitSubjects = execFileSync(
      "git",
      ["log", "--format=%s", `main..${branchName(ticket.id)}`],
      { cwd: workdir, encoding: "utf-8" },
    );
    expect(commitSubjects).toContain("(step 1/2)");
    expect(commitSubjects).toContain("(step 2/2)");

    expect(reviewCalls[0].prompt).toContain("src/a.ts");
    expect(reviewCalls[0].prompt).toContain("src/b.ts");
  }, 90_000);

  it("activates step-by-step execution when a custom lane runs a deepseek-9b model", async () => {
    const { actorId, ticket } = await seedTicket("SLM custom model");
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id,
      planAgent: "fake",
      workAgent: "custom",
      workModel: "deepseek-9b",
      reviewAgent: "fake",
    });
    await awaitRun(runId);

    expect(getRunOutput(runId, 0)?.status).toBe("passed");
    const workCalls = readCalls().filter((c) => c.role === "work");
    expect(workCalls).toHaveLength(2);
  });

  it("disables step-by-step execution when forge.slmStepByStep is false", async () => {
    await withSetting("forge.slmStepByStep", "false", async () => {
      const { actorId, ticket } = await seedTicket("SLM step mode disabled");
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id,
        planAgent: "fake",
        workAgent: "deepseek",
        reviewAgent: "fake",
      });
      await awaitRun(runId);

      expect(getRunOutput(runId, 0)?.status).toBe("passed");
      const workCalls = readCalls().filter((c) => c.role === "work");
      expect(workCalls).toHaveLength(1);
      expect(workCalls[0].prompt).not.toContain("CURRENT TASK: Step 1 of 2 ONLY");
      expect(workCalls[0].prompt).toContain("### Step 1: Create module A");
      expect(workCalls[0].prompt).toContain("### Step 2: Create module B");
    });
  });

  it("runs a single full-plan session for non-SLM frontier workers", async () => {
    const { actorId, ticket } = await seedTicket("Frontier single session");
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id,
      planAgent: "fake",
      workAgent: "fake",
      workModel: "smart",
      reviewAgent: "fake",
    });
    await awaitRun(runId);

    expect(getRunOutput(runId, 0)?.status).toBe("passed");
    const workCalls = readCalls().filter((c) => c.role === "work");
    expect(workCalls).toHaveLength(1);
    expect(workCalls[0].prompt).not.toContain("CURRENT TASK: Step 1 of 2 ONLY");
    expect(workCalls[0].prompt).toContain("### Step 1: Create module A");
    expect(workCalls[0].prompt).toContain("### Step 2: Create module B");
  });

  it("runs rework passes once with rework instructions rather than step-by-step", async () => {
    const { actorId, ticket } = await seedTicket("SLM rework single pass");
    const sbx = await ensureSandbox(workdir, ticket.id);
    mkdirSync(join(sbx, "src"), { recursive: true });
    writeFileSync(join(sbx, "src", "a.ts"), "export const a = 1;\n");
    await forgeCommit(ticket.id, "prior step 1");

    await addComment(actorId, ticket.id, MULTI_STEP_PLAN, "plan");
    await addComment(actorId, ticket.id, "Fix src/b.ts export.\nVERDICT: FAIL\n- implement src/b.ts", "review");
    await updateTicket(actorId, ticket.id, ticket.version, { status: "planned" });

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id,
      planAgent: "fake",
      workAgent: "deepseek",
      reviewAgent: "fake",
    });
    await awaitRun(runId);

    expect(getRunOutput(runId, 0)?.status).toBe("passed");
    const workCalls = readCalls().filter((c) => c.role === "work");
    expect(workCalls).toHaveLength(1);
    expect(workCalls[0].prompt).toContain("REWORK INSTRUCTIONS");
    expect(workCalls[0].prompt).toContain("Fix src/b.ts export.");
    expect(workCalls[0].prompt).not.toContain("CURRENT TASK: Step 1 of 2 ONLY");
  });

  it("slmPlanViolation flags stray edits and missing numbered steps only for SLM workers", () => {
    expect(slmPlanViolation(false, true, "Summary without steps", ["src/a.ts"])).toBeNull();
    expect(slmPlanViolation(true, false, MULTI_STEP_PLAN, ["src/a.ts"])).toContain("modified files in its read-only view");
    expect(slmPlanViolation(true, true, "Summary without numbered steps\nFiles: src/a.ts, src/b.ts, src/c.ts", [])).toContain("did not output numbered steps");
    expect(slmPlanViolation(true, true, MULTI_STEP_PLAN, [])).toBeNull();
    // One step is enough when the planner names at most two files, also when the sizing rule called the ticket too big.
    expect(slmPlanViolation(true, true, "1. Change `src/a.ts` and its test.\n\nFiles: src/a.ts, tests/a.test.ts", [])).toBeNull();
    expect(slmPlanViolation(true, true, "1. Change everything.\n\nFiles: src/a.ts, src/b.ts, src/c.ts", [])).toContain("did not output numbered steps");
    expect(slmPlanViolation(true, true, "Change it.\n\nFiles: src/a.ts", [])).toContain("did not output numbered steps");
  });

  it("stops a step that exceeds forge.slmStepTimeoutMs and settles failed without running later steps", async () => {
    await withSetting("forge.slmStepTimeoutMs", "1500", async () => {
      const { actorId, ticket } = await seedTicket("SLM step timeout");
      const { runId } = await startPipeline(actorId, relayConfig({ STEP_PLAN: "3", STEP_HANG: "2" }), {
        ticketId: ticket.id,
        planAgent: "fake",
        workAgent: "deepseek",
        reviewAgent: "fake",
      });
      await awaitRun(runId);

      const out = getRunOutput(runId, 0);
      expect(out?.status).toBe("failed");
      expect(out?.chunk).toContain("step 2/3");
      expect(out?.chunk).toContain("2s");
      expect(out?.chunk).toContain("forge.slmStepTimeoutMs");

      const workCalls = readCalls().filter((c) => c.role === "work");
      expect(workCalls).toHaveLength(2);

      const commitSubjects = execFileSync(
        "git",
        ["log", "--format=%s", `main..${branchName(ticket.id)}`],
        { cwd: workdir, encoding: "utf-8" },
      );
      expect(commitSubjects).toContain("(step 1/3)");
    });
  });

  it("finishes all steps within forge.slmStepTimeoutMs exactly as today", async () => {
    await withSetting("forge.slmStepTimeoutMs", "600000", async () => {
      const { actorId, ticket } = await seedTicket("SLM steps within budget");
      const { runId } = await startPipeline(actorId, relayConfig({ STEP_PLAN: "3" }), {
        ticketId: ticket.id,
        planAgent: "fake",
        workAgent: "deepseek",
        reviewAgent: "fake",
      });
      await awaitRun(runId);

      expect(getRunOutput(runId, 0)?.status).toBe("passed");
      const workCalls = readCalls().filter((c) => c.role === "work");
      expect(workCalls).toHaveLength(3);

      const commitSubjects = execFileSync(
        "git",
        ["log", "--format=%s", `main..${branchName(ticket.id)}`],
        { cwd: workdir, encoding: "utf-8" },
      );
      expect(commitSubjects).toContain("(step 3/3)");
    });
  });

  it("slmStepTimeoutMs defaults to 30 minutes and caps at the agent timeout", () => {
    expect(slmStepTimeoutMs(null, 7_200_000)).toBe(1_800_000);
    expect(slmStepTimeoutMs("abc", 7_200_000)).toBe(1_800_000);
    expect(slmStepTimeoutMs("0", 7_200_000)).toBe(1_800_000);
    expect(slmStepTimeoutMs("1500", 7_200_000)).toBe(1500);
    expect(slmStepTimeoutMs("9000000", 7_200_000)).toBe(7_200_000);
  });

  it("SLM plan prompt forbids steps that end on a failing test", async () => {
    const { actorId, ticket } = await seedTicket("SLM no red step");
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id,
      planAgent: "fake",
      workAgent: "deepseek",
      reviewAgent: "fake",
    });
    await awaitRun(runId);

    const planCall = readCalls().find((c) => c.role === "plan");
    expect(planCall).toBeDefined();
    expect(planCall!.prompt).toContain(SLM_NO_RED_STEP_RULE);
    expect(planCall!.prompt.toLowerCase()).toContain("same step");
    expect(planCall!.prompt).toContain("no step may expect a failing test");
  });

  it("SLM plan prompt forbids steps that only run the test suite", async () => {
    const { actorId, ticket } = await seedTicket("SLM no test-only step");
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id,
      planAgent: "fake",
      workAgent: "deepseek",
      reviewAgent: "fake",
    });
    await awaitRun(runId);

    const planCall = readCalls().find((c) => c.role === "plan");
    expect(planCall).toBeDefined();
    expect(planCall!.prompt).toContain(SLM_NO_TEST_ONLY_STEP_RULE);
    expect(planCall!.prompt).toContain("Every step changes files");
    expect(planCall!.prompt).toContain("that step's own test file");
    expect(planCall!.prompt).toContain("No step may exist only to run the full test suite, the test lane or a typecheck");
  });

  it("non-SLM plan prompt omits the no-failing-step rule", async () => {
    const { actorId, ticket } = await seedTicket("Non-SLM omits red step rule");
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id,
      planAgent: "fake",
      workAgent: "fake",
      workModel: "smart",
      reviewAgent: "fake",
    });
    await awaitRun(runId);

    const planCall = readCalls().find((c) => c.role === "plan");
    expect(planCall).toBeDefined();
    expect(planCall!.prompt).not.toContain(SLM_NO_RED_STEP_RULE);
  });

  it("non-SLM plan prompt omits the test-only-step rule", async () => {
    const { actorId, ticket } = await seedTicket("Non-SLM omits test-only step rule");
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id,
      planAgent: "fake",
      workAgent: "fake",
      workModel: "smart",
      reviewAgent: "fake",
    });
    await awaitRun(runId);

    const planCall = readCalls().find((c) => c.role === "plan");
    expect(planCall).toBeDefined();
    expect(planCall!.prompt).not.toContain("No step may exist only to run the full test suite");
  });

  it("SLM correction text carries the no-failing-step rule", () => {
    const correction = slmCorrection("x");
    expect(correction).toContain(SLM_NO_RED_STEP_RULE);
    expect(correction).toContain(SLM_NO_TEST_ONLY_STEP_RULE);
    expect(correction).toContain("Files: ...");
    expect(correction).toContain("[CORRECTION:");
    expect(slmStepDirective(false)).toBe("");
    expect(slmStepDirective(true)).toContain(SLM_NO_RED_STEP_RULE);
    expect(slmStepDirective(true)).toContain(SLM_NO_TEST_ONLY_STEP_RULE);
  });

  it("gives a busy step more time while it keeps changing files", async () => {
    await withSetting("forge.slmStepTimeoutMs", "3000", async () => {
      const { actorId, ticket } = await seedTicket("SLM busy step extends");
      const { runId } = await startPipeline(
        actorId,
        relayConfig({ STEP_PLAN: "3", STEP_BUSY: "writes" }, { local: true }),
        { ticketId: ticket.id, planAgent: "fake", workAgent: "deepseek", reviewAgent: "fake" },
      );
      await awaitRun(runId);

      const out = getRunOutput(runId, 0);
      expect(out?.status).toBe("passed");
      expect(out?.chunk).toContain("still making progress");
      const workCalls = readCalls().filter((c) => c.role === "work");
      expect(workCalls).toHaveLength(3);
    });
  }, 60_000);

  it("ends a step that only prints text at its time", async () => {
    await withSetting("forge.slmStepTimeoutMs", "3000", async () => {
      const { actorId, ticket } = await seedTicket("SLM silent step timeout");
      const started = Date.now();
      const { runId } = await startPipeline(
        actorId,
        relayConfig({ STEP_PLAN: "3", STEP_BUSY: "silent" }, { local: true }),
        { ticketId: ticket.id, planAgent: "fake", workAgent: "deepseek", reviewAgent: "fake" },
      );
      await awaitRun(runId);
      const elapsed = Date.now() - started;

      const out = getRunOutput(runId, 0);
      expect(out?.status).toBe("failed");
      expect(out?.chunk).toContain("no change in the last");
      expect(out?.chunk).toContain("forge.slmStepTimeoutMs");
      expect(elapsed).toBeLessThan(15_000);
    });
  }, 60_000);

  it("ends a step that goes on for ever at the limit of the lane", async () => {
    await withSetting("forge.slmStepTimeoutMs", "3000", async () => {
      const { actorId, ticket } = await seedTicket("SLM forever step lane cap");
      const started = Date.now();
      const { runId } = await startPipeline(
        actorId,
        relayConfig({ STEP_PLAN: "3", STEP_BUSY: "forever" }, { local: true, timeoutMs: 6000 }),
        { ticketId: ticket.id, planAgent: "fake", workAgent: "deepseek", reviewAgent: "fake" },
      );
      await awaitRun(runId);
      const elapsed = Date.now() - started;

      const out = getRunOutput(runId, 0);
      expect(out?.status).toBe("failed");
      expect(out?.chunk).toContain("time budget");
      expect(elapsed).toBeLessThan(15_000);
    });
  }, 60_000);

  it("the next round begins with the ended step", async () => {
    await withSetting("forge.slmStepTimeoutMs", "1500", async () => {
      const { actorId, ticket } = await seedTicket("SLM resume at ended step");
      const first = await startPipeline(
        actorId,
        relayConfig({ STEP_PLAN: "3", STEP_HANG: "2" }, { local: true }),
        { ticketId: ticket.id, planAgent: "fake", workAgent: "deepseek", reviewAgent: "fake" },
      );
      await awaitRun(first.runId);
      expect(getRunOutput(first.runId, 0)?.status).toBe("failed");

      const beforeCount = readCalls().length;
      const second = await startPipeline(
        actorId,
        relayConfig({ STEP_PLAN: "3" }, { local: true }),
        { ticketId: ticket.id, planAgent: "fake", workAgent: "deepseek", reviewAgent: "fake", resumeStage: "work" },
      );
      await awaitRun(second.runId);

      expect(getRunOutput(second.runId, 0)?.status).toBe("passed");
      const round2Work = readCalls().slice(beforeCount).filter((c) => c.role === "work");
      expect(round2Work.length).toBeGreaterThanOrEqual(2);
      expect(round2Work[0].prompt).toContain("Step 2 of 3 ONLY");
      for (const call of round2Work) {
        expect(call.prompt).not.toContain("Step 1 of 3 ONLY");
      }
    });
  }, 60_000);

  it("lanes that are not local keep the fixed time", async () => {
    await withSetting("forge.slmStepTimeoutMs", "3000", async () => {
      const { actorId, ticket } = await seedTicket("Non-local SLM keeps fixed time");
      const { runId } = await startPipeline(
        actorId,
        relayConfig({ STEP_PLAN: "3", STEP_BUSY: "writes" }),
        { ticketId: ticket.id, planAgent: "fake", workAgent: "custom", workModel: "deepseek-9b", reviewAgent: "fake" },
      );
      await awaitRun(runId);

      const out = getRunOutput(runId, 0);
      expect(out?.status).toBe("failed");
      expect(out?.chunk).not.toContain("still making progress");
    });
  }, 60_000);

  it("completedStepCount counts only the contiguous committed prefix matching total", () => {
    expect(completedStepCount([
      "forge: WIP (step 2/3) (timed out) Title",
      "forge: Title (step 1/3)",
    ], 3)).toBe(1);
    expect(completedStepCount([
      "forge: Title (step 3/3)",
      "forge: Title (step 1/3)",
    ], 3)).toBe(1);
    expect(completedStepCount([
      "forge: Title (step 1/2)",
    ], 3)).toBe(0);
    expect(completedStepCount([
      "forge: Title (step 2/3)",
      "forge: Title (step 1/3)",
    ], 3)).toBe(2);
  });

  it("testsRecovered detects failed summary followed by passed summary", () => {
    expect(testsRecovered("Tests 1 failed | 2 passed (3)\nTests 3 passed (3)")).toBe(true);
    expect(testsRecovered("Tests 3 passed (3)")).toBe(false);
    expect(testsRecovered("Tests 1 failed (1)")).toBe(false);
    expect(testsRecovered("Tests 1 failed | 2 passed (3)")).toBe(false);
  });
});

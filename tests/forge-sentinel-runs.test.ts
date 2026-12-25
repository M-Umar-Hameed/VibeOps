import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { startPipeline, awaitRun, getRunOutput } from "../src/forge/runs.js";
import { settle, type Run } from "../src/forge/run-state.js";
import { lastVerdict } from "../src/api/forge-routes.js";
import { createActor } from "../src/services/actors.js";
import { createProject } from "../src/services/projects.js";
import { createTicket } from "../src/services/tickets.js";
import { withSetting } from "./helpers/settings.js";
import type { RelayConfig } from "../src/relay/config.js";

process.env.EMBED_PROVIDER = "fake";

const __dirname = dirname(fileURLToPath(import.meta.url));
const FAKE_AGENT = join(__dirname, "fixtures", "fake-agent.mjs");

function initRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "forge-sentinel-base-"));
  const g = (...a: string[]) => execFileSync("git", a, { cwd: dir });
  g("init", "-b", "main"); g("config", "user.email", "t@t"); g("config", "user.name", "t");
  writeFileSync(join(dir, "readme.md"), "base\n");
  g("add", "-A"); g("commit", "-m", "base");
  return dir;
}
function uniq(p: string) { return `${p}-${Date.now()}-${Math.random().toString(36).slice(2)}`; }
async function seedTicket(title: string) {
  const { actor } = await createActor({ name: uniq("sen-actor"), kind: "human", role: "admin" });
  const project = await createProject({ key: uniq("sen-proj"), name: "Forge" });
  const ticket = await createTicket(actor.id, { projectId: project.id, title });
  return { actorId: actor.id, ticket };
}

let workdir: string, sandboxRoot: string, sensitiveDir: string;

beforeEach(() => {
  // Clean env vars that might bleed from parallel test files
  delete process.env.FAKE_SCRIPT;
  delete process.env.FAKE_COUNTER_FILE;
  delete process.env.FAKE_WRITE_ABS;
  workdir = initRepo();
  sandboxRoot = mkdtempSync(join(tmpdir(), "forge-sentinel-sbx-"));
  sensitiveDir = mkdtempSync(join(tmpdir(), "forge-sentinel-app-"));
  process.env.VIBEOPS_SANDBOX_ROOT = sandboxRoot;
});
afterEach(() => {
  delete process.env.VIBEOPS_SANDBOX_ROOT;
  delete process.env.FAKE_SCRIPT; delete process.env.FAKE_COUNTER_FILE; delete process.env.FAKE_WRITE_ABS;
  rmSync(workdir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  rmSync(sandboxRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  rmSync(sensitiveDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

// Pass FAKE_* vars via agent.env to avoid env-var contamination from parallel
// test files that also use fake-agent.mjs with different scripts.
function config(opts: { script: string; counterFile: string; writeAbs?: string; writeStage?: string }): RelayConfig {
  const env: Record<string, string> = {
    FAKE_SCRIPT: opts.script,
    FAKE_COUNTER_FILE: opts.counterFile,
    FAKE_WRITE: "1",
  };
  if (opts.writeAbs) env.FAKE_WRITE_ABS = opts.writeAbs;
  if (opts.writeStage) env.FAKE_WRITE_ABS_STAGE = opts.writeStage;
  return {
    workdir,
    agents: {
      fake: { cmd: [process.execPath, FAKE_AGENT, "{prompt}"], roles: ["plan", "work", "review"], env },
    },
  };
}

describe("forge sandbox-escape sentinel (integration through runs.ts)", () => {
  it("reproduction: a work stage overwriting the installed server payload is reverted, surfaced, and fails the run", async () => {
    const { actorId, ticket } = await seedTicket("sentinel repro");
    // Stand in for %LOCALAPPDATA%\\VibeOps\\resources\\server\\server.mjs
    const installed = join(sensitiveDir, "server.mjs");
    writeFileSync(installed, "GOOD SERVER PAYLOAD\n");
    const counterFile = join(sensitiveDir, "ctr.txt");

    await withSetting("forge.sensitivePaths", JSON.stringify([installed]), async () => {
      const { runId } = await startPipeline(actorId, config({
        script: "plan,work,review-pass", counterFile, writeAbs: installed
      }), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(runId);
      const out = getRunOutput(runId, 0);
      expect(out?.status).toBe("failed");
      expect(out?.chunk).toContain("SANDBOX-ESCAPE");
      expect(out?.chunk).toContain(installed);
    });

    expect(readFileSync(installed, "utf-8")).toBe("GOOD SERVER PAYLOAD\n"); // reverted
  });

  it("a clean work stage that does not escape passes untouched", async () => {
    const { actorId, ticket } = await seedTicket("sentinel clean");
    const installed = join(sensitiveDir, "server.mjs");
    writeFileSync(installed, "GOOD SERVER PAYLOAD\n");
    const counterFile = join(sensitiveDir, "ctr.txt");
    // no writeAbs -> no escape

    await withSetting("forge.sensitivePaths", JSON.stringify([installed]), async () => {
      const { runId } = await startPipeline(actorId, config({
        script: "plan,work,review-pass", counterFile
      }), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(runId);
      const out = getRunOutput(runId, 0);
      expect(out?.status).toBe("passed");
      expect(out?.chunk ?? "").not.toContain("SANDBOX-ESCAPE");
    });
    expect(readFileSync(installed, "utf-8")).toBe("GOOD SERVER PAYLOAD\n");
  });

  it("a work stage overwriting relay.json is reverted, surfaced, and fails the run", async () => {
    const { actorId, ticket } = await seedTicket("sentinel relay.json");
    // Stand in for ~/.vibeops/relay.json (the argv source for later runs).
    const relay = join(sensitiveDir, "relay.json");
    writeFileSync(relay, "GOOD RELAY CONFIG\n");
    const counterFile = join(sensitiveDir, "ctr.txt");

    await withSetting("forge.sensitivePaths", JSON.stringify([relay]), async () => {
      const { runId } = await startPipeline(actorId, config({
        script: "plan,work,review-pass", counterFile, writeAbs: relay
      }), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(runId);
      const out = getRunOutput(runId, 0);
      expect(out?.status).toBe("failed");
      expect(out?.chunk).toContain("SANDBOX-ESCAPE");
      expect(out?.chunk).toContain(relay);
    });

    expect(readFileSync(relay, "utf-8")).toBe("GOOD RELAY CONFIG\n"); // reverted
  });

  it("with VIBEOPS_HOME elsewhere, a changed relay.json in the user's home is restored and fails the run", async () => {
    const { actorId, ticket } = await seedTicket("sentinel relay.json in the user's home");
    const keys = ["HOME", "USERPROFILE", "VIBEOPS_HOME", "VIBEOPS_RELAY_CONFIG"];
    const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    const userHome = join(sensitiveDir, "user");
    const relay = join(userHome, ".vibeops", "relay.json");
    mkdirSync(join(userHome, ".vibeops"), { recursive: true });
    writeFileSync(relay, "GOOD RELAY CONFIG\n");
    Object.assign(process.env, { HOME: userHome, USERPROFILE: userHome, VIBEOPS_HOME: join(sensitiveDir, "data") });
    delete process.env.VIBEOPS_RELAY_CONFIG;
    try {
      const { runId } = await startPipeline(actorId, config({
        script: "plan,work,review-pass", counterFile: join(sensitiveDir, "ctr.txt"), writeAbs: relay,
      }), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(runId);
      const out = getRunOutput(runId, 0);
      expect(out?.status).toBe("failed");
      expect(out?.chunk).toContain("SANDBOX-ESCAPE");
    } finally {
      for (const k of keys) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    }
    expect(readFileSync(relay, "utf-8")).toBe("GOOD RELAY CONFIG\n");
  });

  it("a change made during review fails the run and blocks promote", async () => {
    const { actorId, ticket } = await seedTicket("sentinel review");
    const relay = join(sensitiveDir, "relay.json");
    writeFileSync(relay, "GOOD RELAY CONFIG\n");

    await withSetting("forge.sensitivePaths", JSON.stringify([relay]), async () => {
      const { runId } = await startPipeline(actorId, config({
        script: "plan,work,review-pass", counterFile: join(sensitiveDir, "ctr.txt"), writeAbs: relay, writeStage: "review",
      }), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(runId);
      const out = getRunOutput(runId, 0);
      expect(out?.status).toBe("failed");
      expect(out?.chunk).toContain("SANDBOX-ESCAPE");
      expect(out?.chunk).toContain(relay);
    });

    expect(readFileSync(relay, "utf-8")).toBe("GOOD RELAY CONFIG\n");
    expect(await lastVerdict(ticket.id)).toBe("fail"); // the stored PASS review must not unlock promote
  });

  it("a run that is rejected before review still restores a changed file", async () => {
    const { ticket } = await seedTicket("sentinel settle");
    const run = {
      id: randomUUID(), ticketId: ticket.id, agents: { plan: "fake", work: "fake", review: "fake" }, stage: "work",
      status: "running", output: "", startedAt: new Date().toISOString(), stopped: false, done: Promise.resolve(),
      logPath: join(sensitiveDir, "run.log"), settleGuard: () => ["hooks/pre-commit (added; removed)"],
    } as unknown as Run;
    settle(run, "rejected");
    await run.persisted;
    expect(run.status).toBe("failed");
    expect(run.cause).toBe("sandbox_escape");
    expect(run.causeDetail).toBe("sandbox escape: hooks/pre-commit (added; removed) changed while the run was active");
    expect(run.output).toContain("hooks/pre-commit");
  });
});

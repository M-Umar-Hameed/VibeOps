import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { and, eq } from "drizzle-orm";
import { startPipeline, stopRun, awaitRun, getRunOutput } from "../src/forge/runs.js";
import { createActor } from "../src/services/actors.js";
import { createProject } from "../src/services/projects.js";
import { createTicket } from "../src/services/tickets.js";
import { db } from "../src/db/client.js";
import { aiUsageLogs } from "../src/db/schema.js";
import type { RelayConfig } from "../src/relay/config.js";

process.env.EMBED_PROVIDER = "fake";

// Controllable stub of the SDK. Hoisted so the vi.mock factory can close over it.
const sdkState = vi.hoisted(() => ({
  mode: "success" as "success" | "hang" | "crash",
  aborted: false,
  started: false,
  writeFile: false,
  workerText: "REPORT: did the work",
  sdkErrors: ["only prompt commands are supported in streaming mode"] as string[],
  limit: false,
  reviewReports: [] as string[],
}));

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: (args: any) => {
    sdkState.started = true;
    const signal = args?.options?.abortController?.signal;
    signal?.addEventListener("abort", () => { sdkState.aborted = true; });
    return {
      async *[Symbol.asyncIterator]() {
        if (sdkState.writeFile) {
          writeFileSync(join(args.options.cwd, "forge-made.txt"), "sdk wrote\n");
        }
        if (sdkState.mode === "hang") {
          await new Promise<void>((resolve) => {
            if (signal?.aborted) return resolve();
            signal?.addEventListener("abort", () => resolve());
          });
          return;
        }
        if (sdkState.mode === "crash") {
          yield { type: "assistant", message: { content: [{ type: "text", text: sdkState.workerText }] } };
          yield {
            type: "result", subtype: "error_during_execution", is_error: true,
            errors: sdkState.sdkErrors, permission_denials: [],
            usage: { input_tokens: 10, output_tokens: 1 }, total_cost_usd: 0,
          };
          return;
        }
        yield { type: "assistant", message: { content: [{ type: "text", text: sdkState.workerText }] } };
        yield {
          type: "result", subtype: "success", is_error: false,
          usage: { input_tokens: 900, output_tokens: 100 }, total_cost_usd: 0.0123,
        };
      },
    };
  },
}));

vi.mock("../src/relay/prompts.js", async (orig) => {
  const m = await orig<typeof import("../src/relay/prompts.js")>();
  return { ...m, composeReviewPrompt: (a: Parameters<typeof m.composeReviewPrompt>[0]) => { sdkState.reviewReports.push(a.report); return m.composeReviewPrompt(a); } };
});

vi.mock("../src/relay/accounts.js", async (orig) => {
  const m = await orig<typeof import("../src/relay/accounts.js")>();
  return { ...m, settleAccountResult: async (...a: Parameters<typeof m.settleAccountResult>) => {
    const r = await m.settleAccountResult(...a);
    return sdkState.limit ? { ...r, limit: { until: "2099-01-01T00:00:00.000Z" } } : r;
  } };
});

const __dirname = dirname(fileURLToPath(import.meta.url));
const FAKE_AGENT = join(__dirname, "fixtures", "fake-agent.mjs");

function initRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "forge-sdk-base-"));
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
  const { actor } = await createActor({ name: uniq("sdk-actor"), kind: "human", role: "admin" });
  const project = await createProject({ key: uniq("sdk-proj"), name: "Forge" });
  const ticket = await createTicket(actor.id, { projectId: project.id, title });
  return { actorId: actor.id, ticket };
}

let workdir: string;
let sandboxRoot: string;
let counterDir: string;
let counterFile: string;

beforeEach(() => {
  // Clear FAKE_* env vars that might bleed from parallel test files using fake-agent.mjs.
  // Even though we pass FAKE_SCRIPT via agent.env, the cleanup ensures no stale state.
  delete process.env.FAKE_SCRIPT;
  delete process.env.FAKE_COUNTER_FILE;
  delete process.env.FAKE_WRITE_ABS;
  workdir = initRepo();
  sandboxRoot = mkdtempSync(join(tmpdir(), "forge-sdk-sbx-"));
  process.env.VIBEOPS_SANDBOX_ROOT = sandboxRoot;
  counterDir = mkdtempSync(join(tmpdir(), "forge-sdk-ctr-"));
  counterFile = join(counterDir, "counter.txt");
  process.env.CLAUDE_CODE_OAUTH_TOKEN = "test-token";
  sdkState.mode = "success";
  sdkState.aborted = false;
  sdkState.started = false;
  sdkState.writeFile = false;
  sdkState.workerText = "REPORT: did the work";
  sdkState.sdkErrors = ["only prompt commands are supported in streaming mode"];
  sdkState.limit = false;
  sdkState.reviewReports.length = 0;
});

afterEach(() => {
  delete process.env.VIBEOPS_SANDBOX_ROOT;
  delete process.env.FAKE_SCRIPT;
  delete process.env.FAKE_COUNTER_FILE;
  delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
  rmSync(workdir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  rmSync(sandboxRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  rmSync(counterDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

// Pass FAKE_SCRIPT via agent.env to avoid env-var contamination from parallel
// test files that also use fake-agent.mjs with different scripts.
function relayConfig(script: string): RelayConfig {
  return {
    workdir,
    agents: {
      fake: {
        cmd: [process.execPath, FAKE_AGENT, "{prompt}", "--model", "{model}"],
        roles: ["plan", "work", "review"],
        models: [{ name: "fast", tier: "free", quality: 2 }, { name: "smart", tier: "expensive", quality: 5 }],
        env: { FAKE_SCRIPT: script, FAKE_COUNTER_FILE: counterFile },
      },
      sdkw: { type: "sdk", roles: ["work"], cmd: [] },
    },
  };
}

async function waitForStage(runId: string, stage: string, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (getRunOutput(runId, 0)?.stage === stage) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`timed out waiting for stage "${stage}"`);
}

describe("forge SDK lane (integration through runs.ts)", () => {
  it("persists real SDK tokens and cost for the work stage (no live call)", async () => {
    const { actorId, ticket } = await seedTicket("SDK telemetry path");
    sdkState.writeFile = true;

    const { runId } = await startPipeline(actorId, relayConfig("plan,review-pass"), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "sdkw", reviewAgent: "fake",
    });
    await awaitRun(runId);

    expect(getRunOutput(runId, 0)?.status).toBe("passed");

    const [row] = await db.select().from(aiUsageLogs)
      .where(and(eq(aiUsageLogs.ticketId, ticket.id), eq(aiUsageLogs.model, "work")));
    expect(row).toBeTruthy();
    expect(row.provider).toBe("sdkw");
    expect(row.tokens).toBe(1000);   // 900 + 100 real usage, not outputChars/4 estimate
    expect(row.cost).toBe(12300);    // round(0.0123 * 1e6)
  });

  it("stopRun aborts the in-loop sdk work stage via its AbortController", async () => {
    const { actorId, ticket } = await seedTicket("SDK stop path");
    sdkState.mode = "hang";

    const { runId } = await startPipeline(actorId, relayConfig("plan"), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "sdkw", reviewAgent: "fake",
    });

    await waitForStage(runId, "work");
    // query() is invoked only after runAgentSdk wires onAbort -> run.abort, so
    // started === true guarantees stopRun will find an abort handle.
    while (!sdkState.started) await new Promise((r) => setTimeout(r, 10));

    expect(await stopRun(runId)).toBe(true);
    await awaitRun(runId);

    expect(sdkState.aborted).toBe(true);           // abort path fired (not killTree; sdk has no child)
    expect(getRunOutput(runId, 0)?.status).toBe("stopped");
  }, 15_000);

  it("benign sdk error with saved diff continues to review with crash notice", async () => {
    const { actorId, ticket } = await seedTicket("SDK benign crash recovery");
    sdkState.mode = "crash";
    sdkState.writeFile = true;

    const { runId } = await startPipeline(actorId, relayConfig("plan,review-pass"), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "sdkw", reviewAgent: "fake",
    });
    await awaitRun(runId);

    expect(getRunOutput(runId, 0)?.status).toBe("passed");
    expect(sdkState.reviewReports.some(r => r.startsWith("WORKER CRASHED before finishing (only prompt commands are supported in streaming mode)"))).toBe(true);
  }, 15_000);

  it("benign sdk error with limit set fails without review", async () => {
    const { actorId, ticket } = await seedTicket("SDK crash with limit");
    sdkState.mode = "crash";
    sdkState.writeFile = true;
    sdkState.limit = true;

    const { runId } = await startPipeline(actorId, relayConfig("plan,review-pass"), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "sdkw", reviewAgent: "fake",
    });
    await awaitRun(runId);

    expect(getRunOutput(runId, 0)?.status).toBe("failed");
    expect(sdkState.reviewReports.length).toBe(0);
  }, 15_000);

  it("benign sdk error without saved diff fails without review", async () => {
    const { actorId, ticket } = await seedTicket("SDK crash no diff");
    sdkState.mode = "crash";
    sdkState.writeFile = false;

    const { runId } = await startPipeline(actorId, relayConfig("plan,review-pass"), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "sdkw", reviewAgent: "fake",
    });
    await awaitRun(runId);

    expect(getRunOutput(runId, 0)?.status).toBe("failed");
    expect(sdkState.reviewReports.length).toBe(0);
  }, 15_000);

  it("phrase in worker text without marker line fails without review", async () => {
    const { actorId, ticket } = await seedTicket("SDK crash marker required");
    sdkState.mode = "crash";
    sdkState.writeFile = true;
    sdkState.workerText = "only prompt commands are supported in streaming mode";
    sdkState.sdkErrors = ["something else"];

    const { runId } = await startPipeline(actorId, relayConfig("plan,review-pass"), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "sdkw", reviewAgent: "fake",
    });
    await awaitRun(runId);

    expect(getRunOutput(runId, 0)?.status).toBe("failed");
    expect(sdkState.reviewReports.length).toBe(0);
  }, 15_000);
});

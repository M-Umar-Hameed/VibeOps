import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, writeFileSync, existsSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { eq } from "drizzle-orm";
import { startPipeline, awaitRun, getRunOutput } from "../src/forge/runs.js";
import { diskSpaceReader } from "../src/forge/sandbox.js";
import { createActor } from "../src/services/actors.js";
import { createProject } from "../src/services/projects.js";
import { createTicket } from "../src/services/tickets.js";
import { listComments } from "../src/services/comments.js";
import { db } from "../src/db/client.js";
import { forgeRuns, syncLinks } from "../src/db/schema.js";
import type { RelayConfig } from "../src/relay/config.js";

process.env.EMBED_PROVIDER = "fake";
vi.setConfig({ testTimeout: 60_000 });

const __dirname = dirname(fileURLToPath(import.meta.url));
const FAKE_AGENT = join(__dirname, "fixtures", "fake-agent.mjs");

function initRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "forge-asked-base-"));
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
  const { actor } = await createActor({ name: uniq("forge-actor"), kind: "human", role: "admin" });
  const project = await createProject({ key: uniq("forge-proj"), name: "Forge" });
  const ticket = await createTicket(actor.id, { projectId: project.id, title });
  return { actorId: actor.id, ticket };
}

let workdir: string;
let sandboxRoot: string;
let counterDir: string;
let counterFile: string;
let promptOut: string;

const realDiskRead = diskSpaceReader.read;

beforeEach(() => {
  workdir = initRepo();
  sandboxRoot = mkdtempSync(join(tmpdir(), "forge-asked-sbx-"));
  process.env.VIBEOPS_SANDBOX_ROOT = sandboxRoot;
  counterDir = mkdtempSync(join(tmpdir(), "forge-asked-ctr-"));
  counterFile = join(counterDir, "counter.txt");
  promptOut = join(counterDir, "prompt.txt");
  // The fake writes its prompt only for the review call, so the file exists only when a reviewer ran.
  process.env.FAKE_PROMPT_OUT = promptOut;
  process.env.FAKE_PROMPT_MODE = "review-pass";
  diskSpaceReader.read = () => ({ freeBytes: 1e12, totalBytes: 2e12 });
});

afterEach(() => {
  for (const k of ["VIBEOPS_SANDBOX_ROOT", "FAKE_SCRIPT", "FAKE_COUNTER_FILE", "FAKE_WRITE", "FAKE_OUTSIDE", "FAKE_OUTSIDE_FILE", "FAKE_PROMPT_OUT", "FAKE_PROMPT_MODE"]) {
    delete process.env[k];
  }
  diskSpaceReader.read = realDiskRead;
  for (const d of [workdir, sandboxRoot, counterDir]) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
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

// The plan names forge-made.txt; the work call writes it, then the outside-files fixture acts.
function setScript(script: string): void {
  if (existsSync(counterFile)) rmSync(counterFile);
  process.env.FAKE_SCRIPT = script;
  process.env.FAKE_COUNTER_FILE = counterFile;
  process.env.FAKE_WRITE = "1";
}

async function start(title: string, script: string) {
  const { actorId, ticket } = await seedTicket(title);
  setScript(script);
  const { runId } = await startPipeline(actorId, relayConfig(), {
    ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
  });
  return { ticket, runId };
}

// Persistence is fire-and-forget, so the row can land a tick after awaitRun resolves.
async function waitForPersistedRun(runId: string, timeoutMs = 20_000) {
  const t0 = Date.now();
  for (;;) {
    const [row] = await db.select().from(forgeRuns).where(eq(forgeRuns.id, runId));
    if (row && row.status !== "running") return row;
    if (Date.now() - t0 > timeoutMs) throw new Error(`timed out waiting for persisted run ${runId}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function lastReviewBody(ticketId: string): Promise<string> {
  return [...(await listComments(ticketId))].reverse().find((c) => c.kind === "review")?.body ?? "";
}

describe("a file the worker asks for, outside the plan", () => {
  it("a file with a reason goes to the reviewer and passes", async () => {
    process.env.FAKE_OUTSIDE = "need";
    const { ticket, runId } = await start("Asked file passes", "plan-files-ok,work,work,review-pass");
    await awaitRun(runId);
    const chunk = getRunOutput(runId, 0)?.chunk ?? "";
    expect(chunk).toContain("forge: the worker asks for files the plan did not name: outside-extra.txt; the reviewer decides");
    expect(chunk).not.toContain("file(s) outside the plan-declared set");
    expect(getRunOutput(runId, 0)?.status).toBe("passed");
    expect((await lastReviewBody(ticket.id)).endsWith("Files outside of the plan, accepted by the reviewer: outside-extra.txt")).toBe(true);
  });

  it("the reviewer's FAIL refuses a file with a reason", async () => {
    process.env.FAKE_OUTSIDE = "need";
    const { ticket, runId } = await start("Asked file refused", "plan-files-ok,work,work,review-fail-asked");
    await awaitRun(runId);
    expect(getRunOutput(runId, 0)?.status).toBe("rejected");
    expect((await lastReviewBody(ticket.id)).endsWith("Files outside of the plan, refused: outside-extra.txt")).toBe(true);
  });

  it("a file without a reason blocks at the gate as today", async () => {
    process.env.FAKE_OUTSIDE = "keep";
    const { ticket, runId } = await start("Outside file kept", "plan-files-ok,work,work,review-pass");
    await awaitRun(runId);
    expect(getRunOutput(runId, 0)?.status).toBe("rejected");
    expect(await lastReviewBody(ticket.id)).toContain("File(s) outside the plan-declared set: outside-extra.txt");
  });

  it("a protected file with a reason stops the run before review", async () => {
    process.env.FAKE_OUTSIDE = "need";
    process.env.FAKE_OUTSIDE_FILE = "package.json";
    const { runId } = await start("Protected asked file", "plan-files-ok,work,work,review-pass");
    const persisted = await waitForPersistedRun(runId);
    expect(persisted.status).toBe("failed");
    expect(persisted.cause).toBe("gate");
    expect(persisted.causeDetail).toContain("package.json: shared helper");
    expect(existsSync(promptOut)).toBe(false);
  });

  it("a linked ticket with a reason stops the run before review", async () => {
    process.env.FAKE_OUTSIDE = "need";
    const { actorId, ticket } = await seedTicket("Linked asked file");
    await db.insert(syncLinks).values({ source: "github", externalId: uniq("issue"), ticketId: ticket.id });
    setScript("plan-files-ok,work,work,review-pass");
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    const persisted = await waitForPersistedRun(runId);
    expect(persisted.status).toBe("failed");
    expect(persisted.cause).toBe("gate");
    expect(persisted.causeDetail).toContain("outside-extra.txt: shared helper");
    expect(existsSync(promptOut)).toBe(false);
  });

  it("the review prompt holds the reason inside the asked-files fence", async () => {
    process.env.FAKE_OUTSIDE = "need";
    const { runId } = await start("Asked file prompt", "plan-files-ok,work,work,review-pass");
    await awaitRun(runId);
    const prompt = readFileSync(promptOut, "utf-8");
    expect(prompt).toContain("The plan did not name these files; the worker says why it needed them.");
    expect(prompt).toMatch(/<UNTRUSTED label="asked-files">\noutside-extra\.txt: shared helper\n<\/UNTRUSTED>/);
  });
});

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { copyFileSync, mkdtempSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { and, eq, like } from "drizzle-orm";
import { startPipeline, awaitRun } from "../src/forge/runs.js";
import { diskSpaceReader } from "../src/forge/sandbox.js";
import { createActor } from "../src/services/actors.js";
import { createProject } from "../src/services/projects.js";
import { createTicket } from "../src/services/tickets.js";
import { onClaudeLogin } from "../src/relay/accounts.js";
import { setMemoryExtractor } from "../src/services/memory-capture.js";
import { db } from "../src/db/client.js";
import { notes } from "../src/db/schema.js";
import type { RelayConfig } from "../src/relay/config.js";

process.env.EMBED_PROVIDER = "fake";
vi.setConfig({ testTimeout: 60_000 });

const __dirname = dirname(fileURLToPath(import.meta.url));
const FAKE_AGENT = join(__dirname, "fixtures", "fake-agent.mjs");

function initRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "forge-cap-base-"));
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

async function seedTicket(title: string, key = uniq("forge-proj")) {
  const { actor } = await createActor({ name: uniq("forge-actor"), kind: "human", role: "admin" });
  const project = await createProject({ key, name: "Forge" });
  const ticket = await createTicket(actor.id, { projectId: project.id, title });
  return { actorId: actor.id, ticket };
}

let workdir: string;
let sandboxRoot: string;
let counterDir: string;
let counterFile: string;

const realDiskRead = diskSpaceReader.read;

beforeEach(() => {
  workdir = initRepo();
  sandboxRoot = mkdtempSync(join(tmpdir(), "forge-cap-sbx-"));
  process.env.VIBEOPS_SANDBOX_ROOT = sandboxRoot;
  counterDir = mkdtempSync(join(tmpdir(), "forge-cap-ctr-"));
  counterFile = join(counterDir, "counter.txt");
  diskSpaceReader.read = () => ({ freeBytes: 1e12, totalBytes: 2e12 });
});

afterEach(() => {
  setMemoryExtractor(null);
  delete process.env.VIBEOPS_SANDBOX_ROOT;
  delete process.env.FAKE_SCRIPT;
  delete process.env.FAKE_COUNTER_FILE;
  delete process.env.FAKE_WRITE;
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

function setScript(script: string): void {
  if (existsSync(counterFile)) rmSync(counterFile);
  process.env.FAKE_SCRIPT = script;
  process.env.FAKE_COUNTER_FILE = counterFile;
  process.env.FAKE_WRITE = "1";
}

async function autoNotesFor(marker: string, projectId: string) {
  return db.select({ id: notes.id }).from(notes).where(and(
    eq(notes.source, "auto"), eq(notes.refId, projectId), like(notes.body, `%${marker}%`),
  ));
}

// Capture is fire-and-forget; give a late extractor call time to show up before asserting absence.
const settleCapture = () => new Promise((r) => setTimeout(r, 300));

function spyExtractor(marker: string) {
  return vi.fn(async () => ({
    decisions: [{ text: `Use ${marker} for stored timestamps`, rationale: "tests" }],
    rules: [],
  }));
}

describe("forge memory capture", () => {
  it("a rejected run saves no decisions", async () => {
    const marker = uniq("rej");
    const spy = spyExtractor(marker);
    setMemoryExtractor(spy);
    const { actorId, ticket } = await seedTicket("Rejected capture");
    setScript("plan,work,review-fail");

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);
    await settleCapture();

    expect(spy).not.toHaveBeenCalled();
    expect(await autoNotesFor(marker, ticket.projectId!)).toHaveLength(0);
  });

  it("only a lane on the owner's Claude login counts as one", () => {
    const lane = (cmd: string[], more: object = {}) => onClaudeLogin({ cmd, ...more });
    expect(lane(["claude", "-p"])).toBe(true);
    expect(lane([], { type: "sdk" })).toBe(true);
    expect(lane(["agy"])).toBe(false);
    expect(lane([], { type: "http" })).toBe(false);
    expect(lane(["claude"], { local: true })).toBe(false);
    expect(lane(["claude"], { env: { ANTHROPIC_BASE_URL: "http://x" } })).toBe(false);
    expect(lane([], { type: "sdk", env: { ANTHROPIC_API_KEY: "k" } })).toBe(false);
  });

  it("the report of a Claude lane may go to the Claude account", async () => {
    const spy = spyExtractor(uniq("claude"));
    setMemoryExtractor(spy);
    const { actorId, ticket } = await seedTicket("Claude capture");
    setScript("plan,work,review-pass");
    // A program named claude that is really node running the fake agent.
    const claude = join(counterDir, process.platform === "win32" ? "claude.exe" : "claude");
    copyFileSync(process.execPath, claude);
    const config = relayConfig();
    config.agents.work = { cmd: [claude, FAKE_AGENT, "{prompt}"], roles: ["work"] };

    const { runId } = await startPipeline(actorId, config, {
      ticketId: ticket.id, planAgent: "fake", workAgent: "work", reviewAgent: "fake",
    });
    await awaitRun(runId);
    await vi.waitFor(() => expect(spy).toHaveBeenCalledWith(expect.any(String), true), { timeout: 20_000 });
  });

  it("a passed run saves its decisions", async () => {
    const marker = uniq("pass");
    const spy = spyExtractor(marker);
    setMemoryExtractor(spy);
    const { actorId, ticket } = await seedTicket("Passed capture");
    setScript("plan,work,review-pass");

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const start = Date.now();
    let rows = await autoNotesFor(marker, ticket.projectId!);
    while (rows.length === 0 && Date.now() - start < 20_000) {
      await new Promise((r) => setTimeout(r, 50));
      rows = await autoNotesFor(marker, ticket.projectId!);
    }
    expect(rows).toHaveLength(1);
    expect(spy).toHaveBeenCalledWith(expect.any(String), false);
  });

  it("replay projects save nothing", async () => {
    const marker = uniq("replay");
    const spy = spyExtractor(marker);
    setMemoryExtractor(spy);
    const { actorId, ticket } = await seedTicket("Replay capture", uniq("replay"));
    setScript("plan,work,review-pass");

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);
    await settleCapture();

    expect(spy).not.toHaveBeenCalled();
    expect(await autoNotesFor(marker, ticket.projectId!)).toHaveLength(0);
  });
});

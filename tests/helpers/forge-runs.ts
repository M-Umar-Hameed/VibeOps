// What the Forge run tests share: a throwaway repository, a fake agent and the waits. Importing it adds the hooks to the test file.
import { beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { and, eq, inArray } from "drizzle-orm";
import { getRunOutput } from "../../src/forge/runs.js";
import { diskSpaceReader } from "../../src/forge/sandbox.js";
import { createActor } from "../../src/services/actors.js";
import { createProject } from "../../src/services/projects.js";
import { createTicket } from "../../src/services/tickets.js";
import { db } from "../../src/db/client.js";
import { forgeRuns } from "../../src/db/schema.js";
import type { RelayConfig } from "../../src/relay/config.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildServer } from "../../src/mcp/server.js";

process.env.EMBED_PROVIDER = "fake";

export const FAKE_AGENT = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "fake-agent.mjs");

export function initRepo(): string {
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

export function uniq(prefix: string) {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export async function connectedClient() {
  const { apiKey } = await createActor({ name: uniq("forge-mcp"), kind: "agent" });
  const server = await buildServer(apiKey);
  const [c, s] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0.0.0" });
  await Promise.all([server.connect(s), client.connect(c)]);
  return client;
}

export function parseSseFrames(buf: string): { event?: string; data?: unknown }[] {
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

export async function seedTicket(title: string) {
  // Pipelines start via admin-gated routes in production; verification markers
  // are only trusted on admin-authored pipeline comments.
  const { actor } = await createActor({ name: uniq("forge-actor"), kind: "human", role: "admin" });
  const project = await createProject({ key: uniq("forge-proj"), name: "Forge" });
  const ticket = await createTicket(actor.id, { projectId: project.id, title });
  return { actorId: actor.id, ticket };
}

export let workdir: string;
export let sandboxRoot: string;
export let counterDir: string;
export let counterFile: string;

export const realDiskRead = diskSpaceReader.read;

// Every test shares the lane name "fake"; age its failures so they never pause the lane for the next one.
export const unpauseFakeLane = () => db.update(forgeRuns).set({ finishedAt: new Date(0) })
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

export function relayConfig(): RelayConfig {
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

export function setScript(script: string, write?: boolean): void {
  if (existsSync(counterFile)) rmSync(counterFile);
  process.env.FAKE_SCRIPT = script;
  process.env.FAKE_COUNTER_FILE = counterFile;
  if (write) process.env.FAKE_WRITE = "1";
  else delete process.env.FAKE_WRITE;
}

export async function waitForStage(runId: string, stage: string, timeoutMs = 20_000): Promise<void> {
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
export async function waitForFile(path: string, timeoutMs = 20_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (existsSync(path)) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`timed out waiting for file "${path}"`);
}

// Persistence is fire-and-forget (settle() doesn't await the insert), so the
// row can land a tick or two after awaitRun resolves. Poll instead of racing.
export async function waitForPersistedRun(runId: string, timeoutMs = 20_000) {
  const start = Date.now();
  for (;;) {
    const [row] = await db.select().from(forgeRuns).where(eq(forgeRuns.id, runId));
    if (row && row.status !== "running") return row;
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for persisted run ${runId}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

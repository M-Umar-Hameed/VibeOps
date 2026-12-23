import { expect, test } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import { startPipeline, awaitRun } from "../src/forge/runs.js";
import { diskSpaceReader } from "../src/forge/sandbox.js";
import { createActor } from "../src/services/actors.js";
import { createProject } from "../src/services/projects.js";
import { createTicket } from "../src/services/tickets.js";
import { db } from "../src/db/client.js";
import { knowledgeQueryLogs } from "../src/db/schema.js";

process.env.EMBED_PROVIDER = "fake";

const FAKE_AGENT = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-agent.mjs");

test("a Forge run stores its id with its searches", { timeout: 120_000 }, async () => {
  const workdir = mkdtempSync(join(tmpdir(), "forge-klog-base-"));
  const scratch = mkdtempSync(join(tmpdir(), "forge-klog-sbx-"));
  const git = (...a: string[]) => execFileSync("git", a, { cwd: workdir });
  git("init", "-b", "main");
  git("config", "user.email", "t@t");
  git("config", "user.name", "t");
  writeFileSync(join(workdir, "readme.md"), "base\n");
  git("add", "-A");
  git("commit", "-m", "base");
  process.env.VIBEOPS_SANDBOX_ROOT = scratch;
  process.env.FAKE_SCRIPT = "plan,work,review-pass";
  process.env.FAKE_COUNTER_FILE = join(scratch, "counter.txt");
  process.env.FAKE_WRITE = "1";
  const realDiskRead = diskSpaceReader.read;
  diskSpaceReader.read = () => ({ freeBytes: 1e12, totalBytes: 2e12 });
  try {
    const stamp = `klog-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const { actor } = await createActor({ name: stamp, kind: "human", role: "admin" });
    const project = await createProject({ key: stamp, name: "Forge" });
    const ticket = await createTicket(actor.id, { projectId: project.id, title: "Logged searches" });

    const { runId } = await startPipeline(actor.id, {
      workdir,
      agents: { klog: { cmd: [process.execPath, FAKE_AGENT, "{prompt}"], roles: ["plan", "work", "review"] } },
    }, { ticketId: ticket.id, planAgent: "klog", workAgent: "klog", reviewAgent: "klog" });
    await awaitRun(runId);

    const rows = await db.select().from(knowledgeQueryLogs).where(eq(knowledgeQueryLogs.projectId, project.id));
    // plan and work each search knowledge and memory, review searches memory
    expect(rows.length).toBeGreaterThanOrEqual(5);
    expect(rows.filter((r) => r.runId !== runId)).toEqual([]);
    expect(new Set(rows.map((r) => r.caller))).toEqual(new Set(["forge:run", "recall"]));
  } finally {
    diskSpaceReader.read = realDiskRead;
    delete process.env.VIBEOPS_SANDBOX_ROOT;
    delete process.env.FAKE_SCRIPT;
    delete process.env.FAKE_COUNTER_FILE;
    delete process.env.FAKE_WRITE;
    rmSync(workdir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

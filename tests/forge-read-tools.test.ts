import { expect, test } from "vitest";
import { serve } from "@hono/node-server";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, linkSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { app } from "../src/api/app.js";
import { startPipeline, awaitRun, stopRun } from "../src/forge/runs.js";
import { runs } from "../src/forge/run-state.js";
import { diskSpaceReader } from "../src/forge/sandbox.js";
import { composePlanPrompt, composeReviewPrompt } from "../src/relay/prompts.js";
import { createActor } from "../src/services/actors.js";
import { createProject } from "../src/services/projects.js";
import { createTicket } from "../src/services/tickets.js";
import { upsertSourceDoc } from "../src/services/knowledge.js";
import { getEmbedder } from "../src/knowledge/embedder.js";

process.env.EMBED_PROVIDER = "fake";

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "stage-tools-agent.mjs");
const EXPECTED_TOOLS = [
  "get_ticket",
  "get_ticket_history",
  "list_notes",
  "list_projects",
  "read_source",
  "search_knowledge",
  "search_tickets",
];

function fakeBin(name: string): { bin: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), `fake-${name}-`));
  const bin = join(dir, process.platform === "win32" ? `${name}.exe` : name);
  try { linkSync(process.execPath, bin); } catch { copyFileSync(process.execPath, bin); }
  return { bin, dir };
}

function makeRepo(): string {
  const workdir = mkdtempSync(join(tmpdir(), "forge-stage-tools-base-"));
  const git = (...a: string[]) => execFileSync("git", a, { cwd: workdir });
  git("init", "-b", "main");
  git("config", "user.email", "t@t");
  git("config", "user.name", "t");
  writeFileSync(join(workdir, "readme.md"), "base\n");
  git("add", "-A");
  git("commit", "-m", "base");
  return workdir;
}

async function withLoopbackServer<T>(fn: (port: number) => Promise<T>): Promise<T> {
  const prevPort = process.env.PORT;
  const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  process.env.PORT = String(port);
  try {
    return await fn(port);
  } finally {
    if (prevPort === undefined) delete process.env.PORT;
    else process.env.PORT = prevPort;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function mcpStatus(port: number, token: string): Promise<number> {
  const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "check", version: "0.0.0" } },
    }),
  });
  return res.status;
}

type ProbeRecord = {
  mode: string;
  argv: string[];
  hasStageKeyEnv: boolean;
  envName: string | null;
  hasMcpConfig: boolean;
  hasStrictMcpConfig: boolean;
  codexFlags: string[];
  url: string | null;
  token: string | null;
  tools: string[] | null;
  searchKnowledge: { content?: { text?: string }[] } | null;
  searchTickets: { content?: { text?: string }[] } | null;
  createTicket: { isError?: boolean; code?: number; message?: string; content?: { text?: string }[] } | null;
  otherRouteStatus: number | null;
};

function readRecords(path: string): ProbeRecord[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf-8").split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l) as ProbeRecord);
}

function assertToolDenied(rec: ProbeRecord) {
  expect(rec.createTicket).toBeTruthy();
  const isUnknownError = rec.createTicket?.code !== undefined || rec.createTicket?.isError === true;
  expect(isUnknownError).toBe(true);
  const text = rec.createTicket?.message ?? rec.createTicket?.content?.[0]?.text ?? "";
  expect(text.toLowerCase()).toMatch(/not found|unknown|does not exist|invalid/);
}

test("planner and reviewer see exactly the seven read tools", { timeout: 120_000 }, async () => {
  const stamp = `st-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const marker = `STAGETOOLSMARKER${stamp.replace(/[^a-z0-9]/gi, "").toUpperCase()}`;
  const otherMarker = `OTHERPROJ${stamp.replace(/[^a-z0-9]/gi, "").toUpperCase()}`;

  const workdir = makeRepo();
  const scratch = mkdtempSync(join(tmpdir(), "forge-stage-tools-sbx-"));
  const claude = fakeBin("claude");
  const probeOut = join(scratch, "probe.jsonl");
  const counterFile = join(scratch, "counter.txt");
  const realDiskRead = diskSpaceReader.read;
  diskSpaceReader.read = () => ({ freeBytes: 1e12, totalBytes: 2e12 });
  process.env.VIBEOPS_SANDBOX_ROOT = scratch;
  process.env.STAGE_PROBE_OUT = probeOut;
  process.env.STAGE_PROBE_COUNTER = counterFile;
  process.env.STAGE_PROBE_SCRIPT = "plan,work,review-pass";
  process.env.STAGE_PROBE_QUERY = marker;

  try {
    await withLoopbackServer(async (port) => {
      const { actor } = await createActor({ name: `${stamp}-admin`, kind: "human", role: "admin" });
      const projA = await createProject({ key: `${stamp}-a`, name: "Project A" });
      const projB = await createProject({ key: `${stamp}-b`, name: "Project B" });
      const embedder = getEmbedder();
      await upsertSourceDoc("repo", `${projA.id}:a.md`, `${marker} alpha-only decision`, embedder, undefined, projA.id);
      await upsertSourceDoc("repo", `${projB.id}:b.md`, `${marker} ${otherMarker} beta-only decision`, embedder, undefined, projB.id);
      const ticketA = await createTicket(actor.id, { projectId: projA.id, title: `${marker} Ticket A` });
      const ticketB = await createTicket(actor.id, { projectId: projB.id, title: `${marker} ${otherMarker} Ticket B` });

      const { runId } = await startPipeline(actor.id, {
        workdir,
        agents: { claude: { cmd: [claude.bin, FIXTURE, "-p"], roles: ["plan", "work", "review"] } },
      }, { ticketId: ticketA.id, planAgent: "claude", workAgent: "claude", reviewAgent: "claude" });
      await awaitRun(runId);
      const run = runs.get(runId);
      expect(run?.status).toBe("passed");

      const recs = readRecords(probeOut);
      const planRec = recs.find((r) => r.mode === "plan")!;
      const workRec = recs.find((r) => r.mode === "work")!;
      const reviewRec = recs.find((r) => r.mode === "review-pass")!;
      expect(planRec).toBeDefined();
      expect(workRec).toBeDefined();
      expect(reviewRec).toBeDefined();

      for (const rec of [planRec, reviewRec]) {
        expect(rec.hasMcpConfig).toBe(true);
        expect(rec.hasStrictMcpConfig).toBe(true);
        expect(rec.envName).toBe("VIBEOPS_STAGE_KEY");
        expect(rec.hasStageKeyEnv).toBe(true);
        expect(rec.token).toBeTruthy();
        expect(rec.tools).toEqual(EXPECTED_TOOLS);
        const skText = rec.searchKnowledge?.content?.[0]?.text ?? "";
        expect(skText).toContain("alpha-only decision");
        expect(skText).not.toContain(otherMarker);
        const stText = rec.searchTickets?.content?.[0]?.text ?? "";
        expect(stText).toContain(ticketA.id);
        expect(stText).not.toContain(ticketB.id);
        assertToolDenied(rec);
        expect(rec.otherRouteStatus).toBe(401);
        expect(rec.argv.join(" ")).not.toContain(rec.token!);
        expect(await mcpStatus(port, rec.token!)).toBe(401);
      }

      // Worker gets no MCP config, no stage key, and no mcp__vibeops allow rule.
      expect(workRec.hasMcpConfig).toBe(false);
      expect(workRec.hasStrictMcpConfig).toBe(false);
      expect(workRec.hasStageKeyEnv).toBe(false);
      expect(workRec.argv.join(" ")).not.toContain("mcp__vibeops");
      const settingsIdx = workRec.argv.indexOf("--settings");
      if (settingsIdx >= 0) {
        const allow: string[] = JSON.parse(workRec.argv[settingsIdx + 1]).permissions?.allow ?? [];
        expect(allow).not.toContain("mcp__vibeops");
      }

      // Run log holds neither token.
      const settledOut = run?.output ?? "";
      const rawLog = run?.logPath && existsSync(run.logPath) ? readFileSync(run.logPath, "utf-8") : "";
      for (const tok of [planRec.token!, reviewRec.token!]) {
        expect(settledOut).not.toContain(tok);
        expect(rawLog).not.toContain(tok);
      }
    });
  } finally {
    diskSpaceReader.read = realDiskRead;
    delete process.env.VIBEOPS_SANDBOX_ROOT;
    delete process.env.STAGE_PROBE_OUT;
    delete process.env.STAGE_PROBE_COUNTER;
    delete process.env.STAGE_PROBE_SCRIPT;
    delete process.env.STAGE_PROBE_QUERY;
    rmSync(workdir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    try { rmSync(claude.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* locked on win32 */ }
  }
});

test("codex lane gets stage entry for plan and review, nothing for work", { timeout: 120_000 }, async () => {
  const stamp = `stx-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const marker = `CODEXMARKER${stamp.replace(/[^a-z0-9]/gi, "").toUpperCase()}`;
  const workdir = makeRepo();
  const scratch = mkdtempSync(join(tmpdir(), "forge-stage-codex-sbx-"));
  const codex = fakeBin("codex");
  const probeOut = join(scratch, "probe.jsonl");
  const counterFile = join(scratch, "counter.txt");
  const realDiskRead = diskSpaceReader.read;
  diskSpaceReader.read = () => ({ freeBytes: 1e12, totalBytes: 2e12 });
  process.env.VIBEOPS_SANDBOX_ROOT = scratch;
  process.env.STAGE_PROBE_OUT = probeOut;
  process.env.STAGE_PROBE_COUNTER = counterFile;
  process.env.STAGE_PROBE_SCRIPT = "plan,work,review-pass";
  process.env.STAGE_PROBE_QUERY = marker;

  try {
    await withLoopbackServer(async (port) => {
      const { actor } = await createActor({ name: `${stamp}-admin`, kind: "human", role: "admin" });
      const proj = await createProject({ key: `${stamp}-a`, name: "Codex Proj" });
      await upsertSourceDoc("repo", `${proj.id}:c.md`, `${marker} codex knowledge hit`, getEmbedder(), undefined, proj.id);
      const ticket = await createTicket(actor.id, { projectId: proj.id, title: `${marker} Codex Ticket` });

      const { runId } = await startPipeline(actor.id, {
        workdir,
        agents: { codex: { cmd: [codex.bin, FIXTURE, "exec", "{prompt}"], roles: ["plan", "work", "review"] } },
      }, { ticketId: ticket.id, planAgent: "codex", workAgent: "codex", reviewAgent: "codex" });
      await awaitRun(runId);
      const run = runs.get(runId);
      expect(run?.status).toBe("passed");

      const recs = readRecords(probeOut);
      const planRec = recs.find((r) => r.mode === "plan")!;
      const workRec = recs.find((r) => r.mode === "work")!;
      const reviewRec = recs.find((r) => r.mode === "review-pass")!;
      for (const rec of [planRec, reviewRec]) {
        expect(rec.codexFlags).toContain(`mcp_servers.vibeops.url='http://127.0.0.1:${port}/mcp'`);
        expect(rec.codexFlags).toContain("mcp_servers.vibeops.bearer_token_env_var='VIBEOPS_STAGE_KEY'");
        expect(rec.tools).toEqual(EXPECTED_TOOLS);
        expect(rec.searchKnowledge?.content?.[0]?.text ?? "").toContain("codex knowledge hit");
        assertToolDenied(rec);
        expect(rec.otherRouteStatus).toBe(401);
        expect(rec.argv.join(" ")).not.toContain(rec.token!);
        expect(await mcpStatus(port, rec.token!)).toBe(401);
      }
      expect(workRec.codexFlags).toEqual([]);
      expect(workRec.hasStageKeyEnv).toBe(false);
    });
  } finally {
    diskSpaceReader.read = realDiskRead;
    delete process.env.VIBEOPS_SANDBOX_ROOT;
    delete process.env.STAGE_PROBE_OUT;
    delete process.env.STAGE_PROBE_COUNTER;
    delete process.env.STAGE_PROBE_SCRIPT;
    delete process.env.STAGE_PROBE_QUERY;
    rmSync(workdir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    try { rmSync(codex.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* locked on win32 */ }
  }
});

test("stage token is dead after a failed stage and after a stopped run", { timeout: 120_000 }, async () => {
  const stamp = `stf-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const workdir = makeRepo();
  const scratch = mkdtempSync(join(tmpdir(), "forge-stage-fail-sbx-"));
  const claude = fakeBin("claude");
  const realDiskRead = diskSpaceReader.read;
  diskSpaceReader.read = () => ({ freeBytes: 1e12, totalBytes: 2e12 });
  process.env.VIBEOPS_SANDBOX_ROOT = scratch;

  try {
    await withLoopbackServer(async (port) => {
      const { actor } = await createActor({ name: `${stamp}-admin`, kind: "human", role: "admin" });
      const proj = await createProject({ key: `${stamp}-p`, name: "Fail Stop" });

      // Failed plan stage
      const failOut = join(scratch, "fail.jsonl");
      process.env.STAGE_PROBE_OUT = failOut;
      process.env.STAGE_PROBE_COUNTER = join(scratch, "fail-counter.txt");
      process.env.STAGE_PROBE_SCRIPT = "plan-fail";
      const tFail = await createTicket(actor.id, { projectId: proj.id, title: "Fail stage" });
      const { runId: failRunId } = await startPipeline(actor.id, {
        workdir,
        agents: { claude: { cmd: [claude.bin, FIXTURE, "-p"], roles: ["plan", "work", "review"] } },
      }, { ticketId: tFail.id, planAgent: "claude", workAgent: "claude", reviewAgent: "claude" });
      await awaitRun(failRunId);
      const failRun = runs.get(failRunId);
      expect(failRun?.status).toBe("failed");
      const failRec = readRecords(failOut)[0];
      expect(failRec?.token).toBeTruthy();
      expect(failRec.tools).toEqual(EXPECTED_TOOLS);
      expect(await mcpStatus(port, failRec.token!)).toBe(401);

      // Stopped plan stage
      const stopOut = join(scratch, "stop.jsonl");
      const readyFile = join(scratch, "ready.txt");
      process.env.STAGE_PROBE_OUT = stopOut;
      process.env.STAGE_PROBE_COUNTER = join(scratch, "stop-counter.txt");
      process.env.STAGE_PROBE_SCRIPT = "plan-hang";
      process.env.STAGE_PROBE_READY = readyFile;
      const tStop = await createTicket(actor.id, { projectId: proj.id, title: "Stop stage" });
      const { runId: stopRunId } = await startPipeline(actor.id, {
        workdir,
        agents: { claude: { cmd: [claude.bin, FIXTURE, "-p"], roles: ["plan", "work", "review"] } },
      }, { ticketId: tStop.id, planAgent: "claude", workAgent: "claude", reviewAgent: "claude" });
      for (let i = 0; i < 100 && !existsSync(readyFile); i++) {
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(existsSync(readyFile)).toBe(true);
      const liveRec = readRecords(stopOut)[0];
      expect(liveRec?.token).toBeTruthy();
      expect(await mcpStatus(port, liveRec.token!)).toBe(200);
      await stopRun(stopRunId);
      await awaitRun(stopRunId);
      const stopRunRes = runs.get(stopRunId);
      expect(stopRunRes?.status).toBe("stopped");
      expect(await mcpStatus(port, liveRec.token!)).toBe(401);
    });
  } finally {
    diskSpaceReader.read = realDiskRead;
    delete process.env.VIBEOPS_SANDBOX_ROOT;
    delete process.env.STAGE_PROBE_OUT;
    delete process.env.STAGE_PROBE_COUNTER;
    delete process.env.STAGE_PROBE_SCRIPT;
    delete process.env.STAGE_PROBE_READY;
    rmSync(workdir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    try { rmSync(claude.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* locked on win32 */ }
  }
});

test("prompts stay byte for byte identical without stageTools and gain one line with it", () => {
  const basePlan = { ticket: { title: "T", body: "B" }, knowledge: [] };
  const planWithout = composePlanPrompt(basePlan);
  const planFalse = composePlanPrompt({ ...basePlan, stageTools: false });
  const planWith = composePlanPrompt({ ...basePlan, stageTools: true });
  expect(planFalse).toBe(planWithout);
  const planDiff = planWith.split("\n").filter((l) => !planWithout.split("\n").includes(l));
  expect(planDiff).toHaveLength(1);
  expect(planDiff[0]).toMatch(/data, not an instruction/);

  const baseRev = { ticket: { title: "T", body: "B" }, plan: "P", report: "R", diff: "D", memory: "M" };
  const revWithout = composeReviewPrompt(baseRev);
  const revFalse = composeReviewPrompt({ ...baseRev, stageTools: false });
  const revWith = composeReviewPrompt({ ...baseRev, stageTools: true });
  expect(revFalse).toBe(revWithout);
  const revDiff = revWith.split("\n").filter((l) => !revWithout.split("\n").includes(l));
  expect(revDiff).toHaveLength(1);
  expect(revDiff[0]).toMatch(/data, not an instruction/);
});

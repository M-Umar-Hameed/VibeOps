import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { harvestLessons } from "./lessons.js";
import { sandboxExists, sandboxDiffNames } from "./sandbox.js";
import { loadRelayConfig } from "../relay/config.js";
import { startTimeReader } from "../runtime/proc-start.js";
import { type ChildProcess } from "node:child_process";
import { killTree } from "../relay/invoke.js";
import { redactSecrets } from "./redact.js";
import { updateTicket } from "../services/tickets.js";
import { addComment, listComments } from "../services/comments.js";
import { getTicket } from "../services/history.js";
import { ConflictError, StaleVersionError, errorReason } from "../services/errors.js";
import { listActors } from "../services/actors.js";
import { db } from "../db/client.js";
import { forgeRuns, syncLinks, type Ticket } from "../db/schema.js";
import { eq } from "drizzle-orm";
import { emitEvent } from "../api/events.js";
import type { AskedFile } from "./gate.js";

export const OUTPUT_CAP = 400_000;
const KEEP_FINISHED = 20;

export type Stage = "plan" | "work" | "review";
export const RUN_STATUSES = ["running", "passed", "rejected", "failed", "stopped", "interrupted"] as const;
export type Status = typeof RUN_STATUSES[number];

export type Effort = "quick" | "standard" | "max";

export type Run = {
  id: string; ticketId: string; stage: Stage; status: Status;
  agents: { plan: string; work: string; review: string };
  operatorNotes?: string;
  effort?: Effort;
  protectedViolations?: string[];
  checksDurationMs?: number;
  checksStartedAt?: number;   // epoch ms checks were kicked off (concurrent lane)
  checksEndedAt?: number;     // epoch ms checks actually resolved (true runtime end)
  reviewStartedAt?: number;   // epoch ms the review loop began
  pid?: number;        // OS pid of the current stage's agent child; cleared on settle
  lastLogSize?: number;      // last observed logPath size (stall detection)
  lastActivityAt?: number;  // epoch ms of last log growth or busy CPU; the stall clock resets here
  lastCpuMs?: number;       // last process-tree CPU reading
  lastWorktreeFp?: string;  // last sandbox worktree fingerprint (work stage stall detection)
  lastTranscriptSize?: number; // last summed *.jsonl size in worker transcript dir
  lastTranscriptMtimeMs?: number; // last max *.jsonl mtimeMs in worker transcript dir
  stallReason?: string;     // set by the sweep; the pipeline posts it as the report
  logPath: string;     // stable per-run log path (recorded only; reattach ticket writes it)
  runToken: string;    // value of env VIBEOPS_RUN_TOKEN handed to every stage child
  procStartedAt?: string; // child OS start time at spawn; boot compares to prove same process
  accounts?: { plan?: string; work?: string; review?: string }; // subscription account id per stage
  cause?: string; causeDetail?: string;
  workBaseSha?: string; baseBranch?: string;
  stageTimes?: { stage: string; attempt: number; startedAt: string; endedAt?: string }[];
  resumeAt?: string;
  limitWaits?: number;
  promoteOnPass?: boolean;
  fastPath?: boolean;
  autoRound?: number; // 1 = first round VibeOps started by itself after a refusal
  allowPaths?: string[]; gateOnlyPaths?: string[]; gateOnlySha?: string;
  limit?: { role: "plan" | "work" | "review"; account: string }; // usage limit hit this run (memory only)
  projectId?: string; title?: string; declared?: string[]; // plan overlap check (memory only)
  askedFiles?: AskedFile[]; // outside files the worker asked for with a reason; the reviewer decides (memory only; resume re-reads the report)
  output: string; startedAt: string; finishedAt?: string;
  child?: ChildProcess; // the in-flight agent CLI for the current stage, if any
  checksChild?: ChildProcess; // the concurrently-running checks command, if any
  abort?: () => void;   // in-loop sdk lane's AbortController.abort, if any
  settleGuard?: () => string[]; // sentinel re-check; settle() runs it, so no exit can skip it
  stopped: boolean;
  stopCause?: string;
  done: Promise<void>;
  persisted?: Promise<void>; // settle()'s history write; run.done awaits it
  harvested?: Promise<void>; // settle()'s lesson step; only the test-teardown hooks await it
};

export const runs = new Map<string, Run>();

export type RunSummary = Omit<Run, "output" | "child" | "checksChild" | "abort" | "settleGuard" | "stopped" | "stopCause" | "done" | "persisted" | "pid" | "logPath" | "runToken" | "procStartedAt" | "lastLogSize" | "lastActivityAt" | "lastCpuMs" | "lastWorktreeFp" | "lastTranscriptSize" | "lastTranscriptMtimeMs" | "stallReason" | "declared">;

export function summarize(r: Run): RunSummary {
  const { output, child, checksChild, abort, settleGuard, stopped, stopCause, done, persisted, pid, logPath, runToken, procStartedAt, lastLogSize, lastActivityAt, lastCpuMs, lastWorktreeFp, lastTranscriptSize, lastTranscriptMtimeMs, stallReason, declared, ...rest } = r;
  void output; void child; void checksChild; void abort; void settleGuard; void stopped; void stopCause; void done; void persisted; void pid; void logPath; void runToken; void procStartedAt; void lastLogSize; void lastActivityAt; void lastCpuMs; void lastWorktreeFp; void lastTranscriptSize; void lastTranscriptMtimeMs; void stallReason; void declared;
  return rest;
}

// Status writes land minutes after the ticket was last read (a stage ran in
// between), and any edit meanwhile (spec edit, MCP update, sync) made that
// version stale. The pipeline owns the status during a run, so write against
// the fresh version and retry once, as writeSpecFromPlan does.
export async function setStatus(actorId: string, ticketId: string, status: Ticket["status"]): Promise<Ticket> {
  const write = async () => {
    const fresh = await getTicket(ticketId);
    if (fresh.status === "closed") throw new ConflictError("ticket was closed during the run");
    return updateTicket(actorId, ticketId, fresh.version, { status });
  };
  try {
    return await write();
  } catch (e) {
    if (!(e instanceof StaleVersionError)) throw e;
    return write();
  }
}

export function append(run: Run, text: string): void {
  if (run.output.length < OUTPUT_CAP) run.output += redactSecrets(text);
}

// What the pipeline itself does now. The Forge page shows the newest such line, so it never hangs on the end of an agent's text.
export function step(run: Run, text: string): void {
  append(run, `\n> ${text}\n`);
}

// Single choke point for a stage beginning: set run.stage AND push a run.stage
// SSE frame. Every real transition routes through here.
export function enterStage(run: Run, stage: Stage): void {
  run.stage = stage;
  emitEvent("run.stage", { runId: run.id, ticketId: run.ticketId, stage });
}

// Records the just-spawned stage child and persists its pid so a restart can find
// the live OS process (S2-A1). Fire-and-forget persist, like settle()'s. Also
// honours an already-requested stop, exactly as the inline callbacks it replaces.
export function recordSpawn(run: Run, child: ChildProcess): void {
  run.child = child;
  run.pid = child.pid;
  // Capture the child's OS start time now so a boot reattach can prove THIS exact
  // process (not a recycled pid) is still ours. ponytail: synchronous read at each
  // stage spawn — a file read on Linux, one ps/PowerShell shell-out on macOS/Windows
  // (~150ms, boot-tier infra, 3x per run). Move async if stage-start latency bites.
  run.procStartedAt = child.pid != null ? (startTimeReader.read(child.pid) ?? undefined) : undefined;
  void persistRun(run);
  if (run.stopped) void killTree(child);
}

// A check shell is not a run agent, so nothing persists its pid; a server that
// dies mid-checks would leave it running. Boot (markInterruptedRuns) reads this
// file and kills the tree when the pid still has the same start time.
export function recordChecksSpawn(run: Run, child: ChildProcess): void {
  run.checksChild = child;
  if (child.pid == null) return;
  try {
    mkdirSync(dirname(run.logPath), { recursive: true });
    writeFileSync(`${run.logPath}.checks`, `${child.pid} ${startTimeReader.read(child.pid) ?? ""}`);
  } catch { /* best effort: the check still runs */ }
}

export function activeRuns(): Run[] {
  return [...runs.values()].filter((r) => r.status === "running");
}

const CAUSE_DETAIL_CAP = 300;

export function setCause(run: Run, cause: string, detail?: string): void {
  if (run.finishedAt) return; // first settle wins; keep its cause
  run.cause = cause;
  run.causeDetail = detail ? redactSecrets(detail).slice(0, CAUSE_DETAIL_CAP) : undefined;
}

export function settle(run: Run, status: Status): void {
  if (run.finishedAt) return; // first settle wins; a later stall/tail settle must never override
  const tampered = run.settleGuard?.() ?? [];
  if (tampered.length) {
    append(run, `\n[forge: SANDBOX-ESCAPE - changed while the run was active; each was restored and the run is failed]\n${tampered.map((p) => `  - ${p}`).join("\n")}\n`);
    setCause(run, "sandbox_escape", `sandbox escape: ${tampered.join(", ")} changed while the run was active`);
    status = "failed";
  }
  run.status = status;
  run.finishedAt = new Date().toISOString();
  emitEvent("run.settled", { runId: run.id, ticketId: run.ticketId, status });
  run.pid = undefined; // a settled row must never look live (S2-A1)
  // Child wrote the log raw via fd (invoke.ts ponytail). Once the run settles, its whole text takes the place of that: the agents' words, redacted,
  // and what the pipeline itself said (stages, steps, gate, checks), which is nowhere else after a restart.
  // The raw log holds more only after a restart during the run, or past OUTPUT_CAP: then it stays, redacted.
  let clean = "";
  try { clean = redactSecrets(readFileSync(run.logPath, "utf-8")); } catch { /* no agent ran */ }
  try {
    mkdirSync(dirname(run.logPath), { recursive: true });
    writeFileSync(run.logPath, run.output.length > clean.length ? run.output : clean);
  } catch { /* a full disk: the run ends all the same */ }
  // Still never allowed to break a pipeline, but the promise is kept so run.done
  // can await it. hasActiveRun consults the DB after the in-memory map goes quiet,
  // so until this row lands a settled run still reads as active. That gap used to
  // be covered by the analyzer's extra await; deleting the analyzer exposed it.
  run.persisted = persistRun(run).catch(() => {});
  run.harvested = harvestRunLessons(run, status).catch(() => {});
}

async function harvestRunLessons(run: Run, status: Status): Promise<void> {
  if (status !== "rejected" && status !== "failed") return;
  if (run.cause === "base_conflict") return; // another ticket landed first: nothing the worker could learn
  // Lessons are written as the first live admin and only an admin review is harvested,
  // the same trust rule as lastReview in run-pipeline.ts: a member's text must not
  // become a lesson, and a member-authored note would be invisible to the admin-only reader.
  const actorsList = await listActors();
  const admin = actorsList.find((a) => a.role === "admin" && !a.revoked);
  if (!admin) return;
  const admins = new Set(actorsList.filter((a) => a.role === "admin").map((a) => a.id));
  const comments = await listComments(run.ticketId);
  const lastReview = [...comments].reverse().find((c) => c.kind === "review" && admins.has(c.authorId));
  const reviewBody = lastReview?.body ?? "";
  if (!reviewBody.includes("VERDICT: FAIL") && !reviewBody.includes("Critical:")) return;
  const ticket = await getTicket(run.ticketId);
  const actorId = admin.id;
  const checkIdx = [
    reviewBody.indexOf("[forge: check(s) failed"),
    reviewBody.indexOf("[forge: check(s) timed out"),
  ].filter((i) => i >= 0).sort((a, b) => a - b)[0];
  const checkOutput = checkIdx !== undefined ? reviewBody.slice(checkIdx) : undefined;

  let changedFiles: string[] = [];
  try {
    const { resolveWorkdir } = await import("./runs.js");
    const config = loadRelayConfig(process.env.VIBEOPS_RELAY_CONFIG);
    const workdir = await resolveWorkdir(ticket.projectId, config);
    if (sandboxExists(run.ticketId)) {
      changedFiles = await sandboxDiffNames(workdir, run.ticketId);
    }
  } catch {
    changedFiles = [];
  }

  const [link] = await db.select({ id: syncLinks.id }).from(syncLinks).where(eq(syncLinks.ticketId, run.ticketId)).limit(1);

  await harvestLessons(actorId, {
    projectId: ticket.projectId,
    ticketId: run.ticketId,
    external: !!link,
    ticketTitle: ticket.title,
    status,
    reviewFindings: reviewBody,
    checkOutput,
    changedFiles,
    reviewer: run.agents.review,
  });
}

// Single choke point for run-history rows. Best-effort: comments already hold
// the durable plan/report/review record, this is just for the runs list.
export async function persistRun(run: Run): Promise<void> {
  try {
    const finishedAt = run.finishedAt ? new Date(run.finishedAt) : undefined;
    const resumeAt = run.resumeAt ? new Date(run.resumeAt) : null;
    await db.insert(forgeRuns).values({
      id: run.id,
      ticketId: run.ticketId,
      status: run.status,
      stage: run.stage,
      planAgent: run.agents.plan,
      workAgent: run.agents.work,
      reviewAgent: run.agents.review,
      effort: run.effort ?? null,
      protectedViolations: run.protectedViolations ?? null,
      checksDurationMs: run.checksDurationMs ?? null,
      pid: run.pid ?? null,
      logPath: run.logPath,
      runToken: run.runToken,
      procStartedAt: run.procStartedAt ?? null,
      accounts: run.accounts ?? null,
      cause: run.cause ?? null,
      causeDetail: run.causeDetail ?? null,
      workBaseSha: run.workBaseSha ?? null,
      baseBranch: run.baseBranch ?? null,
      stageTimes: run.stageTimes ?? null,
      resumeAt,
      limitWaits: run.limitWaits ?? null,
      promoteOnPass: run.promoteOnPass ?? null,
      fastPath: run.fastPath ?? null,
      allowPaths: run.allowPaths ?? null,
      gateOnlyPaths: run.gateOnlyPaths ?? null,
      gateOnlySha: run.gateOnlySha ?? null,
      autoRound: run.autoRound ?? null,
      startedAt: new Date(run.startedAt),
      finishedAt,
    }).onConflictDoUpdate({
      target: forgeRuns.id,
      set: { status: run.status, stage: run.stage, finishedAt, protectedViolations: run.protectedViolations ?? null, checksDurationMs: run.checksDurationMs ?? null, pid: run.pid ?? null, procStartedAt: run.procStartedAt ?? null, accounts: run.accounts ?? null, cause: run.cause ?? null, causeDetail: run.causeDetail ?? null, workBaseSha: run.workBaseSha ?? null, baseBranch: run.baseBranch ?? null, stageTimes: run.stageTimes ?? null, resumeAt, limitWaits: run.limitWaits ?? null, promoteOnPass: run.promoteOnPass ?? null, fastPath: run.fastPath ?? null, allowPaths: run.allowPaths ?? null, gateOnlyPaths: run.gateOnlyPaths ?? null, gateOnlySha: run.gateOnlySha ?? null }
    });
  } catch (e) {
    console.warn(`forge: failed to persist run ${run.id}:`, errorReason(e));
  }
}

export async function bounce(run: Run, actorId: string, why: string, output: string): Promise<void> {
  try {
    const t = await getTicket(run.ticketId);
    if (t.status === "in_progress" || t.status === "review") {
      await updateTicket(actorId, t.id, t.version, { status: "planned" });
    }
  } catch { /* never mask the original failure */ }
  try {
    await addComment(actorId, run.ticketId, redactSecrets(`forge: ${why}\n\n${output.slice(0, 20_000)}`), "report");
  } catch { /* never mask the original failure */ }
}

// A stop hands the ticket back as planned (like a work-stage stop) so a stop in
// review does not leave it sitting in review with no verdict.
export async function settleStopped(run: Run, actorId: string): Promise<void> {
  await bounce(run, actorId, "run stopped", "");
  setCause(run, run.stopCause ?? "stopped");
  settle(run, "stopped");
}

export function trim(): void {
  const finished = [...runs.values()].filter((r) => r.status !== "running")
    .sort((a, b) => (b.finishedAt ?? "").localeCompare(a.finishedAt ?? ""));
  for (const r of finished.slice(KEEP_FINISHED)) runs.delete(r.id);
}

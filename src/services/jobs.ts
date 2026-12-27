import { randomUUID } from "node:crypto";
import { publicMessage } from "./errors.js";

export type JobState = "queued" | "running" | "done" | "failed" | "cancelled";
export type JobProgress = { phase?: string; done?: number | null; total?: number | null; note?: string };
export interface JobCtx { progress(p: JobProgress): void; readonly cancelled: boolean; readonly signal?: AbortSignal }
export interface Job {
  id: string; kind: string; key: string; label: string; trigger: "manual" | "auto";
  state: JobState; phase: string; done: number | null; total: number | null;
  startedAt: string; finishedAt: string | null; result: unknown; error: string | null;
  cancellable: boolean; cancelRequested: boolean;
  notes: string[]; // said while it runs and kept: a phase is overwritten by the next one
}
export type Started<T> = { job: Job; promise: Promise<T>; existing: boolean };

// ponytail: in-memory registry, lost on restart, keeps last 50 finished jobs.
// Upgrade path: a jobs table if jobs must survive a restart.
const KEEP_FINISHED = 50;
// vault-sync and tracker-sync stay cancellable: re-running them is harmless; delete-project and clear-knowledge opt out.
// ponytail: one ceiling for every job kind; per-kind limits if a legitimate job needs longer.
export const JOB_MAX_RUNTIME_MS = 2 * 60 * 60 * 1000;
const jobs = new Map<string, Job>();
const aborts = new Map<string, AbortController>();
const settlers = new Map<string, (state: JobState, error?: string | null) => void>();
// jobs that settle only once `run` returns, so the key stays busy until the work has stopped
const settlesOnStop = new Set<string>();
const running = new Map<string, { job: Job; promise: Promise<unknown> }>();

function prune() {
  // By their end: a job that ran for an hour is the oldest by its start, and its result would be gone at once.
  const finished = [...jobs.values()].filter((j) => j.finishedAt).sort((a, b) => Date.parse(a.finishedAt!) - Date.parse(b.finishedAt!));
  for (const j of finished.slice(0, Math.max(0, finished.length - KEEP_FINISHED))) jobs.delete(j.id);
}

export function startJob<T>(
  kind: string, key: string, label: string,
  run: (ctx: JobCtx) => Promise<T>,
  opts: { trigger?: "manual" | "auto"; cancellable?: boolean; settleOnStop?: boolean } = {},
): Started<T> {
  const live = running.get(key);
  if (live) return { job: live.job, promise: live.promise as Promise<T>, existing: true };
  const job: Job = {
    id: randomUUID(), kind, key, label, trigger: opts.trigger ?? "manual",
    state: "queued", phase: "queued", done: null, total: null,
    startedAt: new Date().toISOString(), finishedAt: null, result: null, error: null,
    cancellable: opts.cancellable ?? true, cancelRequested: false, notes: [],
  };
  jobs.set(job.id, job);
  const abort = new AbortController();
  aborts.set(job.id, abort);
  const settle = (state: JobState, error: string | null = null) => {
    if (job.finishedAt) return;
    job.state = state; job.error = error;
    job.finishedAt = new Date().toISOString();
    if (running.get(key)?.job === job) running.delete(key);
    aborts.delete(job.id);
    clearTimeout(timer);
    prune();
  };
  settlers.set(job.id, settle);
  if (opts.settleOnStop) settlesOnStop.add(job.id);
  const timer = setTimeout(() => { abort.abort(); settle("failed", "timed out"); }, JOB_MAX_RUNTIME_MS);
  timer.unref?.();
  const ctx: JobCtx = {
    signal: abort.signal,
    progress(p) {
      if (p.phase !== undefined) job.phase = p.phase;
      if (p.done !== undefined) job.done = p.done;
      if (p.total !== undefined) job.total = p.total;
      if (p.note) job.notes.push(p.note);
    },
    get cancelled() { return job.cancelRequested; },
  };
  const promise = (async () => {
    await Promise.resolve(); // registered in `running` before run starts
    job.state = "running"; job.phase = "starting";
    try {
      const result = await run(ctx);
      if (!job.finishedAt) job.result = result;
      settle(job.cancelRequested ? "cancelled" : "done");
      return result;
    } catch (e) {
      settle("failed", publicMessage(e));
      throw e;
    } finally {
      settlers.delete(job.id);
      settlesOnStop.delete(job.id);
    }
  })();
  promise.catch(() => {}); // async (?async=1) callers never await; avoid unhandledRejection
  running.set(key, { job, promise });
  return { job, promise, existing: false };
}

export function getJob(id: string): Job | null { return jobs.get(id) ?? null; }
export function listJobs(f: { kind?: string; active?: boolean } = {}): Job[] {
  return [...jobs.values()]
    .filter((j) => (!f.kind || j.kind === f.kind) && (!f.active || j.state === "queued" || j.state === "running"))
    .reverse();
}
export function cancelJob(id: string): boolean {
  const j = jobs.get(id);
  if (!j || !j.cancellable || j.finishedAt) return false;
  j.cancelRequested = true;
  aborts.get(id)?.abort();
  if (!settlesOnStop.has(id)) settlers.get(id)?.("cancelled");
  return true;
}

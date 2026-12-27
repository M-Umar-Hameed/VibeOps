import { describe, expect, test, vi } from "vitest";
import { startJob, getJob, listJobs, cancelJob, JOB_MAX_RUNTIME_MS } from "../src/services/jobs.js";

test("lifecycle: queued -> running with progress -> done", async () => {
  const key = `k-${Date.now()}-${Math.random()}`;
  let releaseGate!: () => void;
  const gate = new Promise<void>((r) => { releaseGate = r; });

  const { job, promise } = startJob(
    "test-kind",
    key,
    "Test Job",
    async (ctx) => {
      ctx.progress({ phase: "step", done: 1, total: 3 });
      await gate;
      return { ok: 1 };
    },
    { cancellable: true },
  );

  expect(job.state).toBe("queued");
  expect(job.phase).toBe("queued");

  await vi.waitFor(() => {
    const live = getJob(job.id);
    expect(live).toMatchObject({ state: "running", phase: "step", done: 1, total: 3 });
  });

  const active = listJobs({ active: true });
  expect(active.some((j) => j.id === job.id)).toBe(true);

  releaseGate();
  const res = await promise;
  expect(res).toEqual({ ok: 1 });

  const finished = getJob(job.id);
  expect(finished).toMatchObject({ state: "done", result: { ok: 1 }, error: null });
  expect(finished?.finishedAt).not.toBeNull();

  const activeAfter = listJobs({ active: true });
  expect(activeAfter.some((j) => j.id === job.id)).toBe(false);
});

test("failure: sets failed state and error message", async () => {
  const key = `k-${Date.now()}-${Math.random()}`;
  const { job, promise } = startJob(
    "test-fail",
    key,
    "Fail Job",
    async () => {
      throw new Error("boom");
    },
  );

  await expect(promise).rejects.toThrow("boom");
  const failed = getJob(job.id);
  expect(failed).toMatchObject({ state: "failed", error: "boom" });
});

test("dedupe: reuses running job and starts fresh once finished", async () => {
  const key = `k-${Date.now()}-${Math.random()}`;
  let releaseGate!: () => void;
  const gate = new Promise<void>((r) => { releaseGate = r; });
  const runSpy = vi.fn(async () => {
    await gate;
    return "done";
  });

  const first = startJob("test-dedupe", key, "Dedupe Job", runSpy);
  expect(first.existing).toBe(false);

  const second = startJob("test-dedupe", key, "Dedupe Job", runSpy);
  expect(second.existing).toBe(true);
  expect(second.job.id).toBe(first.job.id);
  await Promise.resolve();
  expect(runSpy).toHaveBeenCalledTimes(1);

  releaseGate();
  await first.promise;
  await second.promise;

  const third = startJob("test-dedupe", key, "Dedupe Job", async () => "second run");
  expect(third.existing).toBe(false);
  expect(third.job.id).not.toBe(first.job.id);
  await third.promise;
});

test("cancel: cancellable job can be cancelled, non-cancellable/finished/unknown return false", async () => {
  const key = `k-${Date.now()}-${Math.random()}`;
  let reachedGate!: () => void;
  const reached = new Promise<void>((r) => { reachedGate = r; });
  let releaseGate!: () => void;
  const gate = new Promise<void>((r) => { releaseGate = r; });

  const { job, promise } = startJob(
    "test-cancel",
    key,
    "Cancel Job",
    async (ctx) => {
      reachedGate();
      await gate;
      if (ctx.cancelled) return { cancelled: true };
      return { ok: 1 };
    },
    { cancellable: true },
  );

  await reached;
  expect(cancelJob("unknown-id")).toBe(false);

  expect(cancelJob(job.id)).toBe(true);
  releaseGate();

  await promise;
  const finalJob = getJob(job.id);
  expect(finalJob?.state).toBe("cancelled");
  expect(cancelJob(job.id)).toBe(false);

  // Non-cancellable job
  const key2 = `k-${Date.now()}-${Math.random()}`;
  const nonCancellable = startJob("test-non-cancel", key2, "Non-cancel", async () => "ok", { cancellable: false });
  expect(cancelJob(nonCancellable.job.id)).toBe(false);
  await nonCancellable.promise;
});

test("filter: listJobs filters by kind, newest first", async () => {
  const kindA = `kind-a-${Date.now()}`;
  const kindB = `kind-b-${Date.now()}`;

  const j1 = startJob(kindA, `k1-${Math.random()}`, "Job 1", async () => 1);
  await j1.promise;
  const j2 = startJob(kindB, `k2-${Math.random()}`, "Job 2", async () => 2);
  await j2.promise;
  const j3 = startJob(kindA, `k3-${Math.random()}`, "Job 3", async () => 3);
  await j3.promise;

  const filtered = listJobs({ kind: kindA });
  expect(filtered.map((j) => j.id)).toEqual([j3.job.id, j1.job.id]);
});

describe("cancel frees the key for every job kind", () => {
  for (const kind of ["index-repo", "sessions", "vault-sync", "tracker-sync", "clear-knowledge", "delete-project"]) {
    test(kind, async () => {
      const key = `${kind}:${Math.random()}`;
      let aborted = false;
      const hung = startJob(kind, key, kind, (ctx) => new Promise(() => { ctx.signal!.addEventListener("abort", () => { aborted = true; }); }));
      await Promise.resolve();
      expect(hung.job.cancellable).toBe(true);
      expect(cancelJob(hung.job.id)).toBe(true);
      expect(aborted).toBe(true);
      expect(getJob(hung.job.id)).toMatchObject({ state: "cancelled" });
      const next = startJob(kind, key, kind, async () => "fresh");
      expect(next.existing).toBe(false);
      await expect(next.promise).resolves.toBe("fresh");
    });
  }

  test("late result of a cancelled job does not clobber the new job or its own state", async () => {
    const key = `late:${Math.random()}`;
    let release!: () => void;
    const first = startJob("t", key, "t", async () => { await new Promise<void>((r) => { release = r; }); return "late"; });
    await Promise.resolve();
    cancelJob(first.job.id);
    const second = startJob("t", key, "t", () => new Promise(() => {}));
    release();
    await first.promise;
    expect(getJob(first.job.id)).toMatchObject({ state: "cancelled", result: null });
    expect(startJob("t", key, "t", async () => 1).existing).toBe(true);
    cancelJob(second.job.id);
  });
});

test("max runtime: a hung job is failed as timed out and its key freed", async () => {
  vi.useFakeTimers();
  try {
    const key = `hung:${Math.random()}`;
    const hung = startJob("t", key, "t", () => new Promise(() => {}));
    await vi.advanceTimersByTimeAsync(JOB_MAX_RUNTIME_MS + 1);
    expect(getJob(hung.job.id)).toMatchObject({ state: "failed", error: "timed out" });
    expect(startJob("t", key, "t", async () => 1).existing).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

test("a long job keeps its result although many short ones ended while it ran", async () => {
  let release!: (v: string) => void;
  const long = startJob("long-kind", `long-${Math.random()}`, "Long", () => new Promise<string>((r) => { release = r; }));
  await vi.waitFor(() => expect(getJob(long.job.id)?.state).toBe("running"));
  for (let i = 0; i < 60; i++) await startJob("short-kind", `short-${i}-${Math.random()}`, "Short", async () => i).promise;
  await new Promise((r) => setTimeout(r, 5));
  release("report");
  await long.promise;
  expect(getJob(long.job.id)?.result).toBe("report");
  expect(listJobs({ kind: "short-kind" }).length).toBeLessThan(60);
});

test("settleOnStop: cancel keeps the key busy until the run has stopped", async () => {
  const key = `settle:${Math.random()}`;
  let release!: () => void;
  const hung = startJob("tracker-sync", key, "t", async () => { await new Promise<void>((r) => { release = r; }); return "stopped"; }, { settleOnStop: true });
  await Promise.resolve();
  expect(cancelJob(hung.job.id)).toBe(true);
  expect(getJob(hung.job.id)).toMatchObject({ state: "running", cancelRequested: true });
  expect(startJob("tracker-sync", key, "t", async () => "second").existing).toBe(true);
  release();
  await hung.promise;
  expect(getJob(hung.job.id)).toMatchObject({ state: "cancelled" });
  expect(startJob("tracker-sync", key, "t", async () => "fresh").existing).toBe(false);
});

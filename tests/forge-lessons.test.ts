import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { getLessons, setLessons, getCandidates, promoteCandidate, rejectCandidate, lessonsClause, harvestLessons, getLessonsEndpointStatus, resetLessonsEndpointStatus, LESSONS_CAP, capLessons } from "../src/forge/lessons.js";
import { NotFoundError, ConflictError } from "../src/services/errors.js";
import { startPipeline, awaitRun } from "../src/forge/runs.js";
import { createActor } from "../src/services/actors.js";
import { createProject } from "../src/services/projects.js";
import { createTicket } from "../src/services/tickets.js";
import { saveNote } from "../src/services/notes.js";
import { randomUUID } from "node:crypto";
import type { RelayConfig } from "../src/relay/config.js";

const uniq = (p: string) => `${p}-${Date.now()}-${randomUUID().slice(0, 8)}`;
const mkProject = () => createProject({ key: uniq("lessons-proj"), name: "L" });
const __dirname2 = dirname(fileURLToPath(import.meta.url));
const FAKE_AGENT = join(__dirname2, "fixtures", "fake-agent.mjs");

describe("lessonsClause", () => {
  // The only surviving consumer of the lessons note: it is injected into every
  // PLAN prompt. Measured 2026-08-12 to change plan behaviour (a contradictory
  // ticket gets blocked rather than planned), which is why the plan-stage
  // injection was kept when the analyzer was deleted.
  it("wraps the note with the follow-these preamble", () => {
    expect(lessonsClause("1. do the thing")).toContain("Prompting lessons learned");
    expect(lessonsClause("1. do the thing")).toContain("1. do the thing");
  });

  it("contributes nothing when the note is empty", () => {
    expect(lessonsClause("")).toBe("");
  });

  it("round-trips through the note store", async () => {
    const { actor } = await createActor({ name: uniq("lessons-actor"), kind: "human" });
    const project = await mkProject();
    const body = `lesson-${randomUUID()}`;
    await setLessons(actor.id, project.id, body);
    expect(await getLessons(project.id)).toBe(body);
  });

  it("evicts oldest whole lines when exceeding LESSONS_CAP", async () => {
    const { actor } = await createActor({ name: uniq("lessons-actor"), kind: "human" });
    const project = await mkProject();
    const inputLines = Array.from({ length: 40 }, (_, i) => `- lesson ${String(i).padStart(2, "0")} ${"x".repeat(40)}`);
    await setLessons(actor.id, project.id, inputLines.join("\n"));

    const stored = await getLessons(project.id);
    expect(stored.length).toBeLessThanOrEqual(LESSONS_CAP);
    expect(stored).toContain(inputLines[inputLines.length - 1]);
    expect(stored).not.toContain("- lesson 00");

    const returnedLines = stored.split("\n");
    for (const line of returnedLines) {
      expect(inputLines).toContain(line);
    }
    expect(returnedLines).toEqual(inputLines.slice(inputLines.length - returnedLines.length));
  });

  it("capLessons returns text under cap unchanged and drops a single over-cap line", () => {
    expect(capLessons("- short line")).toBe("- short line");
    expect(capLessons(`- ${"x".repeat(LESSONS_CAP + 10)}`)).toBe("");
  });

  it("isolates lessons per project", async () => {
    const { actor } = await createActor({ name: uniq("lessons-actor"), kind: "human" });
    const projA = await mkProject();
    const projB = await mkProject();
    await setLessons(actor.id, projA.id, "- lesson for A");

    expect(await getLessons(projB.id)).toBe("");
    expect(await getLessons(projA.id)).toContain("- lesson for A");
  });

  it("redacts secrets before applying LESSONS_CAP", async () => {
    const { actor } = await createActor({ name: uniq("lessons-actor"), kind: "human" });
    const project = await mkProject();
    const body = `- first\n- sk-${"a".repeat(1600)}`;
    await setLessons(actor.id, project.id, body);

    const stored = await getLessons(project.id);
    expect(stored).toContain("- first");
    expect(stored).toContain("[redacted]");
    expect(stored).not.toContain("sk-aaaa");
  });
});

describe("harvestLessons", () => {
  it("returns undefined when no findings or checks exist", async () => {
    const { actor } = await createActor({ name: uniq("lessons-actor"), kind: "human" });
    const project = await mkProject();
    const res = await harvestLessons(actor.id, { projectId: project.id, ticketTitle: "Clean run", status: "passed" });
    expect(res).toBeUndefined();
  });

  it("distills a lesson from review findings and appends to prompt-lessons-candidates note", async () => {
    const { actor } = await createActor({ name: uniq("lessons-actor"), kind: "human" });
    const project = await mkProject();
    const res = await harvestLessons(actor.id, {
      projectId: project.id,
      ticketTitle: "Fix Claude Code stderr leakage",
      status: "rejected",
      reviewFindings: "Critical: filterClaudeStderr was not exported for unit tests",
    });
    const candidates = await getCandidates(project.id);
    if (res) {
      expect(candidates.some((c) => c.includes(res))).toBe(true);
    }
    expect(await getLessons(project.id)).toBe("");
  });

  it("isolates harvested lessons to the target project", async () => {
    const { actor } = await createActor({ name: uniq("lessons-actor"), kind: "human" });
    const projA = await mkProject();
    const projB = await mkProject();
    const uniqueLesson = `Always isolate ${uniq("lesson")}`;
    vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      json: async () => ({ choices: [{ text: ` ${uniqueLesson}` }] }),
    } as Response);
    try {
      const res = await harvestLessons(actor.id, {
        projectId: projA.id,
        ticketTitle: "T",
        status: "rejected",
        reviewFindings: "Critical: x",
      });
      expect(res).toBe(uniqueLesson);
      expect((await getCandidates(projA.id)).some((c) => c.includes(uniqueLesson))).toBe(true);
      expect(await getCandidates(projB.id)).toEqual([]);
      expect(await getLessons(projA.id)).toBe("");
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("harvest writes to candidates, not live, and dedupes against live", async () => {
    const { actor } = await createActor({ name: uniq("lessons-actor"), kind: "human" });
    const project = await mkProject();
    const liveLesson = `Already live ${uniq("lesson")}`;
    await setLessons(actor.id, project.id, `- ${liveLesson}`);

    vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      json: async () => ({ choices: [{ text: liveLesson }] }),
    } as Response);
    try {
      const res = await harvestLessons(actor.id, {
        projectId: project.id,
        ticketTitle: "T",
        status: "rejected",
        reviewFindings: "Critical: x",
      });
      expect(res).toBe(liveLesson);
      expect(await getCandidates(project.id)).toEqual([]);
      expect(await getLessons(project.id)).toBe(`- ${liveLesson}`);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("lessonsClause stays empty while only candidates exist", async () => {
    const { actor } = await createActor({ name: uniq("lessons-actor"), kind: "human" });
    const project = await mkProject();
    vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      json: async () => ({ choices: [{ text: "Candidate only rule" }] }),
    } as Response);
    try {
      await harvestLessons(actor.id, {
        projectId: project.id,
        ticketTitle: "T",
        status: "rejected",
        reviewFindings: "Critical: x",
      });
      expect((await getCandidates(project.id)).length).toBe(1);
      expect(lessonsClause(await getLessons(project.id))).toBe("");
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("promoteCandidate moves the line to live and preserves remaining candidate order", async () => {
    const { actor } = await createActor({ name: uniq("lessons-actor"), kind: "human" });
    const project = await mkProject();
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce({ ok: true, json: async () => ({ choices: [{ text: "First rule" }] }) } as Response)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ choices: [{ text: "Second rule" }] }) } as Response)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ choices: [{ text: "Third rule" }] }) } as Response);
    try {
      await harvestLessons(actor.id, { projectId: project.id, ticketTitle: "T1", status: "rejected", reviewFindings: "x" });
      await harvestLessons(actor.id, { projectId: project.id, ticketTitle: "T2", status: "rejected", reviewFindings: "x" });
      await harvestLessons(actor.id, { projectId: project.id, ticketTitle: "T3", status: "rejected", reviewFindings: "x" });

      const result = await promoteCandidate(actor.id, project.id, 1, "- Second rule");
      expect(result.line).toBe("- Second rule");
      expect(await getLessons(project.id)).toBe("- Second rule");
      expect(await getCandidates(project.id)).toEqual(["- First rule", "- Third rule"]);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("rejectCandidate removes the line and leaves live empty", async () => {
    const { actor } = await createActor({ name: uniq("lessons-actor"), kind: "human" });
    const project = await mkProject();
    vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      json: async () => ({ choices: [{ text: "Bad rule" }] }),
    } as Response);
    try {
      await harvestLessons(actor.id, { projectId: project.id, ticketTitle: "T", status: "rejected", reviewFindings: "x" });
      const result = await rejectCandidate(actor.id, project.id, 0);
      expect(result.line).toBe("- Bad rule");
      expect(await getCandidates(project.id)).toEqual([]);
      expect(await getLessons(project.id)).toBe("");
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("promoteCandidate and rejectCandidate throw NotFoundError on out-of-range index and ConflictError on line mismatch", async () => {
    const { actor } = await createActor({ name: uniq("lessons-actor"), kind: "human" });
    const project = await mkProject();
    vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      json: async () => ({ choices: [{ text: "Only rule" }] }),
    } as Response);
    try {
      await harvestLessons(actor.id, { projectId: project.id, ticketTitle: "T", status: "rejected", reviewFindings: "x" });
      await expect(promoteCandidate(actor.id, project.id, 5)).rejects.toThrow(NotFoundError);
      await expect(rejectCandidate(actor.id, project.id, -1)).rejects.toThrow(NotFoundError);
      await expect(promoteCandidate(actor.id, project.id, 0, "- Wrong rule")).rejects.toThrow(ConflictError);
      await expect(rejectCandidate(actor.id, project.id, 0, "- Wrong rule")).rejects.toThrow(ConflictError);
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe("harvestLessons endpoint status", () => {
  const prevEnv = process.env.VIBEOPS_LESSONS_ENDPOINT;

  beforeEach(() => {
    resetLessonsEndpointStatus();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (prevEnv === undefined) delete process.env.VIBEOPS_LESSONS_ENDPOINT;
    else process.env.VIBEOPS_LESSONS_ENDPOINT = prevEnv;
  });

  it("reports never-called before any call", () => {
    expect(getLessonsEndpointStatus().outcome).toBe("never-called");
  });

  it("warns once across two failed fetches and marks unreachable", async () => {
    process.env.VIBEOPS_LESSONS_ENDPOINT = "http://127.0.0.1:59998/x";
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("ECONNREFUSED"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { actor } = await createActor({ name: uniq("lessons-actor"), kind: "human" });
    const project = await mkProject();
    const ctx = { projectId: project.id, ticketTitle: "T", status: "rejected", reviewFindings: "Critical: missing export" };

    expect(await harvestLessons(actor.id, ctx)).toBeUndefined();
    expect(await harvestLessons(actor.id, ctx)).toBeUndefined();

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain("http://127.0.0.1:59998/x");
    expect(warn.mock.calls[0][0]).toContain("VIBEOPS_LESSONS_ENDPOINT");

    const status = getLessonsEndpointStatus();
    expect(status.outcome).toBe("unreachable");
    expect(typeof status.at).toBe("string");
  });

  it("marks unreachable and warns once on non-2xx response", async () => {
    process.env.VIBEOPS_LESSONS_ENDPOINT = "http://127.0.0.1:59998/x";
    vi.spyOn(globalThis, "fetch").mockResolvedValue({ ok: false, status: 503 } as Response);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { actor } = await createActor({ name: uniq("lessons-actor"), kind: "human" });
    const project = await mkProject();

    expect(await harvestLessons(actor.id, { projectId: project.id, ticketTitle: "T", status: "rejected", reviewFindings: "Critical: x" })).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(getLessonsEndpointStatus().outcome).toBe("unreachable");
  });

  it("returns trimmed lesson and sets outcome ok on success without warning", async () => {
    const uniqueLesson = `Always validate ${uniq("lesson")}`;
    vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      json: async () => ({ choices: [{ text: ` ${uniqueLesson}` }] }),
    } as Response);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { actor } = await createActor({ name: uniq("lessons-actor"), kind: "human" });
    const project = await mkProject();

    const res = await harvestLessons(actor.id, { projectId: project.id, ticketTitle: "T", status: "rejected", reviewFindings: "Critical: x" });
    expect(res).toBe(uniqueLesson);
    expect(getLessonsEndpointStatus().outcome).toBe("ok");
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining("lesson harvester endpoint"));
  });

  it("finds the lessons note even after 250 newer project notes", async () => {
    const { actor } = await createActor({ name: uniq("lessons-actor"), kind: "human" });
    const project = await mkProject();
    const body = "- keep this lesson";
    await setLessons(actor.id, project.id, body);

    for (let i = 0; i < 250; i++) {
      await saveNote(actor.id, {
        scope: "project",
        refId: project.id,
        title: `other-note-${i}`,
        body: `note ${i}`,
      });
    }

    expect(await getLessons(project.id)).toBe(body);
  });
});

function initRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "lessons-run-base-"));
  const g = (...a: string[]) => execFileSync("git", a, { cwd: dir });
  g("init", "-b", "main");
  g("config", "user.email", "t@t");
  g("config", "user.name", "t");
  writeFileSync(join(dir, "readme.md"), "base\n");
  g("add", "-A");
  g("commit", "-m", "base");
  return dir;
}

function relayConfig(workdir: string): RelayConfig {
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

describe("forge pipeline agent invocations", () => {
  let workdir: string;
  let counterDir: string;
  let counterFile: string;
  let sandboxRoot: string;

  beforeAll(() => {
    workdir = initRepo();
    counterDir = mkdtempSync(join(tmpdir(), "lessons-ctr-"));
    counterFile = join(counterDir, "count.txt");
    sandboxRoot = mkdtempSync(join(tmpdir(), "lessons-sbx-"));
    process.env.VIBEOPS_SANDBOX_ROOT = sandboxRoot;
  });
  afterAll(() => {
    // Deliberately NOT deleting VIBEOPS_SANDBOX_ROOT. It is a process-wide global
    // that other forge suites read, and this file finishes early — clearing it
    // mid-flight pulled the sandbox root out from under forge-runs and failed
    // hasActiveRun there. Leaving a stale path is harmless; each suite sets its own.
    delete process.env.FAKE_SCRIPT;
    delete process.env.FAKE_COUNTER_FILE;
    delete process.env.FAKE_WRITE;
    for (const d of [workdir, counterDir, sandboxRoot]) rmSync(d, { recursive: true, force: true });
  });

  // Kept from the deleted analyzer suite as its regression guard. The
  // self-improvement analyzer used to fire a FOURTH agent call after every
  // settled run; it was removed because it produced one useful proposal across
  // four scored failures (duplicating a check that already existed) into a note
  // nothing read. If this count ever returns to 4, something re-added a
  // post-settle model call.
  it("a run costs exactly three agent calls: plan, work, review", async () => {
    const { actor } = await createActor({ name: uniq("lessons-actor"), kind: "human" });
    const project = await createProject({ key: uniq("lessons-proj"), name: "Lessons" });
    const ticket = await createTicket(actor.id, { projectId: project.id, title: "Invocation count" });

    process.env.FAKE_SCRIPT = "plan,work,review-pass";
    process.env.FAKE_COUNTER_FILE = counterFile;
    process.env.FAKE_WRITE = "1";

    const { runId } = await startPipeline(actor.id, relayConfig(workdir), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    // The analyzer was fire-and-forget after settle, so a late 4th call would land
    // shortly after awaitRun resolved. Give it room to show up before asserting.
    await new Promise((r) => setTimeout(r, 300));
    expect(readFileSync(counterFile, "utf-8")).toBe("3");
  }, 15_000);
});

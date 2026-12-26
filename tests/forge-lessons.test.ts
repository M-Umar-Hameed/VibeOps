import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { getLessons, setLessons, getCandidates, promoteCandidate, rejectCandidate, lessonsClause, harvestLessons, getLessonsEndpointStatus, resetLessonsEndpointStatus, LESSONS_CAP, capLessons } from "../src/forge/lessons.js";
import { NotFoundError, ConflictError } from "../src/services/errors.js";
import { startPipeline, awaitRun } from "../src/forge/runs.js";
import { createActor, listActors } from "../src/services/actors.js";
import { createProject } from "../src/services/projects.js";
import { createTicket } from "../src/services/tickets.js";
import { saveNote, listNotes } from "../src/services/notes.js";
import { addComment } from "../src/services/comments.js";
import { settle, type Run } from "../src/forge/run-state.js";
import { randomUUID } from "node:crypto";
import type { RelayConfig } from "../src/relay/config.js";
import { UNTRUSTED_CLAUSE } from "../src/relay/prompts.js";
import { withSetting } from "./helpers/settings.js";

const { runAgentStub } = vi.hoisted(() => ({
  runAgentStub: { fn: undefined as ((...args: any[]) => Promise<{ ok: boolean; output: string }>) | undefined },
}));
vi.mock("../src/relay/dispatch.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../src/relay/dispatch.js")>();
  return {
    ...orig,
    runAgent: (...args: any[]) => (runAgentStub.fn ? runAgentStub.fn(...args) : (orig.runAgent as any)(...args)),
  };
});
vi.mock("../src/knowledge/embedder.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../src/knowledge/embedder.js")>();
  return {
    ...orig,
    getEmbedder: () => new orig.FakeEmbedder(16),
  };
});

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
    const { actor } = await createActor({ name: uniq("lessons-actor"), kind: "human", role: "admin" });
    const project = await mkProject();
    const body = `lesson-${randomUUID()}`;
    await setLessons(actor.id, project.id, body);
    expect(await getLessons(project.id)).toBe(body);
  });

  it("evicts oldest whole lines when exceeding LESSONS_CAP", async () => {
    const { actor } = await createActor({ name: uniq("lessons-actor"), kind: "human", role: "admin" });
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
    const { actor } = await createActor({ name: uniq("lessons-actor"), kind: "human", role: "admin" });
    const projA = await mkProject();
    const projB = await mkProject();
    await setLessons(actor.id, projA.id, "- lesson for A");

    expect(await getLessons(projB.id)).toBe("");
    expect(await getLessons(projA.id)).toContain("- lesson for A");
  });

  it("redacts secrets before applying LESSONS_CAP", async () => {
    const { actor } = await createActor({ name: uniq("lessons-actor"), kind: "human", role: "admin" });
    const project = await mkProject();
    const body = `- first\n- sk-${"a".repeat(1600)}`;
    await setLessons(actor.id, project.id, body);

    const stored = await getLessons(project.id);
    expect(stored).toContain("- first");
    expect(stored).toContain("[redacted]");
    expect(stored).not.toContain("sk-aaaa");
  });

  it("a lessons note by a member is ignored", async () => {
    const { actor: admin } = await createActor({ name: uniq("lessons-admin"), kind: "human", role: "admin" });
    const { actor: member } = await createActor({ name: uniq("lessons-member"), kind: "human" });
    const project = await mkProject();
    await setLessons(admin.id, project.id, "- admin rule");
    await saveNote(member.id, { body: "- member rule", scope: "project", refId: project.id, title: "prompt-lessons" });

    expect(await getLessons(project.id)).toBe("- admin rule");
  });
});

describe("harvestLessons", () => {
  it("returns undefined when no findings or checks exist", async () => {
    const { actor } = await createActor({ name: uniq("lessons-actor"), kind: "human", role: "admin" });
    const project = await mkProject();
    const res = await harvestLessons(actor.id, { projectId: project.id, ticketTitle: "Clean run", status: "passed" });
    expect(res).toBeUndefined();
  });

  it("distills a lesson from review findings and appends to prompt-lessons-candidates note", async () => {
    const { actor } = await createActor({ name: uniq("lessons-actor"), kind: "human", role: "admin" });
    const project = await mkProject();
    const res = await harvestLessons(actor.id, {
      projectId: project.id,
      ticketTitle: "Fix Claude Code stderr leakage",
      status: "rejected", reviewer: "agy",
      reviewFindings: "Critical: filterClaudeStderr was not exported for unit tests",
    });
    const candidates = await getCandidates(project.id);
    if (res) {
      expect(candidates.some((c) => c.includes(res))).toBe(true);
    }
    expect(await getLessons(project.id)).toBe("");
  });

  it("isolates harvested lessons to the target project", async () => {
    const cfgPath = join(tmpdir(), `relay-cfg-${Date.now()}-${randomUUID().slice(0, 6)}.json`);
    writeFileSync(cfgPath, JSON.stringify({
      workdir: ".",
      agents: {
        agy: {
          cmd: ["agy", "-p", "--model", "{model}", "{prompt}"],
          roles: ["plan"],
          models: [{ name: "gemini-4-hydrogen-low", tier: "free", quality: 2 }],
        },
      },
    }));
    const prevCfg = process.env.VIBEOPS_RELAY_CONFIG;
    process.env.VIBEOPS_RELAY_CONFIG = cfgPath;

    const { actor } = await createActor({ name: uniq("lessons-actor"), kind: "human", role: "admin" });
    const projA = await mkProject();
    const projB = await mkProject();
    const uniqueLesson = `Always isolate ${uniq("lesson")}`;
    runAgentStub.fn = async () => ({ ok: true, output: `RULE: ${uniqueLesson}` });
    try {
      const res = await harvestLessons(actor.id, {
        projectId: projA.id,
        ticketTitle: "T",
        status: "rejected", reviewer: "agy",
        reviewFindings: "Critical: x",
      });
      expect(res).toBe(uniqueLesson);
      expect((await getCandidates(projA.id)).some((c) => c.includes(uniqueLesson))).toBe(true);
      expect(await getCandidates(projB.id)).toEqual([]);
      expect(await getLessons(projA.id)).toBe("");
    } finally {
      runAgentStub.fn = undefined;
      if (prevCfg === undefined) delete process.env.VIBEOPS_RELAY_CONFIG;
      else process.env.VIBEOPS_RELAY_CONFIG = prevCfg;
      try { unlinkSync(cfgPath); } catch {}
    }
  });

  it("harvest writes to candidates, not live, and dedupes against live", async () => {
    const cfgPath = join(tmpdir(), `relay-cfg-${Date.now()}-${randomUUID().slice(0, 6)}.json`);
    writeFileSync(cfgPath, JSON.stringify({
      workdir: ".",
      agents: {
        agy: {
          cmd: ["agy", "-p", "--model", "{model}", "{prompt}"],
          roles: ["plan"],
          models: [{ name: "gemini-4-hydrogen-low", tier: "free", quality: 2 }],
        },
      },
    }));
    const prevCfg = process.env.VIBEOPS_RELAY_CONFIG;
    process.env.VIBEOPS_RELAY_CONFIG = cfgPath;

    const { actor } = await createActor({ name: uniq("lessons-actor"), kind: "human", role: "admin" });
    const project = await mkProject();
    const liveLesson = `Already live ${uniq("lesson")}`;
    await setLessons(actor.id, project.id, `- ${liveLesson}`);

    runAgentStub.fn = async () => ({ ok: true, output: `RULE: ${liveLesson}` });
    try {
      const res = await harvestLessons(actor.id, {
        projectId: project.id,
        ticketTitle: "T",
        status: "rejected", reviewer: "agy",
        reviewFindings: "Critical: x",
      });
      expect(res).toBe(liveLesson);
      expect(await getCandidates(project.id)).toEqual([]);
      expect(await getLessons(project.id)).toBe(`- ${liveLesson}`);
    } finally {
      runAgentStub.fn = undefined;
      if (prevCfg === undefined) delete process.env.VIBEOPS_RELAY_CONFIG;
      else process.env.VIBEOPS_RELAY_CONFIG = prevCfg;
      try { unlinkSync(cfgPath); } catch {}
    }
  });

  it("lessonsClause stays empty while only candidates exist", async () => {
    const cfgPath = join(tmpdir(), `relay-cfg-${Date.now()}-${randomUUID().slice(0, 6)}.json`);
    writeFileSync(cfgPath, JSON.stringify({
      workdir: ".",
      agents: {
        agy: {
          cmd: ["agy", "-p", "--model", "{model}", "{prompt}"],
          roles: ["plan"],
          models: [{ name: "gemini-4-hydrogen-low", tier: "free", quality: 2 }],
        },
      },
    }));
    const prevCfg = process.env.VIBEOPS_RELAY_CONFIG;
    process.env.VIBEOPS_RELAY_CONFIG = cfgPath;

    const { actor } = await createActor({ name: uniq("lessons-actor"), kind: "human", role: "admin" });
    const project = await mkProject();
    runAgentStub.fn = async () => ({ ok: true, output: "RULE: Candidate only rule" });
    try {
      await harvestLessons(actor.id, {
        projectId: project.id,
        ticketTitle: "T",
        status: "rejected", reviewer: "agy",
        reviewFindings: "Critical: x",
      });
      expect((await getCandidates(project.id)).length).toBe(1);
      expect(lessonsClause(await getLessons(project.id))).toBe("");
    } finally {
      runAgentStub.fn = undefined;
      if (prevCfg === undefined) delete process.env.VIBEOPS_RELAY_CONFIG;
      else process.env.VIBEOPS_RELAY_CONFIG = prevCfg;
      try { unlinkSync(cfgPath); } catch {}
    }
  });

  it("promoteCandidate moves the line to live and preserves remaining candidate order", async () => {
    const cfgPath = join(tmpdir(), `relay-cfg-${Date.now()}-${randomUUID().slice(0, 6)}.json`);
    writeFileSync(cfgPath, JSON.stringify({
      workdir: ".",
      agents: {
        agy: {
          cmd: ["agy", "-p", "--model", "{model}", "{prompt}"],
          roles: ["plan"],
          models: [{ name: "gemini-4-hydrogen-low", tier: "free", quality: 2 }],
        },
      },
    }));
    const prevCfg = process.env.VIBEOPS_RELAY_CONFIG;
    process.env.VIBEOPS_RELAY_CONFIG = cfgPath;

    const { actor } = await createActor({ name: uniq("lessons-actor"), kind: "human", role: "admin" });
    const project = await mkProject();
    let n = 0;
    const rules = ["First rule", "Second rule", "Third rule"];
    runAgentStub.fn = async () => ({ ok: true, output: `RULE: ${rules[n++]}` });
    try {
      await harvestLessons(actor.id, { projectId: project.id, ticketTitle: "T1", status: "rejected", reviewer: "agy", reviewFindings: "x" });
      await harvestLessons(actor.id, { projectId: project.id, ticketTitle: "T2", status: "rejected", reviewer: "agy", reviewFindings: "x" });
      await harvestLessons(actor.id, { projectId: project.id, ticketTitle: "T3", status: "rejected", reviewer: "agy", reviewFindings: "x" });

      const result = await promoteCandidate(actor.id, project.id, 1, "- Second rule");
      expect(result.line).toBe("- Second rule");
      expect(await getLessons(project.id)).toBe("- Second rule");
      expect(await getCandidates(project.id)).toEqual(["- First rule", "- Third rule"]);
    } finally {
      runAgentStub.fn = undefined;
      if (prevCfg === undefined) delete process.env.VIBEOPS_RELAY_CONFIG;
      else process.env.VIBEOPS_RELAY_CONFIG = prevCfg;
      try { unlinkSync(cfgPath); } catch {}
    }
  });

  it("rejectCandidate removes the line and leaves live empty", async () => {
    const cfgPath = join(tmpdir(), `relay-cfg-${Date.now()}-${randomUUID().slice(0, 6)}.json`);
    writeFileSync(cfgPath, JSON.stringify({
      workdir: ".",
      agents: {
        agy: {
          cmd: ["agy", "-p", "--model", "{model}", "{prompt}"],
          roles: ["plan"],
          models: [{ name: "gemini-4-hydrogen-low", tier: "free", quality: 2 }],
        },
      },
    }));
    const prevCfg = process.env.VIBEOPS_RELAY_CONFIG;
    process.env.VIBEOPS_RELAY_CONFIG = cfgPath;

    const { actor } = await createActor({ name: uniq("lessons-actor"), kind: "human", role: "admin" });
    const project = await mkProject();
    runAgentStub.fn = async () => ({ ok: true, output: "RULE: Bad rule" });
    try {
      await harvestLessons(actor.id, { projectId: project.id, ticketTitle: "T", status: "rejected", reviewer: "agy", reviewFindings: "x" });
      const result = await rejectCandidate(actor.id, project.id, 0);
      expect(result.line).toBe("- Bad rule");
      expect(await getCandidates(project.id)).toEqual([]);
      expect(await getLessons(project.id)).toBe("");
    } finally {
      runAgentStub.fn = undefined;
      if (prevCfg === undefined) delete process.env.VIBEOPS_RELAY_CONFIG;
      else process.env.VIBEOPS_RELAY_CONFIG = prevCfg;
      try { unlinkSync(cfgPath); } catch {}
    }
  });

  it("promoteCandidate and rejectCandidate throw NotFoundError on out-of-range index and ConflictError on line mismatch", async () => {
    const cfgPath = join(tmpdir(), `relay-cfg-${Date.now()}-${randomUUID().slice(0, 6)}.json`);
    writeFileSync(cfgPath, JSON.stringify({
      workdir: ".",
      agents: {
        agy: {
          cmd: ["agy", "-p", "--model", "{model}", "{prompt}"],
          roles: ["plan"],
          models: [{ name: "gemini-4-hydrogen-low", tier: "free", quality: 2 }],
        },
      },
    }));
    const prevCfg = process.env.VIBEOPS_RELAY_CONFIG;
    process.env.VIBEOPS_RELAY_CONFIG = cfgPath;

    const { actor } = await createActor({ name: uniq("lessons-actor"), kind: "human", role: "admin" });
    const project = await mkProject();
    runAgentStub.fn = async () => ({ ok: true, output: "RULE: Only rule" });
    try {
      await harvestLessons(actor.id, { projectId: project.id, ticketTitle: "T", status: "rejected", reviewer: "agy", reviewFindings: "x" });
      await expect(promoteCandidate(actor.id, project.id, 5)).rejects.toThrow(NotFoundError);
      await expect(rejectCandidate(actor.id, project.id, -1)).rejects.toThrow(NotFoundError);
      await expect(promoteCandidate(actor.id, project.id, 0, "- Wrong rule")).rejects.toThrow(ConflictError);
      await expect(rejectCandidate(actor.id, project.id, 0, "- Wrong rule")).rejects.toThrow(ConflictError);
    } finally {
      runAgentStub.fn = undefined;
      if (prevCfg === undefined) delete process.env.VIBEOPS_RELAY_CONFIG;
      else process.env.VIBEOPS_RELAY_CONFIG = prevCfg;
      try { unlinkSync(cfgPath); } catch {}
    }
  });
});

describe("harvestRunLessons", () => {
  it("harvested lessons are written by an admin even when the first actor is a member", async () => {
    const cfgPath = join(tmpdir(), `relay-cfg-${Date.now()}-${randomUUID().slice(0, 6)}.json`);
    writeFileSync(cfgPath, JSON.stringify({
      workdir: ".",
      agents: {
        agy: {
          cmd: ["agy", "-p", "--model", "{model}", "{prompt}"],
          roles: ["plan"],
          models: [{ name: "gemini-4-hydrogen-low", tier: "free", quality: 2 }],
        },
      },
    }));
    const prevCfg = process.env.VIBEOPS_RELAY_CONFIG;
    process.env.VIBEOPS_RELAY_CONFIG = cfgPath;

    const { actor: member } = await createActor({ name: uniq("lessons-member"), kind: "human" });
    const { actor: admin } = await createActor({ name: uniq("lessons-admin"), kind: "human", role: "admin" });
    const project = await mkProject();
    const ticket = await createTicket(admin.id, { projectId: project.id, title: "Harvest by admin" });
    await addComment(admin.id, ticket.id, "VERDICT: FAIL\nCritical: missing export", "review");
    const uniqueLesson = `Always export ${uniq("lesson")}`;
    runAgentStub.fn = async () => ({ ok: true, output: `RULE: ${uniqueLesson}` });
    try {
      settle({
        id: randomUUID(), ticketId: ticket.id, stage: "review", status: "rejected",
        agents: { plan: "agy", work: "agy", review: "agy" }, startedAt: new Date().toISOString(),
        logPath: join(tmpdir(), `run-${randomUUID()}.log`), runToken: randomUUID(),
      } as unknown as Run, "rejected");
      await vi.waitFor(async () => {
        expect((await getCandidates(project.id)).some((c) => c.includes(uniqueLesson))).toBe(true);
      });
      // The first admin in the shared DB may be an earlier test's admin, so check the role, not the id.
      const [note] = await listNotes({ scope: "project", refId: project.id, title: "prompt-lessons-candidates" });
      const author = (await listActors()).find((a) => a.id === note.actorId);
      expect(author?.role).toBe("admin");
      expect(note.actorId).not.toBe(member.id);
    } finally {
      runAgentStub.fn = undefined;
      if (prevCfg === undefined) delete process.env.VIBEOPS_RELAY_CONFIG;
      else process.env.VIBEOPS_RELAY_CONFIG = prevCfg;
      try { unlinkSync(cfgPath); } catch {}
    }
  });
});

describe("harvestLessons endpoint status", () => {
  let cfgPath = "";
  const prevCfg = process.env.VIBEOPS_RELAY_CONFIG;

  beforeAll(() => {
    cfgPath = join(tmpdir(), `relay-cfg-status-${Date.now()}-${randomUUID().slice(0, 6)}.json`);
    writeFileSync(cfgPath, JSON.stringify({
      workdir: ".",
      agents: {
        agy: {
          cmd: ["agy", "-p", "--model", "{model}", "{prompt}"],
          roles: ["plan"],
          models: [{ name: "gemini-4-hydrogen-low", tier: "free", quality: 2 }],
        },
        other: {
          cmd: ["other", "--m", "{model}", "{prompt}"],
          roles: ["plan"],
          models: [{ name: "custom-model", tier: "free", quality: 2 }],
        },
      },
    }));
  });

  afterAll(() => {
    if (prevCfg === undefined) delete process.env.VIBEOPS_RELAY_CONFIG;
    else process.env.VIBEOPS_RELAY_CONFIG = prevCfg;
    try { unlinkSync(cfgPath); } catch {}
  });

  beforeEach(() => {
    resetLessonsEndpointStatus();
    process.env.VIBEOPS_RELAY_CONFIG = cfgPath;
  });

  afterEach(() => {
    runAgentStub.fn = undefined;
    vi.restoreAllMocks();
    if (prevCfg === undefined) delete process.env.VIBEOPS_RELAY_CONFIG;
    else process.env.VIBEOPS_RELAY_CONFIG = prevCfg;
  });

  it("reports never-called before any call", () => {
    expect(getLessonsEndpointStatus().outcome).toBe("never-called");
  });

  it("warns once across two failed agent calls and marks unreachable", async () => {
    runAgentStub.fn = async () => ({ ok: false, output: "timed out" });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { actor } = await createActor({ name: uniq("lessons-actor"), kind: "human", role: "admin" });
    const project = await mkProject();
    const ctx = { projectId: project.id, ticketTitle: "T", status: "rejected", reviewer: "agy:gemini-4-hydrogen-low", reviewFindings: "Critical: missing export" };

    expect(await harvestLessons(actor.id, ctx)).toBeUndefined();
    expect(await harvestLessons(actor.id, ctx)).toBeUndefined();

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain("agy:gemini-4-hydrogen-low");
    expect(warn.mock.calls[0][0]).toContain("forge.lessons.agent");

    const status = getLessonsEndpointStatus();
    expect(status.outcome).toBe("unreachable");
    expect(typeof status.at).toBe("string");
    expect(await getCandidates(project.id)).toEqual([]);
  });

  it("marks unreachable on thrown stub, missing agent, and unknown model", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { actor } = await createActor({ name: uniq("lessons-actor"), kind: "human", role: "admin" });
    const project = await mkProject();
    const ctx = { projectId: project.id, ticketTitle: "T", status: "rejected", reviewer: "agy", reviewFindings: "Critical: x" };

    runAgentStub.fn = async () => { throw new Error("spawn failed"); };
    expect(await harvestLessons(actor.id, ctx)).toBeUndefined();
    expect(getLessonsEndpointStatus().outcome).toBe("unreachable");

    resetLessonsEndpointStatus();
    runAgentStub.fn = async () => ({ ok: true, output: "RULE: Should not run" });
    await withSetting("forge.lessons.agent", "nope", async () => {
      expect(await harvestLessons(actor.id, ctx)).toBeUndefined();
      expect(getLessonsEndpointStatus().outcome).toBe("unreachable");
    });

    resetLessonsEndpointStatus();
    await withSetting("forge.lessons.agent", "agy", () => withSetting("forge.lessons.model", "unknown-model", async () => {
      expect(await harvestLessons(actor.id, ctx)).toBeUndefined();
      expect(getLessonsEndpointStatus().outcome).toBe("unreachable");
    }));
  });

  it("returns trimmed lesson and sets outcome ok on success without warning", async () => {
    const uniqueLesson = `Always validate ${uniq("lesson")}`;
    runAgentStub.fn = async () => ({ ok: true, output: `RULE: ${uniqueLesson}` });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { actor } = await createActor({ name: uniq("lessons-actor"), kind: "human", role: "admin" });
    const project = await mkProject();

    const res = await harvestLessons(actor.id, { projectId: project.id, ticketTitle: "T", status: "rejected", reviewer: "agy", reviewFindings: "Critical: x" });
    expect(res).toBe(uniqueLesson);
    expect(getLessonsEndpointStatus().outcome).toBe("ok");
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining("lesson writer agent"));
  });

  it("returns undefined and saves nothing when output has no RULE: line, while tracker is ok", async () => {
    runAgentStub.fn = async () => ({ ok: true, output: "No rule found here." });
    const { actor } = await createActor({ name: uniq("lessons-actor"), kind: "human", role: "admin" });
    const project = await mkProject();

    const res = await harvestLessons(actor.id, { projectId: project.id, ticketTitle: "T", status: "rejected", reviewer: "agy", reviewFindings: "Critical: x" });
    expect(res).toBeUndefined();
    expect(getLessonsEndpointStatus().outcome).toBe("ok");
    expect(await getCandidates(project.id)).toEqual([]);
  });

  it("uses the lane that reviewed the run when no lane is set, and skips without one", async () => {
    const seen: unknown[] = [];
    runAgentStub.fn = async (agent, _prompt, _cwd, _onData, _onSpawn, _onAbort, model) => {
      seen.push([agent.cmd[0], model]);
      return { ok: true, output: "RULE: Review lane rule" };
    };
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { actor } = await createActor({ name: uniq("lessons-actor"), kind: "human", role: "admin" });
    const project = await mkProject();
    const ctx = { projectId: project.id, ticketTitle: "T", status: "rejected", reviewFindings: "Critical: x" };

    expect(await harvestLessons(actor.id, { ...ctx, reviewer: "other:custom-model" })).toBe("Review lane rule");
    expect(seen).toEqual([["other", "custom-model"]]);
    expect(await harvestLessons(actor.id, ctx)).toBeUndefined();
    expect(seen).toHaveLength(1);
    expect(getLessonsEndpointStatus().outcome).toBe("unreachable");
  });

  it("honours forge.lessons.agent and forge.lessons.model settings", async () => {
    let seenAgent: any;
    let seenModel: any;
    runAgentStub.fn = async (agent, _prompt, _cwd, _onData, _onSpawn, _onAbort, model) => {
      seenAgent = agent;
      seenModel = model;
      return { ok: true, output: "RULE: Custom setting rule" };
    };
    const { actor } = await createActor({ name: uniq("lessons-actor"), kind: "human", role: "admin" });
    const project = await mkProject();

    await withSetting("forge.lessons.agent", "other", async () => {
      await withSetting("forge.lessons.model", "custom-model", async () => {
        const res = await harvestLessons(actor.id, { projectId: project.id, ticketTitle: "T", status: "rejected", reviewer: "agy", reviewFindings: "Critical: x" });
        expect(res).toBe("Custom setting rule");
      });
    });
    expect(seenAgent.cmd).toEqual(["other", "--m", "custom-model", "{prompt}"]);
    expect(seenModel).toBe("custom-model");
  });

  it("passes full findings inside untrusted fence, caps inputs, and runs in a temp dir", async () => {
    let capturedPrompt = "";
    let capturedCwd = "";
    let cwdExistedDuringCall = false;
    runAgentStub.fn = async (_agent, prompt, cwd) => {
      capturedPrompt = prompt;
      capturedCwd = cwd;
      cwdExistedDuringCall = existsSync(cwd);
      return { ok: true, output: `RULE: ${"X".repeat(250)}` };
    };
    const { actor } = await createActor({ name: uniq("lessons-actor"), kind: "human", role: "admin" });
    const project = await mkProject();

    const findings3500 = `START_3500_${"a".repeat(3470)}_END_3500`;
    const checks2000 = `CHECK_HEAD_${"b".repeat(1970)}_CHECK_TAIL`;
    const res = await harvestLessons(actor.id, {
      projectId: project.id,
      ticketTitle: "My Ticket",
      status: "rejected", reviewer: "agy",
      reviewFindings: findings3500,
      checkOutput: checks2000,
      changedFiles: ["src/a.ts", "src/b.ts"],
    });

    expect(res).toHaveLength(200);
    expect(capturedPrompt).toContain('<UNTRUSTED label="review-findings">');
    expect(capturedPrompt).toContain(findings3500);
    expect(capturedPrompt).toContain("</UNTRUSTED>");
    expect(capturedPrompt).toContain(UNTRUSTED_CLAUSE);
    expect(capturedPrompt).toContain('<UNTRUSTED label="failing-checks">');
    expect(capturedPrompt).toContain("_CHECK_TAIL");
    expect(capturedPrompt).not.toContain("CHECK_HEAD_");
    expect(capturedPrompt).toContain('<UNTRUSTED label="changed-files">');
    expect(capturedPrompt).toContain("src/a.ts\nsrc/b.ts");

    expect(capturedCwd.startsWith(tmpdir())).toBe(true);
    expect(capturedCwd).not.toBe(process.cwd());
    expect(cwdExistedDuringCall).toBe(true);
    expect(existsSync(capturedCwd)).toBe(false);

    const findings5000 = `${"c".repeat(4000)}TAIL_CUT_OFF`;
    await harvestLessons(actor.id, {
      projectId: project.id,
      ticketTitle: "T2",
      status: "rejected", reviewer: "agy",
      reviewFindings: findings5000,
    });
    expect(capturedPrompt).not.toContain("TAIL_CUT_OFF");
  });

  it("finds the lessons note even after 250 newer project notes", async () => {
    const { actor } = await createActor({ name: uniq("lessons-actor"), kind: "human", role: "admin" });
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
    for (const d of [workdir, counterDir, sandboxRoot]) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  // Kept from the deleted analyzer suite as its regression guard. The
  // self-improvement analyzer used to fire a FOURTH agent call after every
  // settled run; it was removed because it produced one useful proposal across
  // four scored failures (duplicating a check that already existed) into a note
  // nothing read. If this count ever returns to 4, something re-added a
  // post-settle model call.
  it("a run costs exactly three agent calls: plan, work, review", async () => {
    const { actor } = await createActor({ name: uniq("lessons-actor"), kind: "human", role: "admin" });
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
  });
});

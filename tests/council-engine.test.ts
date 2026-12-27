import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { existsSync, mkdtempSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { startCouncil, getCouncil, getCouncilOutput, submitAnswers, createTicketFromCouncil } from "../src/council/runs.js";
import { createActor } from "../src/services/actors.js";
import { createProject } from "../src/services/projects.js";
import { ConflictError } from "../src/services/errors.js";
import type { RelayConfig } from "../src/relay/config.js";
import { app } from "../src/api/app.js";
import { getTicket } from "../src/services/history.js";
import { randomUUID } from "node:crypto";
import { restoreCouncilSessions } from "../src/council/runs.js";
import { loadCouncilSessions, saveCouncilSessions } from "../src/council/store.js";
import { engine } from "../src/local-llm/engine.js";
import { withSetting } from "./helpers/settings.js";

process.env.EMBED_PROVIDER = "fake";

const __dirname = dirname(fileURLToPath(import.meta.url));
const FAKE_AGENT = join(__dirname, "fixtures", "fake-agent.mjs");

function initRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "council-run-base-"));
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

let workdir: string;
let counterDir: string;
let counterFile: string;

beforeEach(() => {
  workdir = initRepo();
  counterDir = mkdtempSync(join(tmpdir(), "council-run-ctr-"));
  counterFile = join(counterDir, "counter.txt");
});

afterEach(() => {
  delete process.env.FAKE_SCRIPT;
  delete process.env.FAKE_COUNTER_FILE;
  delete process.env.FAKE_WRITE;
  rmSync(workdir, { recursive: true, force: true });
  rmSync(counterDir, { recursive: true, force: true });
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

function setScript(script: string, write?: boolean): void {
  process.env.FAKE_SCRIPT = script;
  process.env.FAKE_COUNTER_FILE = counterFile;
  if (write) process.env.FAKE_WRITE = "1";
  else delete process.env.FAKE_WRITE;
}

// 60s, not 20s: this spawns real persona child processes, and under full-suite
// parallel load the box is saturated enough that 20s occasionally elapses before
// the council settles. The assertion still fails if the status never arrives —
// only the patience is raised, no behavior is masked.
async function waitForStatus(id: string, statuses: string[], timeoutMs = 60_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const council = getCouncil(id);
    if (statuses.includes(council.status)) return council;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`timed out waiting for status ${statuses.join("|")} — got ${JSON.stringify(getCouncil(id))} :: ${getCouncilOutput(id, 0)?.chunk?.slice(-500)}`);
}

describe("council engine", () => {
  it("(a) evaluate with FAKE_SCRIPT 'persona,persona,persona,chairman-go'", async () => {
    const { actor } = await createActor({ name: uniq("council-actor"), kind: "human" });
    setScript("persona,persona,persona,chairman-go");

    const { councilId } = await startCouncil(actor.id, relayConfig(), { prompt: "a prompt long enough to pass" });
    const c = await waitForStatus(councilId, ["decided"]);
    
    expect((c as any).rating).toBe(8);
    expect((c as any).decision).toBe("GO");
    
    const out = getCouncilOutput(councilId, 0);
    expect(out?.chunk).toContain("=== COUNCIL believer ===");
    expect(out?.chunk).toContain("=== COUNCIL investor ===");
    expect(out?.chunk).toContain("=== COUNCIL skeptic ===");
    expect(out?.chunk).toContain("=== COUNCIL chairman ===");
  });

  it("(b) 'persona,persona,persona,chairman-questions' -> submitAnswers", async () => {
    const { actor } = await createActor({ name: uniq("council-actor"), kind: "human" });
    setScript("persona,persona,persona,chairman-questions");

    const { councilId } = await startCouncil(actor.id, relayConfig(), { prompt: "a prompt long enough to pass" });
    const c = await waitForStatus(councilId, ["awaiting-answers"]);
    
    expect((c as any).questions).toHaveLength(2);
    expect(c.status).toBe("awaiting-answers");

    // After submitAnswers, the next run will be chairman-go
    setScript("chairman-go");
    await submitAnswers(councilId, relayConfig(), ["a", "b"]);
    const c2 = await waitForStatus(councilId, ["decided"]);
    expect(c2.status).toBe("decided");
    expect((c2 as any).decision).toBe("GO");
  });

  it("(c) create-ticket on GO creates a ticket, session consumed, second create ConflictError", async () => {
    const { actor } = await createActor({ name: uniq("council-actor"), kind: "human" });
    const project = await createProject({ key: uniq("proj"), name: "Proj" });
    setScript("persona,persona,persona,chairman-go");

    const { councilId } = await startCouncil(actor.id, relayConfig(), { prompt: "a prompt long enough to pass" });
    await waitForStatus(councilId, ["decided"]);
    
    const ticket = await createTicketFromCouncil(actor.id, councilId, project.id);
    expect(ticket).toBeDefined();
    
    const t = await getTicket(ticket.id);
    expect(t.body).toContain("---\nCouncil verdict: 8/10 GO (round 1)");
    
    const c = getCouncil(councilId);
    expect(c.status).toBe("consumed");

    await expect(createTicketFromCouncil(actor.id, councilId, project.id)).rejects.toThrow(ConflictError);
  });

  it("create-ticket carries requiresVerification onto the ticket", async () => {
    const { actor } = await createActor({ name: uniq("council-actor"), kind: "human" });
    const project = await createProject({ key: uniq("proj"), name: "Proj" });
    setScript("persona,persona,persona,chairman-go");
    const { councilId } = await startCouncil(actor.id, relayConfig(), { prompt: "a prompt long enough to pass" });
    await waitForStatus(councilId, ["decided"]);
    const ticket = await createTicketFromCouncil(actor.id, councilId, project.id, false, true);
    expect((await getTicket(ticket.id)).requiresVerification).toBe(true);
  });

  it("create-ticket with a malformed or unknown projectId is a not-found, not a raw SQL error", async () => {
    const { actor } = await createActor({ name: uniq("council-actor"), kind: "human" });
    setScript("persona,persona,persona,chairman-go");
    const { councilId } = await startCouncil(actor.id, relayConfig(), { prompt: "a prompt long enough to pass" });
    await waitForStatus(councilId, ["decided"]);
    await expect(createTicketFromCouncil(actor.id, councilId, "nope")).rejects.toThrow(/project not found/);
    await expect(createTicketFromCouncil(actor.id, councilId, randomUUID())).rejects.toThrow(/project not found/);
    expect(getCouncil(councilId).status).toBe("decided");
  });

  it("(d) create-ticket on NEEDS-INFO without force -> ConflictError, with force -> ticket", async () => {
    const { actor } = await createActor({ name: uniq("council-actor"), kind: "human" });
    const project = await createProject({ key: uniq("proj"), name: "Proj" });
    setScript("persona,persona,persona,chairman-questions");

    const { councilId } = await startCouncil(actor.id, relayConfig(), { prompt: "a prompt long enough to pass" });
    await waitForStatus(councilId, ["awaiting-answers"]);
    
    await expect(createTicketFromCouncil(actor.id, councilId, project.id)).rejects.toThrow(ConflictError);
    
    const ticket = await createTicketFromCouncil(actor.id, councilId, project.id, true);
    expect(ticket).toBeDefined();
  });

  it("(e) prompt too short -> error", async () => {
    const { actor } = await createActor({ name: uniq("council-actor"), kind: "human" });
    await expect(startCouncil(actor.id, relayConfig(), { prompt: "short" })).rejects.toThrow("prompt must be between 10 and 10000 characters");
  });

  it("(f) persona output blocks never interleave: each header followed only by its own text", async () => {
    const { actor } = await createActor({ name: uniq("council-actor"), kind: "human" });
    setScript("persona-staggered,persona-staggered,persona-staggered,chairman-go");

    const { councilId } = await startCouncil(actor.id, relayConfig(), { prompt: "a prompt long enough to pass" });
    await waitForStatus(councilId, ["decided"]);

    const out = getCouncilOutput(councilId, 0)!.chunk;
    const sections = out.split(/^=== COUNCIL (believer|investor|skeptic|chairman) ===$/m);
    // sections: [pre, role1, body1, role2, body2, ...]
    const byRole: Record<string, string> = {};
    for (let i = 1; i < sections.length; i += 2) byRole[sections[i]] = sections[i + 1];

    expect(byRole.believer).toContain("believer view: fine idea");
    expect(byRole.believer).not.toContain("investor view");
    expect(byRole.believer).not.toContain("skeptic view");
    expect(byRole.investor).toContain("investor view: fine idea");
    expect(byRole.investor).not.toContain("believer view");
    expect(byRole.investor).not.toContain("skeptic view");
    expect(byRole.skeptic).toContain("skeptic view: fine idea");
    expect(byRole.skeptic).not.toContain("believer view");
    expect(byRole.skeptic).not.toContain("investor view");
  });

  it("(g) GET /council lists active session (admin), 404 detail stays 404", async () => {
    const { actor, apiKey } = await createActor({ name: uniq("council-actor"), kind: "human", role: "admin" });
    const adminH = { Authorization: `Bearer ${apiKey}` };
    setScript("persona,persona,persona,chairman-go");

    const { councilId } = await startCouncil(actor.id, relayConfig(), { prompt: "a prompt long enough to pass" });
    await waitForStatus(councilId, ["decided"]);

    const res = await app.request("/council", { headers: adminH });
    expect(res.status).toBe(200);
    const list = await res.json() as any[];
    const row = list.find((r) => r.id === councilId);
    expect(row).toMatchObject({ id: councilId, status: "decided", round: 1 });
    expect(row.promptPreview).toBe("a prompt long enough to pass");
    expect(row.startedAt).toBeTruthy();
    expect(row.output).toBeUndefined();

    const missing = await app.request(`/council/00000000-0000-0000-0000-000000000000`, { headers: adminH });
    expect(missing.status).toBe(404);
  });

  it("(g2) GET /council cuts a long prompt at a word and adds ...", async () => {
    const { actor, apiKey } = await createActor({ name: uniq("council-actor"), kind: "human", role: "admin" });
    const adminH = { Authorization: `Bearer ${apiKey}` };
    setScript("persona,persona,persona,chairman-go");

    const { councilId } = await startCouncil(actor.id, relayConfig(), { prompt: `${"word ".repeat(20)}end` });
    await waitForStatus(councilId, ["decided"]);

    const list = await (await app.request("/council", { headers: adminH })).json() as any[];
    expect(list.find((r) => r.id === councilId).promptPreview).toBe(`${"word ".repeat(15)}word...`);
  });

  it("(i) persona-running block exists in exactly one place", () => {
    const src = readFileSync(join(__dirname, "..", "src", "council", "runs.ts"), "utf-8");
    expect(src.match(/runPersona\("believer"\)/g) ?? []).toHaveLength(1);
    expect(src.match(/async function runPersonas\b/g) ?? []).toHaveLength(1);
  });

  it("(j) restore revives a running session as failed and keeps awaiting-answers", async () => {
    const runningId = randomUUID();
    const awaitingId = randomUUID();
    const now = new Date().toISOString();
    await restoreCouncilSessions([
      { id: runningId, prompt: "interrupted mid round", status: "running", round: 2, output: "", startedAt: now } as any,
      { id: awaitingId, prompt: "waiting on human", status: "awaiting-answers", round: 1, output: "", startedAt: now,
        verdict: { rating: 5, decision: "NEEDS-INFO", questions: ["q?"], spec: "s", title: "t" } } as any,
    ]);

    expect(getCouncil(runningId).status).toBe("failed");
    expect(getCouncil(awaitingId).status).toBe("awaiting-answers");
    expect((getCouncil(awaitingId) as any).questions).toEqual(["q?"]);
  });

  it("(k) a started session is written to the persistence store", async () => {
    const { actor } = await createActor({ name: uniq("council-actor"), kind: "human" });
    setScript("persona,persona,persona,chairman-go");
    const { councilId } = await startCouncil(actor.id, relayConfig(), { prompt: "a prompt long enough to pass" });
    await waitForStatus(councilId, ["decided"]);
    await new Promise((r) => setTimeout(r, 100));

    const saved = (await loadCouncilSessions()) as any[];
    const row = saved.find((s) => s.id === councilId);
    expect(row).toBeTruthy();
    expect(row.status).toBe("decided");
    expect(row.output).toBeUndefined();
  });

  it("(l) starts agents when relay workdir does not exist yet", async () => {
    const { actor } = await createActor({ name: uniq("council-actor"), kind: "human" });
    setScript("persona,persona,persona,chairman-go");
    const missing = join(workdir, "not-yet", "sandbox");
    expect(existsSync(missing)).toBe(false);
    const { councilId } = await startCouncil(actor.id, { ...relayConfig(), workdir: missing }, { prompt: "a prompt long enough to pass" });
    const c = await waitForStatus(councilId, ["decided"]);
    expect((c as any).decision).toBe("GO");
    expect(existsSync(missing)).toBe(true);
    expect(getCouncilOutput(councilId, 0)!.chunk).not.toContain("could not be started");
  });

  it("skips a down engine lane for both personas and chairman", async () => {
    const engDir = mkdtempSync(join(tmpdir(), "council-eng-dir-"));
    const priorEngDir = process.env.VIBEOPS_ENGINE_DIR;
    process.env.VIBEOPS_ENGINE_DIR = engDir;
    const lane = JSON.stringify({ modelPath: "C:/m.gguf" });
    const cfg: RelayConfig = {
      workdir,
      agents: {
        eng: {
          cmd: [process.execPath, "-e", "console.log('picked:eng'); process.exit(1);", "{model}"],
          roles: ["plan", "work", "review"],
          models: [{ name: "m", tier: "free", quality: 5 }],
        },
        cloud: {
          cmd: [process.execPath, FAKE_AGENT, "{prompt}", "--model", "{model}"],
          roles: ["plan", "work", "review"],
          models: [{ name: "n", tier: "cheap", quality: 3 }],
        },
      },
    };
    try {
      const { actor } = await createActor({ name: uniq("council-actor"), kind: "human" });
      await withSetting("local-engine.eng", lane, async () => {
        setScript("persona,persona,persona,chairman-go");
        const { councilId } = await startCouncil(actor.id, cfg, { prompt: "a prompt long enough to pass" });
        const c = await waitForStatus(councilId, ["decided", "failed"]);
        expect(c.status).toBe("decided");
        expect(getCouncilOutput(councilId, 0)?.chunk).not.toContain("picked:eng");
      });

      writeFileSync(join(engDir, "gate.mjs"), "");
      const spy = vi.spyOn(engine, "state").mockReturnValue({ ...engine.state(), blocked: "eng" });
      try {
        await withSetting("local-engine.eng", lane, async () => {
          rmSync(counterFile, { force: true });
          setScript("persona,persona,persona,chairman-go");
          const { councilId } = await startCouncil(actor.id, cfg, { prompt: "a prompt long enough to pass" });
          const c = await waitForStatus(councilId, ["decided", "failed"]);
          expect(c.status).toBe("decided");
          expect(getCouncilOutput(councilId, 0)?.chunk).not.toContain("picked:eng");
        });
      } finally {
        spy.mockRestore();
      }
    } finally {
      if (priorEngDir === undefined) delete process.env.VIBEOPS_ENGINE_DIR;
      else process.env.VIBEOPS_ENGINE_DIR = priorEngDir;
      rmSync(engDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });
});

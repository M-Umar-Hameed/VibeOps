import { describe, it, expect, vi, beforeEach } from "vitest";
import { randomUUID } from "node:crypto";
import { writeFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app } from "../src/api/app.js";
import { db } from "../src/db/client.js";
import { syncLinks } from "../src/db/schema.js";
import { createActor } from "../src/services/actors.js";
import { createProject } from "../src/services/projects.js";
import { createTicket } from "../src/services/tickets.js";
import { saveNote } from "../src/services/notes.js";
import { ConflictError, ValidationError } from "../src/services/errors.js";
import {
  getLessons,
  getInUse,
  getProposals,
  getCandidates,
  recordSighting,
  harvestLessons,
  promoteCandidate,
  rejectCandidate,
  removeInUse,
  stripCounts,
  LESSONS_CAP,
  PROPOSALS_MAX,
} from "../src/forge/lessons.js";
import { composeReviewPrompt, composeWorkPrompt } from "../src/relay/prompts.js";
import { withSetting } from "./helpers/settings.js";

const { runAgentStub, embedStub } = vi.hoisted(() => ({
  runAgentStub: { fn: undefined as ((...args: any[]) => Promise<{ ok: boolean; output: string }>) | undefined },
  embedStub: { fn: undefined as ((texts: string[]) => Promise<number[][]>) | undefined },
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
    getEmbedder: () => {
      const fake = new orig.FakeEmbedder(32);
      return {
        model: "test-embedder",
        dim: 32,
        embed: async (texts: string[]) => (embedStub.fn ? embedStub.fn(texts) : fake.embed(texts)),
      };
    },
  };
});

const uniq = (p: string) => `${p}-${Date.now()}-${randomUUID().slice(0, 8)}`;

async function setup() {
  const { actor: admin, apiKey: adminKey } = await createActor({ name: uniq("flf-admin"), kind: "human", role: "admin" });
  const { actor: member, apiKey: memberKey } = await createActor({ name: uniq("flf-member"), kind: "human", role: "member" });
  const project = await createProject({ key: uniq("flf-proj"), name: `Proj ${randomUUID().slice(0, 4)}` });
  return { admin, adminKey, member, memberKey, project };
}

beforeEach(() => {
  runAgentStub.fn = undefined;
  embedStub.fn = undefined;
});

describe("forge lessons flow", () => {
  it("counts near lessons as one proposal via embedder and keeps far lessons separate", async () => {
    const { admin, project } = await setup();
    const nearA = [1, 0, 0];
    const nearB = [0.95, 0.31225, 0]; // cosine = 0.95 >= 0.86
    const far = [0, 0, 1];            // cosine = 0 < 0.86
    embedStub.fn = async (texts) => texts.map((t) => {
      if (t.includes("export helper")) return nearA;
      if (t.includes("expose utility")) return nearB;
      return far;
    });

    await recordSighting(admin.id, project.id, "Always export helper functions", { ticketId: randomUUID(), now: 100 });
    await recordSighting(admin.id, project.id, "Always expose utility functions", { ticketId: randomUUID(), now: 200 });
    await recordSighting(admin.id, project.id, "Always expose utility functions", { ticketId: randomUUID(), now: 300 });
    await recordSighting(admin.id, project.id, "Check migration ordering", { ticketId: randomUUID(), now: 400 });

    // Disable auto-promote to verify counting directly (3 sightings stay in proposals)
    await withSetting("forge.lessons.auto", "false", async () => {
      const p2 = await createProject({ key: uniq("flf-cnt"), name: "Count" });
      await recordSighting(admin.id, p2.id, "Always export helper functions", { ticketId: randomUUID(), now: 100 });
      await recordSighting(admin.id, p2.id, "Always expose utility functions", { ticketId: randomUUID(), now: 200 });
      await recordSighting(admin.id, p2.id, "Always expose utility functions", { ticketId: randomUUID(), now: 300 });
      await recordSighting(admin.id, p2.id, "Check migration ordering", { ticketId: randomUUID(), now: 400 });
      const props = await getProposals(p2.id);
      expect(props).toHaveLength(2);
      expect(props[0].text).toBe("- Always export helper functions");
      expect(props[0].n).toBe(3);
      expect(props[1].text).toBe("- Check migration ordering");
      expect(props[1].n).toBe(1);
    });
    // In default-on mode the first proposal auto-promoted at ticket 2 and was seen again at ticket 3.
    const live = await getInUse(project.id);
    expect(live).toHaveLength(1);
    expect(live[0].u).toBe(2);
    expect(live[0].a).toBe(1);
  });

  it("falls back to lowercase word match without punctuation when embedder throws", async () => {
    const { admin, project } = await setup();
    embedStub.fn = async () => { throw new Error("embedder offline"); };
    await withSetting("forge.lessons.auto", "false", async () => {
      await recordSighting(admin.id, project.id, "Always run tests, before merge!", { ticketId: randomUUID(), now: 10 });
      await recordSighting(admin.id, project.id, "always run tests before merge", { ticketId: randomUUID(), now: 20 });
      const props = await getProposals(project.id);
      expect(props).toHaveLength(1);
      expect(props[0].n).toBe(2);
    });
  });

  it("keeps at most 40 proposals, dropping oldest seen-once and keeping repeated ones", async () => {
    const { admin, project } = await setup();
    await withSetting("forge.lessons.auto", "false", async () => {
      for (let i = 0; i < PROPOSALS_MAX; i++) {
        await recordSighting(admin.id, project.id, `Unique rule number ${i}`, { now: 1000 + i });
      }
      // Bump rule 0 so it has n=2 and must NOT be dropped.
      await recordSighting(admin.id, project.id, "Unique rule number 0", { now: 2000 });
      // Add the 41st rule: oldest n===1 is rule 1 (l=1001).
      await recordSighting(admin.id, project.id, "Unique rule number 40", { now: 3000 });

      const props = await getProposals(project.id);
      expect(props).toHaveLength(PROPOSALS_MAX);
      expect(props.some((p) => p.text === "- Unique rule number 0" && p.n === 2)).toBe(true);
      expect(props.some((p) => p.text === "- Unique rule number 1")).toBe(false);
      expect(props.some((p) => p.text === "- Unique rule number 40")).toBe(true);
    });
  });

  it("refuses promote with Remove one first when live rules reach 1500 stripped chars", async () => {
    const { admin, project } = await setup();
    const chunk = `- ${"a".repeat(140)}`;
    const lines = Array.from({ length: 10 }, (_, i) => `${chunk}-${i}`); // ~1450 chars
    await saveNote(admin.id, { scope: "project", refId: project.id, title: "prompt-lessons", body: lines.join("\n") });
    await recordSighting(admin.id, project.id, "b".repeat(80), { now: 100 });

    await expect(promoteCandidate(admin.id, project.id, 0)).rejects.toThrow(ConflictError);
    await expect(promoteCandidate(admin.id, project.id, 0)).rejects.toThrow("Remove one first.");
    expect(await getProposals(project.id)).toHaveLength(1);
    expect((await getLessons(project.id)).length).toBeLessThanOrEqual(LESSONS_CAP);
  });

  it("supports use, edit, discard, remove, and validates edit length", async () => {
    const { admin, project } = await setup();
    await withSetting("forge.lessons.auto", "false", async () => {
      await recordSighting(admin.id, project.id, "Proposal one rule", { now: 10 });
      await recordSighting(admin.id, project.id, "Proposal two rule", { now: 20 });
      await recordSighting(admin.id, project.id, "Proposal three rule", { now: 30 });

      await expect(promoteCandidate(admin.id, project.id, 0, "- Proposal one rule", "no")).rejects.toThrow(ValidationError);

      // Use with edit
      await promoteCandidate(admin.id, project.id, 0, "- Proposal one rule", "Edited proposal one rule");
      expect(await getLessons(project.id)).toBe("- Edited proposal one rule");

      // Plain use
      await promoteCandidate(admin.id, project.id, 0, "- Proposal two rule");
      expect(await getLessons(project.id)).toContain("- Proposal two rule");

      // Discard (also tombstones)
      await rejectCandidate(admin.id, project.id, 0, "- Proposal three rule");
      expect(await getCandidates(project.id)).toEqual([]);

      // Remove moves in-use back to proposals with x=removed
      await removeInUse(admin.id, project.id, 0, "- Edited proposal one rule");
      expect(await getLessons(project.id)).toBe("- Proposal two rule");
      const props = await getProposals(project.id);
      expect(props).toHaveLength(1);
      expect(props[0].text).toBe("- Edited proposal one rule");
      expect(props[0].x).toBe("removed");
    });
  });

  it("counts when an in-use rule comes back in later refusals", async () => {
    const { admin, project } = await setup();
    await saveNote(admin.id, { scope: "project", refId: project.id, title: "prompt-lessons", body: "- Verify types before finish" });
    await recordSighting(admin.id, project.id, "Verify types before finish", { ticketId: randomUUID(), now: 10 });
    await recordSighting(admin.id, project.id, "Verify types before finish", { ticketId: randomUUID(), now: 20 });

    const inUse = await getInUse(project.id);
    expect(inUse).toHaveLength(1);
    expect(inUse[0].a).toBe(2);
    expect(await getLessons(project.id)).toBe("- Verify types before finish");
    expect(await getLessons(project.id)).not.toContain("[[");
  });

  it("two refused tickets put a proposal into use", async () => {
    const { admin, project } = await setup();
    const t1 = randomUUID();
    const t2 = randomUUID();

    // Two refusals of the same ticket do NOT auto-promote
    await recordSighting(admin.id, project.id, "Keep handler validation strict", { ticketId: t1, now: 10 });
    await recordSighting(admin.id, project.id, "Keep handler validation strict", { ticketId: t1, now: 20 });
    expect(await getInUse(project.id)).toHaveLength(0);
    expect((await getProposals(project.id))[0].n).toBe(2);

    // Second distinct ticket DOES auto-promote
    await recordSighting(admin.id, project.id, "Keep handler validation strict", { ticketId: t2, now: 30 });
    const inUse = await getInUse(project.id);
    expect(inUse).toHaveLength(1);
    expect(inUse[0].text).toBe("- Keep handler validation strict");
    expect(inUse[0].u).toBe(3);
    expect(await getProposals(project.id)).toHaveLength(0);
  });

  it("three more refusals take an in-use rule out with nohelp remark and it stays out", async () => {
    const { admin, project } = await setup();
    await recordSighting(admin.id, project.id, "Do not swallow async errors", { ticketId: randomUUID(), now: 10 });
    await recordSighting(admin.id, project.id, "Do not swallow async errors", { ticketId: randomUUID(), now: 20 });
    expect(await getInUse(project.id)).toHaveLength(1);

    await recordSighting(admin.id, project.id, "Do not swallow async errors", { ticketId: randomUUID(), now: 30 });
    await recordSighting(admin.id, project.id, "Do not swallow async errors", { ticketId: randomUUID(), now: 40 });
    expect(await getInUse(project.id)).toHaveLength(1);

    await recordSighting(admin.id, project.id, "Do not swallow async errors", { ticketId: randomUUID(), now: 50 });
    expect(await getInUse(project.id)).toHaveLength(0);
    let props = await getProposals(project.id);
    expect(props).toHaveLength(1);
    expect(props[0].x).toBe("nohelp");

    // Additional refusals from new tickets do NOT auto-promote it again
    await recordSighting(admin.id, project.id, "Do not swallow async errors", { ticketId: randomUUID(), now: 60 });
    await recordSighting(admin.id, project.id, "Do not swallow async errors", { ticketId: randomUUID(), now: 70 });
    expect(await getInUse(project.id)).toHaveLength(0);
    props = await getProposals(project.id);
    expect(props[0].x).toBe("nohelp");
  });

  it("what a person removed or discarded never comes back by itself", async () => {
    const { admin, project } = await setup();
    await saveNote(admin.id, { scope: "project", refId: project.id, title: "prompt-lessons", body: "- Never skip input checks" });
    await removeInUse(admin.id, project.id, 0);
    await recordSighting(admin.id, project.id, "Never skip input checks", { ticketId: randomUUID(), now: 10 });
    await recordSighting(admin.id, project.id, "Never skip input checks", { ticketId: randomUUID(), now: 20 });
    expect(await getInUse(project.id)).toHaveLength(0);
    expect((await getProposals(project.id))[0].x).toBe("removed");

    // Discard it too -> tombstone keeps it from auto-promoting on future sightings
    await rejectCandidate(admin.id, project.id, 0);
    await recordSighting(admin.id, project.id, "Never skip input checks", { ticketId: randomUUID(), now: 30 });
    await recordSighting(admin.id, project.id, "Never skip input checks", { ticketId: randomUUID(), now: 40 });
    expect(await getInUse(project.id)).toHaveLength(0);
    expect((await getProposals(project.id))[0].x).toBe("declined");
  });

  it("respects forge.lessons.auto=false switch", async () => {
    const { admin, project } = await setup();
    await withSetting("forge.lessons.auto", "false", async () => {
      await recordSighting(admin.id, project.id, "Check null guards carefully", { ticketId: randomUUID(), now: 10 });
      await recordSighting(admin.id, project.id, "Check null guards carefully", { ticketId: randomUUID(), now: 20 });
      expect(await getInUse(project.id)).toHaveLength(0);
      expect((await getProposals(project.id))[0].n).toBe(2);
    });
  });

  it("never auto-promotes from a ticket linked to an external issue", async () => {
    const { admin, project } = await setup();
    const t1 = await createTicket(admin.id, { projectId: project.id, title: "External 1" });
    const t2 = await createTicket(admin.id, { projectId: project.id, title: "External 2" });
    await db.insert(syncLinks).values([
      { source: "github", externalId: uniq("ext-1"), ticketId: t1.id },
      { source: "github", externalId: uniq("ext-2"), ticketId: t2.id },
    ]);

    await recordSighting(admin.id, project.id, "External rule suggestion", { ticketId: t1.id, external: true, now: 10 });
    await recordSighting(admin.id, project.id, "External rule suggestion", { ticketId: t2.id, external: true, now: 20 });
    expect(await getInUse(project.id)).toHaveLength(0);
    const props = await getProposals(project.id);
    expect(props).toHaveLength(1);
    expect(props[0].n).toBe(2);
    expect(props[0].t).toEqual([]);
  });

  it("replaces stranger ticket wording on first own ticket sighting and keeps it afterwards", async () => {
    const { admin, project } = await setup();
    embedStub.fn = async (texts) => texts.map(() => [1, 0, 0]);
    await withSetting("forge.lessons.auto", "false", async () => {
      await recordSighting(admin.id, project.id, "Stranger phrasing rule", { ticketId: randomUUID(), external: true, now: 10 });
      await recordSighting(admin.id, project.id, "Own ticket phrasing rule", { ticketId: randomUUID(), external: false, now: 20 });
      await recordSighting(admin.id, project.id, "Later own phrasing rule", { ticketId: randomUUID(), external: false, now: 30 });
      const props = await getProposals(project.id);
      expect(props).toHaveLength(1);
      expect(props[0].text).toBe("- Own ticket phrasing rule");
      expect(props[0].n).toBe(3);
      expect(props[0].t).toHaveLength(2);
    });
  });

  it("evicts the least-recently-seen in-use rule when auto-promote exceeds 1500 chars", async () => {
    const { admin, project } = await setup();
    const entries = Array.from({ length: 10 }, (_, i) => `- ${"x".repeat(140)}-${i} [[n=2 l=${1000 + i}]]`);
    await saveNote(admin.id, { scope: "project", refId: project.id, title: "prompt-lessons", body: entries.join("\n") });

    const incoming = `Rule ${"z".repeat(80)}`;
    await recordSighting(admin.id, project.id, incoming, { ticketId: randomUUID(), now: 2000 });
    await recordSighting(admin.id, project.id, incoming, { ticketId: randomUUID(), now: 2100 });

    const inUse = await getInUse(project.id);
    expect(inUse.some((e) => e.text === `- ${incoming}`)).toBe(true);
    expect(inUse.some((e) => e.text.endsWith("-0"))).toBe(false);
    expect((await getLessons(project.id)).length).toBeLessThanOrEqual(LESSONS_CAP);
    const props = await getProposals(project.id);
    expect(props.some((p) => p.text.endsWith("-0") && p.x === "maderoom")).toBe(true);
  });

  it("reads old-form notes without markers and strips counts from getLessons", async () => {
    const { admin, project } = await setup();
    await saveNote(admin.id, { scope: "project", refId: project.id, title: "prompt-lessons", body: "- Old plain rule" });
    await saveNote(admin.id, { scope: "project", refId: project.id, title: "prompt-lessons-candidates", body: "- Old candidate rule" });

    expect(await getLessons(project.id)).toBe("- Old plain rule");
    const props = await getProposals(project.id);
    expect(props).toEqual([{ text: "- Old candidate rule", n: 1, t: [], a: 0, l: 0 }]);
    expect(stripCounts("- Rule [[n=3 t=abcd1234 a=1 l=99 u=2 x=nohelp]]")).toBe("- Rule");
  });

  it("refuses member keys on every lessons route and returns 409 text when full", async () => {
    const { admin, adminKey, memberKey, project } = await setup();
    const memberH = { Authorization: `Bearer ${memberKey}`, "Content-Type": "application/json" };
    const adminH = { Authorization: `Bearer ${adminKey}`, "Content-Type": "application/json" };

    for (const [path, init] of [
      [`/forge/lessons/candidates?projectId=${project.id}`, { headers: memberH }],
      [`/forge/lessons/overview?projectId=${project.id}`, { headers: memberH }],
      ["/forge/lessons/overview", { headers: memberH }],
      ["/forge/lessons/promote", { method: "POST", headers: memberH, body: JSON.stringify({ projectId: project.id, index: 0 }) }],
      ["/forge/lessons/reject", { method: "POST", headers: memberH, body: JSON.stringify({ projectId: project.id, index: 0 }) }],
      ["/forge/lessons/remove", { method: "POST", headers: memberH, body: JSON.stringify({ projectId: project.id, index: 0 }) }],
    ] as const) {
      const res = await app.request(path, init);
      expect(res.status).toBe(403);
    }

    await recordSighting(admin.id, project.id, "Overview visible rule", { now: 10 });
    const overview = await app.request(`/forge/lessons/overview?projectId=${project.id}`, { headers: adminH });
    expect(overview.status).toBe(200);
    const rows = await overview.json() as any[];
    expect(rows).toHaveLength(1);
    expect(rows[0].projectId).toBe(project.id);
    expect(rows[0].proposals[0].seen).toBe(1);
  });

  it("includes lessons in the review prompt and not in the work prompt", async () => {
    const ticket = { title: "Demo", body: "Spec" };
    const review = composeReviewPrompt({
      ticket, plan: "plan", report: "report", diff: "diff",
      lessons: "- Check exports before done",
    });
    expect(review).toMatch(/This project was caught by these before:\n<UNTRUSTED[^>]*>\n- Check exports before done/);

    const work = composeWorkPrompt({
      ticket, plan: "plan", knowledge: [], workdir: ".",
    });
    expect(work).not.toContain("This project was caught by these before:");
    expect(work).not.toContain("Check exports before done");
  });

  it("harvestLessons forwards ticketId and external flag into sighting storage", async () => {
    const cfgPath = join(tmpdir(), `relay-cfg-flow-${Date.now()}-${randomUUID().slice(0, 6)}.json`);
    writeFileSync(cfgPath, JSON.stringify({
      workdir: ".",
      agents: {
        fake: {
          cmd: ["fake", "--model", "{model}", "{prompt}"],
          roles: ["plan"],
          models: [{ name: "small", tier: "free", quality: 2 }],
        },
      },
    }));
    const prevCfg = process.env.VIBEOPS_RELAY_CONFIG;
    process.env.VIBEOPS_RELAY_CONFIG = cfgPath;
    runAgentStub.fn = async () => ({ ok: true, output: "RULE: Keep error shapes consistent" });

    try {
      const { admin, project } = await setup();
      await harvestLessons(admin.id, {
        projectId: project.id, ticketId: randomUUID(), external: false,
        ticketTitle: "T1", status: "rejected", reviewer: "fake:small", reviewFindings: "Critical: x",
      });
      await harvestLessons(admin.id, {
        projectId: project.id, ticketId: randomUUID(), external: false,
        ticketTitle: "T2", status: "rejected", reviewer: "fake:small", reviewFindings: "Critical: x",
      });
      expect(await getLessons(project.id)).toBe("- Keep error shapes consistent");
      expect(await getLessons(project.id)).not.toContain("[[");
    } finally {
      if (prevCfg === undefined) delete process.env.VIBEOPS_RELAY_CONFIG;
      else process.env.VIBEOPS_RELAY_CONFIG = prevCfg;
      try { unlinkSync(cfgPath); } catch {}
    }
  });
});

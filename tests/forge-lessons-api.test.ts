import { describe, it, expect, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { writeFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app } from "../src/api/app.js";
import { createActor } from "../src/services/actors.js";
import { saveNote } from "../src/services/notes.js";
import { createProject } from "../src/services/projects.js";
import { harvestLessons, getLessons, getCandidates } from "../src/forge/lessons.js";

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

describe("forge lessons API", () => {
  it("GET lists candidates, POST promote moves line, POST reject deletes it, and validates inputs", async () => {
    const { actor: admin, apiKey: adminKey } = await createActor({ name: uniq("fl-admin"), kind: "human", role: "admin" });
    const { actor: member, apiKey: memberKey } = await createActor({ name: uniq("fl-member"), kind: "human", role: "member" });
    const project = await createProject({ key: uniq("fl-proj"), name: "FL" });

    const adminH = { Authorization: `Bearer ${adminKey}`, "Content-Type": "application/json" };
    const memberH = { Authorization: `Bearer ${memberKey}`, "Content-Type": "application/json" };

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

    let n = 0;
    runAgentStub.fn = async () => {
      n++;
      return { ok: true, output: n === 1 ? "RULE: Rule A" : "RULE: Rule B" };
    };
    try {
      await harvestLessons(admin.id, { projectId: project.id, ticketTitle: "T1", status: "rejected", reviewer: "agy", reviewFindings: "x" });
      await harvestLessons(admin.id, { projectId: project.id, ticketTitle: "T2", status: "rejected", reviewer: "agy", reviewFindings: "x" });
    } finally {
      runAgentStub.fn = undefined;
      if (prevCfg === undefined) delete process.env.VIBEOPS_RELAY_CONFIG;
      else process.env.VIBEOPS_RELAY_CONFIG = prevCfg;
      try { unlinkSync(cfgPath); } catch {}
    }

    // Member gets 403 on all three routes
    for (const [path, init] of [
      [`/forge/lessons/candidates?projectId=${project.id}`, { headers: memberH }],
      ["/forge/lessons/promote", { method: "POST", headers: memberH, body: JSON.stringify({ projectId: project.id, index: 0 }) }],
      ["/forge/lessons/reject", { method: "POST", headers: memberH, body: JSON.stringify({ projectId: project.id, index: 0 }) }],
    ] as const) {
      const res = await app.request(path, init);
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "forbidden" });
    }

    // GET lists candidates
    const listRes = await app.request(`/forge/lessons/candidates?projectId=${project.id}`, { headers: adminH });
    expect(listRes.status).toBe(200);
    const listBody = await listRes.json() as any;
    expect(listBody.candidates).toEqual(["- Rule A", "- Rule B"]);
    expect(listBody.live).toBe("");
    expect(listBody.proposals).toHaveLength(2);
    expect(listBody.inUse).toEqual([]);

    // Bad UUID / index -> 400
    expect((await app.request("/forge/lessons/candidates?projectId=not-a-uuid", { headers: adminH })).status).toBe(400);
    expect((await app.request("/forge/lessons/promote", { method: "POST", headers: adminH, body: JSON.stringify({ projectId: "bad", index: 0 }) })).status).toBe(400);
    expect((await app.request("/forge/lessons/promote", { method: "POST", headers: adminH, body: JSON.stringify({ projectId: project.id, index: -1 }) })).status).toBe(400);
    expect((await app.request("/forge/lessons/reject", { method: "POST", headers: adminH, body: JSON.stringify({ projectId: project.id, index: 1.5 }) })).status).toBe(400);

    // Out-of-range index -> 404
    expect((await app.request("/forge/lessons/promote", { method: "POST", headers: adminH, body: JSON.stringify({ projectId: project.id, index: 99 }) })).status).toBe(404);
    expect((await app.request("/forge/lessons/reject", { method: "POST", headers: adminH, body: JSON.stringify({ projectId: project.id, index: 99 }) })).status).toBe(404);

    // Promote moves line 0
    const promoteRes = await app.request("/forge/lessons/promote", {
      method: "POST",
      headers: adminH,
      body: JSON.stringify({ projectId: project.id, index: 0, line: "- Rule A" }),
    });
    expect(promoteRes.status).toBe(200);
    expect(await getLessons(project.id)).toBe("- Rule A");
    expect(await getCandidates(project.id)).toEqual(["- Rule B"]);

    // A member's prompt-lessons note, written after the admin's, is not the live lessons
    await saveNote(member.id, { body: "- member rule", scope: "project", refId: project.id, title: "prompt-lessons" });
    expect(await getLessons(project.id)).toBe("- Rule A");

    // Reject deletes remaining line
    const rejectRes = await app.request("/forge/lessons/reject", {
      method: "POST",
      headers: adminH,
      body: JSON.stringify({ projectId: project.id, index: 0 }),
    });
    expect(rejectRes.status).toBe(200);
    expect(await getCandidates(project.id)).toEqual([]);
    expect(await getLessons(project.id)).toBe("- Rule A");
  });
});

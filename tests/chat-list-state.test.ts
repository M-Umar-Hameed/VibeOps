import { describe, it, expect, afterEach } from "vitest";
import { app } from "../src/api/app.js";
import { db } from "../src/db/client.js";
import { projects, tickets } from "../src/db/schema.js";
import { createActor } from "../src/services/actors.js";
import { setChatAgent } from "../src/chat/turns.js";
import * as store from "../src/chat/store.js";

function uniq(prefix: string) {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

async function adminHeaders(): Promise<Record<string, string>> {
  const { apiKey } = await createActor({ name: uniq("chat-state-admin"), kind: "human", role: "admin" });
  return { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
}

describe("chat list row state", () => {
  afterEach(() => {
    setChatAgent(async () => ({ ok: true, text: "default" }));
  });

  it("returns needs for open question, open proposal, and review build, works for running turn, and null otherwise", async () => {
    const h = await adminHeaders();
    const sQuestion = await store.createSession("needs-question");
    const sProposal = await store.createSession("needs-proposal");
    const sBuild = await store.createSession("needs-build");
    const sWorking = await store.createSession("works-turn");
    const sIdle = await store.createSession("idle-chat");

    await store.openQuestion({
      sessionId: sQuestion.id,
      turnId: "t-q",
      tool: "bash",
      summary: "npm test",
      lastSentence: "Running tests",
      origins: [],
    });

    await store.appendMessage({
      sessionId: sProposal.id,
      role: "assistant",
      body: "Proposal",
      meta: { status: "ok", proposals: [{ kind: "rule", text: "Use strict mode", state: "open" }] },
    });

    const [proj] = await db.insert(projects).values({ key: uniq("PRJ").slice(0, 12), name: "State Test" }).returning();
    const [ticket] = await db.insert(tickets).values({
      projectId: proj.id,
      title: "Review ticket",
      status: "review",
    }).returning();
    await store.appendMessage({
      sessionId: sBuild.id,
      role: "assistant",
      body: "Build passed",
      meta: { status: "ok", build: { ticketId: ticket.id, runId: "00000000-0000-4000-8000-000000000001", status: "passed" } },
    });

    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    setChatAgent(async () => {
      await gate;
      return { ok: true, text: "done" };
    });

    const startRes = await app.request(`/chat/sessions/${sWorking.id}/messages`, {
      method: "POST",
      headers: h,
      body: JSON.stringify({ body: "working" }),
    });
    expect(startRes.status).toBe(202);

    try {
      const res = await app.request("/chat/sessions?limit=200", { headers: h });
      expect(res.status).toBe(200);
      const data = await res.json();
      const byId = new Map<string, any>(data.sessions.map((s: any) => [s.id, s]));

      expect(byId.get(sQuestion.id)?.state).toBe("needs");
      expect(byId.get(sProposal.id)?.state).toBe("needs");
      expect(byId.get(sBuild.id)?.state).toBe("needs");
      expect(byId.get(sWorking.id)?.state).toBe("works");
      expect(byId.get(sIdle.id)?.state).toBeNull();
    } finally {
      release();
      await app.request(`/chat/sessions/${sWorking.id}/stop`, { method: "POST", headers: h });
    }
  });

  it("open question gives needs even while a turn runs, while proposal and review build wait until idle", async () => {
    const h = await adminHeaders();
    const sRunQ = await store.createSession("running-with-question");
    const sRunP = await store.createSession("running-with-proposal");
    const sRunB = await store.createSession("running-with-build");

    await store.openQuestion({
      sessionId: sRunQ.id,
      turnId: "t-rq",
      tool: "bash",
      summary: "npm test",
      lastSentence: "Need permission",
      origins: [],
    });
    await store.appendMessage({
      sessionId: sRunP.id,
      role: "assistant",
      body: "Proposal",
      meta: { status: "ok", proposals: [{ kind: "rule", text: "Rule", state: "open" }] },
    });
    const [proj] = await db.insert(projects).values({ key: `PRJ2-${Math.random().toString(36).slice(2, 8).toUpperCase()}`, name: "State Test 2" }).returning();
    const [ticket] = await db.insert(tickets).values({
      projectId: proj.id,
      title: "Review ticket 2",
      status: "review",
    }).returning();
    await store.appendMessage({
      sessionId: sRunB.id,
      role: "assistant",
      body: "Build passed",
      meta: { status: "ok", build: { ticketId: ticket.id, runId: "00000000-0000-4000-8000-000000000002", status: "passed" } },
    });

    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    setChatAgent(async () => {
      await gate;
      return { ok: true, text: "done" };
    });

    for (const s of [sRunQ, sRunP, sRunB]) {
      const r = await app.request(`/chat/sessions/${s.id}/messages`, {
        method: "POST",
        headers: h,
        body: JSON.stringify({ body: "working" }),
      });
      expect(r.status).toBe(202);
    }

    try {
      const res = await app.request("/chat/sessions?limit=200", { headers: h });
      expect(res.status).toBe(200);
      const data = await res.json();
      const byId = new Map<string, any>(data.sessions.map((s: any) => [s.id, s]));

      expect(byId.get(sRunQ.id)?.running).toBe(true);
      expect(byId.get(sRunQ.id)?.state).toBe("needs");
      expect(byId.get(sRunP.id)?.running).toBe(true);
      expect(byId.get(sRunP.id)?.state).toBe("works");
      expect(byId.get(sRunB.id)?.running).toBe(true);
      expect(byId.get(sRunB.id)?.state).toBe("works");
    } finally {
      release();
      for (const s of [sRunQ, sRunP, sRunB]) {
        await app.request(`/chat/sessions/${s.id}/stop`, { method: "POST", headers: h });
      }
    }
  });
});

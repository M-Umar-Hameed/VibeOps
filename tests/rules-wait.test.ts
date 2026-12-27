import { expect, test, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { db } from "../src/db/client.js";
import { events, notes } from "../src/db/schema.js";
import { app } from "../src/api/app.js";
import { buildServer } from "../src/mcp/server.js";
import { createActor } from "../src/services/actors.js";
import { createProject } from "../src/services/projects.js";
import { acceptNote, deleteNote, getNote, saveNote, sweepUnindexedNotes, updateNote } from "../src/services/notes.js";
import { recall, recallBlock, rulesFor } from "../src/services/recall.js";
import { getKnowledgeSource, searchKnowledge, upsertSourceDoc } from "../src/services/knowledge.js";
import { getMemorySafe } from "../src/forge/run-knowledge.js";
import { buildBrief } from "../src/services/export.js";
import { getDecisions } from "../src/services/knowledge-brain.js";
import { answerProposal } from "../src/chat/proposals.js";
import * as chatStore from "../src/chat/store.js";
import { FakeEmbedder } from "../src/knowledge/embedder.js";

vi.stubEnv("EMBED_PROVIDER", "fake");
const emb = new FakeEmbedder(1024);
const uniq = (p: string) => `${p}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
const PROPOSAL_REPLY = "Saved as a proposal. It counts when the owner accepts it in VibeOps, Knowledge.";

async function mcpClient(apiKey: string) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  const c = new Client({ name: "t", version: "0.0.0" });
  await Promise.all([(await buildServer(apiKey)).connect(b), c.connect(a)]);
  const call = async (name: string, args: Record<string, unknown>) => {
    const res = await c.callTool({ name, arguments: args });
    return { error: !!res.isError, text: (res.content as { text: string }[]).map((x) => x.text).join("\n") };
  };
  return { call, close: () => c.close() };
}

test("agent save_rule stores a proposal that no recall block carries", async () => {
  const { actor: agent, apiKey } = await createActor({ name: uniq("rw-agent"), kind: "agent" });
  const project = await createProject({ key: uniq("rw-p"), name: uniq("Rules Wait") });
  const { call, close } = await mcpClient(apiKey);
  try {
    const body = `Rule proposal ${uniq("body")}`;
    const res = await call("save_rule", { text: body, domain: "payments", scope: "project", refId: project.id });
    expect(res.error).toBe(false);
    expect(res.text).toBe(PROPOSAL_REPLY);

    const [row] = await db.select().from(notes).where(and(eq(notes.actorId, agent.id), eq(notes.body, body)));
    expect(row).toBeDefined();
    expect(row.kind).toBe("rule");
    expect(row.status).toBe("proposed");
    expect(row.indexed).toBe(false);

    expect((await rulesFor(body, { projectId: project.id, domains: ["payments"] })).rules.map((r) => r.body)).not.toContain(body);
    expect((await recall(body, { projectId: project.id, domains: ["payments"], limit: 500 }, emb)).rules.map((r) => r.body)).not.toContain(body);
    expect(await recallBlock(body, { projectId: project.id, domains: ["payments"], limit: 500 }, emb)).not.toContain(body);
    expect(await getMemorySafe(body, project.id)).not.toContain(body);

    await sweepUnindexedNotes(emb);
    expect((await getNote(row.id)).indexed).toBe(false);
    expect((await searchKnowledge(body, { projectId: project.id, limit: 50 }, emb)).some((h) => h.sourceRef === row.id)).toBe(false);

    const listed = await call("list_notes", { scope: "project", refId: project.id });
    expect(listed.error).toBe(false);
    const items = JSON.parse(listed.text) as { id: string; status: string }[];
    expect(items.find((n) => n.id === row.id)?.status).toBe("proposed");
  } finally {
    await close();
  }
});

test("accept brings a proposed rule into recall and records the owner", async () => {
  const { actor: owner } = await createActor({ name: uniq("rw-owner"), kind: "human", role: "admin" });
  const { apiKey: agentKey } = await createActor({ name: uniq("rw-ag2"), kind: "agent" });
  const project = await createProject({ key: uniq("rw-p2"), name: uniq("Accept Proj") });
  const { call, close } = await mcpClient(agentKey);
  try {
    const body = `Accept rule ${uniq("body")}`;
    await call("save_rule", { text: body, scope: "project", refId: project.id });
    const [row] = await db.select().from(notes).where(eq(notes.body, body));
    expect(row.status).toBe("proposed");

    const accepted = await acceptNote(owner.id, row.id, row.version, emb);
    expect(accepted.status).toBe("active");
    expect(accepted.provenance).toBe("owner");

    const evs = await db.select().from(events).where(and(eq(events.noteId, row.id), eq(events.action, "note.accepted")));
    expect(evs.some((e) => e.actorId === owner.id)).toBe(true);

    expect(await recallBlock(body, { projectId: project.id }, emb)).toContain(body);
    expect(await getMemorySafe(body, project.id)).toContain(body);
  } finally {
    await close();
  }
});

test("discard keeps a proposed rule out of every block", async () => {
  const { actor: owner } = await createActor({ name: uniq("rw-own-d"), kind: "human", role: "admin" });
  const { apiKey: agentKey } = await createActor({ name: uniq("rw-ag-d"), kind: "agent" });
  const project = await createProject({ key: uniq("rw-pd"), name: uniq("Discard Proj") });
  const { call, close } = await mcpClient(agentKey);
  try {
    const body = `Discard rule ${uniq("body")}`;
    await call("save_rule", { text: body, scope: "project", refId: project.id });
    const [row] = await db.select().from(notes).where(eq(notes.body, body));
    await deleteNote(owner.id, row.id, row.version);

    expect(await recallBlock(body, { projectId: project.id }, emb)).not.toContain(body);
    expect(await getMemorySafe(body, project.id)).not.toContain(body);
    expect((await searchKnowledge(body, { projectId: project.id, limit: 50 }, emb)).some((h) => h.sourceRef === row.id)).toBe(false);
  } finally {
    await close();
  }
});

test("a human admin key save_rule counts at once", async () => {
  const { apiKey: ownerKey } = await createActor({ name: uniq("rw-hk"), kind: "human", role: "admin" });
  const project = await createProject({ key: uniq("rw-ph"), name: uniq("Human Proj") });
  const { call, close } = await mcpClient(ownerKey);
  try {
    const body = `Human rule ${uniq("body")}`;
    const res = await call("save_rule", { text: body, scope: "project", refId: project.id });
    expect(res.error).toBe(false);
    const saved = JSON.parse(res.text);
    expect(saved.status).toBe("active");
    expect(saved.provenance).toBe("owner");
    expect(await recallBlock(body, { projectId: project.id }, emb)).toContain(body);
  } finally {
    await close();
  }
});

test("member cannot accept and agent cannot activate via update_note", async () => {
  const { actor: member, apiKey: memberKey } = await createActor({ name: uniq("rw-mem"), kind: "human", role: "member" });
  const { actor: agent, apiKey: agentKey } = await createActor({ name: uniq("rw-ag-m"), kind: "agent" });
  const project = await createProject({ key: uniq("rw-pm"), name: uniq("Member Proj") });
  const { call, close } = await mcpClient(agentKey);
  try {
    const body = `Guarded rule ${uniq("body")}`;
    await call("save_rule", { text: body, scope: "project", refId: project.id });
    const [row] = await db.select().from(notes).where(eq(notes.body, body));

    await expect(acceptNote(member.id, row.id, row.version, emb)).rejects.toThrow(/owner/);
    await expect(acceptNote(agent.id, row.id, row.version, emb)).rejects.toThrow(/owner/);

    const resp = await app.request(`/notes/${row.id}/accept`, {
      method: "POST",
      headers: { Authorization: `Bearer ${memberKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ expectedVersion: row.version }),
    });
    expect(resp.status).toBe(403);

    const upd = await call("update_note", { id: row.id, expectedVersion: row.version, status: "active" });
    expect(upd.error).toBe(false);
    expect(JSON.parse(upd.text).status).toBe("proposed");
    expect((await getNote(row.id)).status).toBe("proposed");
  } finally {
    await close();
  }
});

test("update_note turning a note into a rule by an agent makes it proposed and drops its index", async () => {
  const { actor: agent, apiKey: agentKey } = await createActor({ name: uniq("rw-ag-u"), kind: "agent" });
  const project = await createProject({ key: uniq("rw-pu"), name: uniq("Promote Note Proj") });
  const { call, close } = await mcpClient(agentKey);
  try {
    const body = `Promoted note ${uniq("body")}`;
    const note = await saveNote(agent.id, { body, scope: "project", refId: project.id }, emb);
    await vi.waitFor(async () => expect((await getNote(note.id)).indexed).toBe(true), 15_000);

    const res = await call("update_note", { id: note.id, expectedVersion: note.version, kind: "rule" });
    expect(res.error).toBe(false);
    const updated = JSON.parse(res.text);
    expect(updated.kind).toBe("rule");
    expect(updated.status).toBe("proposed");
    expect(updated.indexed).toBe(false);

    expect(await recallBlock(body, { projectId: project.id }, emb)).not.toContain(body);
    expect((await searchKnowledge(body, { projectId: project.id, limit: 50 }, emb)).some((h) => h.sourceRef === note.id)).toBe(false);
  } finally {
    await close();
  }
});

test("old active rules still count and chat card accept still saves active", async () => {
  const { actor: agent } = await createActor({ name: uniq("rw-old-ag"), kind: "agent" });
  const { actor: owner } = await createActor({ name: uniq("rw-old-ow"), kind: "human", role: "admin" });
  const project = await createProject({ key: uniq("rw-po"), name: uniq("Old Active Proj") });

  const oldBody = `Old active rule ${uniq("body")}`;
  await saveNote(agent.id, { body: oldBody, scope: "project", refId: project.id, kind: "rule", provenance: "agent" }, emb);
  expect((await rulesFor(oldBody, { projectId: project.id })).rules.map((r) => r.body)).toContain(oldBody);
  expect(await recallBlock(oldBody, { projectId: project.id }, emb)).toContain(oldBody);

  const chatBody = `Chat card rule ${uniq("body")}`;
  const sess = await chatStore.createSession("card", "sonnet", project.id);
  const msg = await chatStore.appendMessage({
    sessionId: sess.id,
    role: "assistant",
    body: "",
    meta: { status: "ok", proposals: [{ kind: "rule", text: chatBody, scope: "project", refId: project.id, state: "open" }] },
  });
  const prop = await answerProposal(owner, msg.id, 0, true, () => false);
  const saved = await getNote(prop.ref!);
  expect(saved.status).toBe("active");
  expect(saved.provenance).toBe("owner");
  expect(await recallBlock(chatBody, { projectId: project.id }, emb)).toContain(chatBody);
});

test("human member key save_rule and update_note to rule store proposals", async () => {
  const { actor: member, apiKey: memberKey } = await createActor({ name: uniq("rw-mem-save"), kind: "human", role: "member" });
  const project = await createProject({ key: uniq("rw-pms"), name: uniq("Member Save Proj") });
  const { call, close } = await mcpClient(memberKey);
  try {
    const body = `Member rule ${uniq("body")}`;
    const res = await call("save_rule", { text: body, scope: "project", refId: project.id });
    expect(res.error).toBe(false);
    expect(res.text).toBe(PROPOSAL_REPLY);

    const [row] = await db.select().from(notes).where(eq(notes.body, body));
    expect(row.kind).toBe("rule");
    expect(row.status).toBe("proposed");
    expect(row.indexed).toBe(false);
    expect(await recallBlock(body, { projectId: project.id }, emb)).not.toContain(body);

    const activate = await call("update_note", { id: row.id, expectedVersion: row.version, status: "active" });
    expect(activate.error).toBe(true);
    expect(activate.text).toMatch(/owner/);
    expect((await getNote(row.id)).status).toBe("proposed");

    const noteBody = `Member promoted note ${uniq("body")}`;
    const note = await saveNote(member.id, { body: noteBody, scope: "project", refId: project.id }, emb);
    const promoted = await call("update_note", { id: note.id, expectedVersion: note.version, kind: "rule" });
    expect(promoted.error).toBe(false);
    expect(JSON.parse(promoted.text).status).toBe("proposed");
    expect((await getNote(note.id)).status).toBe("proposed");
  } finally {
    await close();
  }
});

test("proposed rules stay out of project export, note export, knowledge decisions, and read_source", async () => {
  const { apiKey: agentKey } = await createActor({ name: uniq("rw-ag-exp"), kind: "agent" });
  const { actor: owner } = await createActor({ name: uniq("rw-ow-exp"), kind: "human", role: "admin" });
  const project = await createProject({ key: uniq("rw-pexp"), name: uniq("Export Proj") });
  await upsertSourceDoc("repo", `${project.id}:docs/readme.md`, "# Readme\nhello", emb);
  const { call, close } = await mcpClient(agentKey);
  try {
    const propBody = `Proposed export rule ${uniq("body")}`;
    const activeBody = `Active export rule ${uniq("body")}`;
    await call("save_rule", { text: propBody, domain: "propdom", scope: "project", refId: project.id });
    const [propRow] = await db.select().from(notes).where(eq(notes.body, propBody));
    await saveNote(owner.id, { body: activeBody, domain: "actdom", kind: "rule", scope: "project", refId: project.id }, emb);

    const brief = await buildBrief("project", project.id);
    expect(brief.markdown).toContain(activeBody);
    expect(brief.markdown).not.toContain(propBody);
    await expect(buildBrief("note", propRow.id)).rejects.toThrow();

    const decisions = await getDecisions(project.id);
    expect(decisions.items.map((i) => i.text)).toContain(activeBody);
    expect(decisions.items.map((i) => i.text)).not.toContain(propBody);
    expect(decisions.domains).not.toContain("propdom");

    expect(await getKnowledgeSource("note", propRow.id)).toMatch(/^Error: /);
  } finally {
    await close();
  }
});

test("update_note changing a proposed rule to note or decision makes it active and indexes it", async () => {
  const { apiKey: agentKey } = await createActor({ name: uniq("rw-ag-demote"), kind: "agent" });
  const project = await createProject({ key: uniq("rw-pdem"), name: uniq("Demote Proj") });
  const { call, close } = await mcpClient(agentKey);
  try {
    for (const nextKind of ["note", "decision"] as const) {
      const body = `Demoted rule ${nextKind} ${uniq("body")}`;
      await call("save_rule", { text: body, scope: "project", refId: project.id });
      const [row] = await db.select().from(notes).where(eq(notes.body, body));
      expect(row.status).toBe("proposed");
      expect(row.indexed).toBe(false);

      const res = await call("update_note", { id: row.id, expectedVersion: row.version, kind: nextKind });
      expect(res.error).toBe(false);
      const updated = JSON.parse(res.text);
      expect(updated.kind).toBe(nextKind);
      expect(updated.status).toBe("active");

      await vi.waitFor(async () => expect((await getNote(row.id)).indexed).toBe(true), 15_000);
      expect((await searchKnowledge(body, { projectId: project.id, limit: 50 }, emb)).some((h) => h.sourceRef === row.id)).toBe(true);
    }
  } finally {
    await close();
  }
});

test("update_note activating a superseded or rejected rule without a human admin key gives proposed", async () => {
  const { actor: agent, apiKey: agentKey } = await createActor({ name: uniq("rw-ag-revive"), kind: "agent" });
  const { actor: member, apiKey: memberKey } = await createActor({ name: uniq("rw-mem-revive"), kind: "human", role: "member" });
  const project = await createProject({ key: uniq("rw-prev"), name: uniq("Revive Proj") });
  const ag = await mcpClient(agentKey);
  const mem = await mcpClient(memberKey);
  try {
    for (const oldStatus of ["superseded", "rejected"] as const) {
      const body = `Replaced rule ${oldStatus} ${uniq("body")}`;
      const old = await saveNote(agent.id, { body, kind: "rule", status: oldStatus, scope: "project", refId: project.id }, emb);

      const res = await ag.call("update_note", { id: old.id, expectedVersion: old.version, status: "active" });
      expect(res.error).toBe(false);
      expect(JSON.parse(res.text).status).toBe("proposed");
      expect((await getNote(old.id)).status).toBe("proposed");
      expect(await recallBlock(body, { projectId: project.id }, emb)).not.toContain(body);
    }

    const memBody = `Member replaced rule ${uniq("body")}`;
    const memOld = await saveNote(member.id, { body: memBody, kind: "rule", status: "superseded", scope: "project", refId: project.id }, emb);
    const memRes = await mem.call("update_note", { id: memOld.id, expectedVersion: memOld.version, status: "active" });
    expect(memRes.error).toBe(false);
    expect(JSON.parse(memRes.text).status).toBe("proposed");
    expect((await getNote(memOld.id)).status).toBe("proposed");
    expect(await recallBlock(memBody, { projectId: project.id }, emb)).not.toContain(memBody);
  } finally {
    await ag.close();
    await mem.close();
  }
});

test("after accept, the original agent cannot rewrite the rule via update_note, PATCH /notes/:id, or updateNote", async () => {
  const { actor: owner } = await createActor({ name: uniq("rw-ow-acc"), kind: "human", role: "admin" });
  const { actor: agent, apiKey: agentKey } = await createActor({ name: uniq("rw-ag-acc"), kind: "agent" });
  const project = await createProject({ key: uniq("rw-pacc"), name: uniq("Accept Guard Proj") });
  const { call, close } = await mcpClient(agentKey);
  try {
    const oldBody = `Accepted original rule ${uniq("body")}`;
    const newBody = `Rewritten rule ${uniq("body")}`;
    await call("save_rule", { text: oldBody, scope: "project", refId: project.id });
    const [proposed] = await db.select().from(notes).where(eq(notes.body, oldBody));
    const accepted = await acceptNote(owner.id, proposed.id, proposed.version, emb);
    expect(accepted.actorId).toBe(owner.id);

    const [ev] = await db.select().from(events).where(and(eq(events.noteId, proposed.id), eq(events.action, "note.accepted")));
    expect(ev.actorId).toBe(owner.id);
    expect(ev.changes?.actorId).toEqual({ from: agent.id, to: owner.id });

    const mcpRes = await call("update_note", { id: accepted.id, expectedVersion: accepted.version, body: newBody });
    expect(mcpRes.error).toBe(true);

    const httpRes = await app.request(`/notes/${accepted.id}`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${agentKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ expectedVersion: accepted.version, body: newBody }),
    });
    expect(httpRes.status).toBe(403);

    const after = await getNote(accepted.id);
    expect(after.status).toBe("active");
    expect(after.body).toBe(oldBody);
    const block = await recallBlock(oldBody, { projectId: project.id }, emb);
    expect(block).toContain(oldBody);
    expect(block).not.toContain(newBody);
  } finally {
    await close();
  }
});

test("agent editing its own active rule saves a proposal and keeps the active rule unchanged", async () => {
  const { actor: owner } = await createActor({ name: uniq("rw-ow-act"), kind: "human", role: "admin" });
  const { actor: agent, apiKey: agentKey } = await createActor({ name: uniq("rw-ag-act"), kind: "agent" });
  const project = await createProject({ key: uniq("rw-pact"), name: uniq("Active Rule Edit Proj") });
  const { call, close } = await mcpClient(agentKey);
  try {
    const oldBody = `Active agent rule ${uniq("body")}`;
    const mcpBody = `MCP replacement ${uniq("body")}`;
    const httpBody = `HTTP replacement ${uniq("body")}`;
    const adminBody = `Admin edited ${uniq("body")}`;
    const active = await saveNote(agent.id, { body: oldBody, kind: "rule", scope: "project", refId: project.id, provenance: "agent" }, emb);

    const mcpRes = await call("update_note", { id: active.id, expectedVersion: active.version, body: mcpBody });
    expect(mcpRes.error).toBe(false);
    expect(mcpRes.text).toBe(PROPOSAL_REPLY);

    const [mcpProp] = (await db.select().from(notes).where(and(eq(notes.refId, project.id), eq(notes.status, "proposed"))))
      .filter((n) => n.body.includes(mcpBody));
    expect(mcpProp).toBeDefined();
    expect(mcpProp.id).not.toBe(active.id);
    expect(mcpProp.status).toBe("proposed");
    expect(mcpProp.provenance).toBe("agent");
    expect(mcpProp.body).toBe(mcpBody);

    const httpRes = await app.request(`/notes/${active.id}`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${agentKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ expectedVersion: active.version, body: httpBody }),
    });
    expect(httpRes.status).toBe(200);
    const httpProp = await httpRes.json();
    expect(httpProp.id).not.toBe(active.id);
    expect(httpProp.status).toBe("proposed");
    expect(httpProp.provenance).toBe("agent");
    expect(httpProp.body).toBe(httpBody);

    const stillActive = await getNote(active.id);
    expect(stillActive.status).toBe("active");
    expect(stillActive.body).toBe(oldBody);
    const block = await recallBlock(oldBody, { projectId: project.id }, emb);
    expect(block).toContain(oldBody);
    expect(block).not.toContain(mcpBody);
    expect(block).not.toContain(httpBody);

    // Non-body content change (domain) also spawns a proposal instead of mutating the active rule.
    const domProp = await updateNote(agent.id, active.id, active.version, { domain: "billing" }, emb);
    expect(domProp.id).not.toBe(active.id);
    expect(domProp.status).toBe("proposed");
    expect(domProp.provenance).toBe("agent");
    expect(domProp.domain).toBe("billing");
    expect((await getNote(active.id)).domain).toBeNull();

    // Direct updateNote on a proposed rule with status "active" by the agent keeps it proposed with provenance "agent".
    const stayedProp = await updateNote(agent.id, mcpProp.id, mcpProp.version, { status: "active" }, emb);
    expect(stayedProp.status).toBe("proposed");
    expect(stayedProp.provenance).toBe("agent");

    // Human admin edits the active rule in place as today.
    const adminUpdated = await updateNote(owner.id, active.id, active.version, { body: adminBody }, emb);
    expect(adminUpdated.id).toBe(active.id);
    expect(adminUpdated.status).toBe("active");
    expect(adminUpdated.body).toBe(adminBody);

    // The owner sees which rule gives way, and after the yes only the new one holds.
    const waiting = await (await app.request(`/notes?scope=project&refId=${project.id}&kind=rule&status=proposed`, { headers: { Authorization: `Bearer ${agentKey}` } })).json();
    expect(waiting.find((n: any) => n.id === mcpProp.id).replaces).toBe(adminBody);
    await acceptNote(owner.id, stayedProp.id, stayedProp.version, emb);
    expect((await getNote(active.id)).status).toBe("superseded");
    const now = await recallBlock(adminBody, { projectId: project.id }, emb);
    expect(now).toContain(mcpBody);
    expect(now).not.toContain(adminBody);
  } finally {
    await close();
  }
});

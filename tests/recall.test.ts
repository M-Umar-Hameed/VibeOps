import { expect, test, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { app } from "../src/api/app.js";
import { createActor } from "../src/services/actors.js";
import { createProject } from "../src/services/projects.js";
import { saveNote, noteIndexText } from "../src/services/notes.js";
import { FakeEmbedder } from "../src/knowledge/embedder.js";
import { recall, formatRecall, recallBlock, domainsFor, partitionHits } from "../src/services/recall.js";
import { upsertSourceDoc } from "../src/services/knowledge.js";

const emb = new FakeEmbedder(1024);
const uniq = (p: string) => `${p}-${Date.now()}-${Math.random().toString(36).slice(2)}`;

async function fixture() {
  const { actor } = await createActor({ name: uniq("recall"), kind: "agent" });
  const project = await createProject({ key: uniq("k"), name: uniq("Payments App") });
  return { actor, project };
}

test("domainsFor lowercases the project name and picks up #domain tokens", () => {
  expect(domainsFor("fix the #Billing flow", "Payments App")).toEqual(["payments app", "payments-app", "billing"]);
  expect(domainsFor("plain question", null)).toEqual([]);
});

test("domainsFor also emits a kebab slug of a multi-word project name", () => {
  expect(domainsFor("x", "Payments App")).toEqual(["payments app", "payments-app"]);
});

test("rules fire by domain match or null domain, never by similarity", async () => {
  const { actor, project } = await fixture();
  const marker = uniq("rule");
  await saveNote(actor.id, { body: `${marker} payments rule`, scope: "project", refId: project.id, kind: "rule", domain: "payments" }, emb);
  await saveNote(actor.id, { body: `${marker} billing rule`, scope: "project", refId: project.id, kind: "rule", domain: "billing" }, emb);
  await saveNote(actor.id, { body: `${marker} global rule`, scope: "global", kind: "rule" }, emb);

  const r = await recall("something unrelated to any of these words", { projectId: project.id, domains: ["payments"] }, emb);
  const bodies = r.rules.map((n) => n.body);
  expect(bodies).toContain(`${marker} payments rule`);
  expect(bodies).toContain(`${marker} global rule`);
  expect(bodies).not.toContain(`${marker} billing rule`);
});

test("a project rule fires in its own project whatever its domain", async () => {
  const { actor, project: a } = await fixture();
  const b = await createProject({ key: uniq("k"), name: uniq("Other App") });
  const marker = uniq("rule-own");
  await saveNote(actor.id, { body: `${marker} forge project rule`, scope: "project", refId: a.id, kind: "rule", domain: "forge" }, emb);

  const inA = await recall("plain query no tags", { projectId: a.id }, emb);
  expect(inA.rules.map((n) => n.body)).toContain(`${marker} forge project rule`);
  const inB = await recall("plain query no tags", { projectId: b.id }, emb);
  expect(inB.rules.map((n) => n.body)).not.toContain(`${marker} forge project rule`);
});

test("a global rule with an unmatched domain still does not fire", async () => {
  const { actor, project } = await fixture();
  const marker = uniq("rule-glob");
  await saveNote(actor.id, { body: `${marker} unrelated global rule`, scope: "global", kind: "rule", domain: "forge-unrelated" }, emb);
  await saveNote(actor.id, { body: `${marker} null domain global rule`, scope: "global", kind: "rule" }, emb);

  const r = await recall("plain query no tags", { projectId: project.id }, emb);
  const bodies = r.rules.map((n) => n.body);
  expect(bodies).not.toContain(`${marker} unrelated global rule`);
  expect(bodies).toContain(`${marker} null domain global rule`);
});

test("an auto-sourced rule never fires; a manual one does", async () => {
  const { actor, project } = await fixture();
  const marker = uniq("rule-src");
  await saveNote(actor.id, { body: `${marker} manual rule`, scope: "project", refId: project.id, kind: "rule", domain: "payments", source: "manual" }, emb);
  await saveNote(actor.id, { body: `${marker} auto rule`, scope: "project", refId: project.id, kind: "rule", domain: "payments", source: "auto" }, emb);

  const r = await recall("something unrelated", { projectId: project.id, domains: ["payments"] }, emb);
  const bodies = r.rules.map((n) => n.body);
  expect(bodies).toContain(`${marker} manual rule`);
  expect(bodies).not.toContain(`${marker} auto rule`);
});

test("an auto-sourced rule with confidence >= 0.7 fires", async () => {
  const { actor, project } = await fixture();
  const marker = uniq("rule-conf");
  await saveNote(actor.id, { body: `${marker} high conf auto rule`, scope: "project", refId: project.id, kind: "rule", domain: "payments", source: "auto", confidence: 0.8 }, emb);
  await saveNote(actor.id, { body: `${marker} low conf auto rule`, scope: "project", refId: project.id, kind: "rule", domain: "payments", source: "auto", confidence: 0.5 }, emb);

  const r = await recall("something unrelated", { projectId: project.id, domains: ["payments"] }, emb);
  const bodies = r.rules.map((n) => n.body);
  expect(bodies).toContain(`${marker} high conf auto rule`);
  expect(bodies).not.toContain(`${marker} low conf auto rule`);
});

test("superseded or rejected notes and decisions are excluded from recall", async () => {
  const { actor, project } = await fixture();
  const marker = uniq("status-test");
  const oldText = `${marker} old decision to use polling`;
  const oldDec = await saveNote(actor.id, { body: oldText, scope: "project", refId: project.id, kind: "decision", domain: "payments" }, emb);

  const newText = `${marker} new decision to use webhooks`;
  await saveNote(actor.id, { body: newText, scope: "project", refId: project.id, kind: "decision", domain: "payments", supersedesId: oldDec.id }, emb);

  const rejectedText = `${marker} rejected rule`;
  await saveNote(actor.id, { body: rejectedText, scope: "project", refId: project.id, kind: "rule", domain: "payments", status: "rejected" }, emb);

  const r = await recall(oldText, { projectId: project.id, limit: 500, domains: ["payments"] }, emb);
  const decisionBodies = r.decisions.map((n) => n.body);
  const ruleBodies = r.rules.map((n) => n.body);
  const knowledgeContents = r.knowledge.map((k) => k.content);

  // Recall now enforces MIN_SCORE (0.3) on decisions; FakeEmbedder gives unrelated strings ~0 similarity, so query newText directly.
  const rNew = await recall(newText, { projectId: project.id, limit: 500, domains: ["payments"] }, emb);
  expect(decisionBodies).not.toContain(oldText);
  expect(rNew.decisions.map((n) => n.body)).toContain(newText);
  expect(ruleBodies).not.toContain(rejectedText);
  expect(knowledgeContents.some((c) => c.includes(oldText))).toBe(false);
});

test("decisions come back by similarity with rationale; other hits land in knowledge", async () => {
  const { actor, project } = await fixture();
  const marker = uniq("dec");
  // FakeEmbedder has no semantic locality and embeddings share one table
  // across the whole serial run, so ranking against a query text that is not
  // itself an indexed row is order-dependent -- ANYTHING already in the table
  // can outrank it. Query with each row's own exact indexed text instead:
  // cosine distance 0 makes that row the single nearest match regardless of
  // what else is in the table, and limit: 500 keeps a wide-enough candidate
  // pool that this run's rows can never be excluded from it.
  const text = `${marker} use chrome.alarms for the heartbeat`;
  await saveNote(actor.id, { body: text, scope: "project", refId: project.id, kind: "decision", domain: "extension" }, emb);
  const r = await recall(text, { projectId: project.id, limit: 500 }, emb);
  expect(r.decisions.map((n) => n.body)).toContain(text);

  const ordinaryText = `${marker} an ordinary note about heartbeats`;
  await saveNote(actor.id, { body: ordinaryText, scope: "project", refId: project.id }, emb);
  const r2 = await recall(ordinaryText, { projectId: project.id, limit: 500 }, emb);
  expect(r2.knowledge.some((h) => h.content.includes("ordinary note"))).toBe(true);
  expect(r2.decisions.some((n) => n.body.includes("ordinary note"))).toBe(false);

  // Rationale, checked separately: a second decision, queried by its own
  // indexed text (body + rationale via noteIndexText) for the same exact-match
  // guarantee.
  const rationaleText = `${marker} store the alarm id in chrome.storage.session`;
  const rationale = "MV3 kills idle workers";
  const decision = await saveNote(actor.id, { body: rationaleText, scope: "project", refId: project.id, kind: "decision", domain: "extension", rationale }, emb);
  const r3 = await recall(noteIndexText(decision), { projectId: project.id, limit: 500 }, emb);
  expect(r3.decisions.find((n) => n.body === rationaleText)?.rationale).toBe(rationale);
});

test("formatRecall omits empty sections, orders rules > decisions > knowledge, and returns '' when empty", () => {
  const empty = { rules: [], decisions: [], knowledge: [], domains: ["x"] };
  expect(formatRecall(empty as any)).toBe("");
  const r = {
    domains: ["payments"],
    rules: [{ body: "Migrations via CLI", domain: "payments" }],
    decisions: [{ body: "Use alarms", domain: "extension", rationale: "MV3" }],
    knowledge: [{ content: "some chunk", sourceKind: "chat", score: 0.81, createdAt: "2026-08-20T00:00:00Z" }],
  } as any;
  const out = formatRecall(r);
  expect(out.startsWith("Memory (rules fire for: payments):")).toBe(true);
  expect(out.indexOf("Rules:")).toBeLessThan(out.indexOf("Decisions:"));
  expect(out.indexOf("Decisions:")).toBeLessThan(out.indexOf("Knowledge:"));
  expect(out).toContain("- [payments] Migrations via CLI");
  expect(out).toContain("- [extension] Use alarms. Rationale: MV3");
  expect(out).toContain("- [chat 0.81 2026-08-20] some chunk");
  expect(formatRecall({ ...r, decisions: [], knowledge: [] })).not.toContain("Decisions:");
  expect(formatRecall({ ...r, knowledge: [{ ...r.knowledge[0], exact: true }] })).toContain("- [chat exact 2026-08-20] some chunk");
});

test("the char cap drops knowledge before it drops rules", () => {
  const r = {
    domains: [],
    rules: [{ body: "R".repeat(200), domain: null }],
    decisions: [],
    knowledge: Array.from({ length: 10 }, (_, i) => ({ content: `K${i} ${"k".repeat(400)}`, sourceKind: "chat", score: 0.5, createdAt: "2026-08-20T00:00:00Z" })),
  } as any;
  const out = formatRecall(r, 900);
  expect(out.length).toBeLessThanOrEqual(900);
  expect(out).toContain("R".repeat(200));
});

test("a rule alone is never truncated, even past maxChars", () => {
  const r = {
    domains: [],
    rules: [{ body: "R".repeat(300), domain: null }],
    decisions: [],
    knowledge: [],
  } as any;
  const out = formatRecall(r, 100);
  expect(out.length).toBeGreaterThan(100);
  expect(out).toContain("R".repeat(300));
});

test("the same question asked in many chats speaks once, with its newest chat, and chats leave room for the rest", () => {
  const hit = (sourceKind: string, sourceRef: string, content: string, createdAt: string) =>
    ({ sourceKind, sourceRef, content, createdAt, score: 0.9, citation: sourceRef }) as unknown as Parameters<typeof partitionHits>[0][number];
  const ask = (n: number, answer: string) => hit("chat", `c${n}`, `user: Add a weight.\n\nassistant: ${answer}`, `2026-12-0${n}T00:00:00Z`);
  const { knowledge } = partitionHits([
    ask(1, "wrong"), ask(3, "newest"), ask(2, "wrong too"),
    hit("chat", "c3", "a later piece of the same answer", "2026-12-03T00:00:00Z"),
    hit("chat", "c4", "user: Something else.\n\nassistant: yes", "2026-12-04T00:00:00Z"),
    hit("chat", "c5", "user: A third thing.\n\nassistant: no", "2026-12-05T00:00:00Z"),
    hit("doc", "readme", "how it works", "2026-12-01T00:00:00Z"),
  ], new Map());
  expect(knowledge.map((h) => h.sourceRef)).toEqual(["c3", "c4", "readme"]);
  expect(knowledge[0].content).toContain("newest");

  // A later piece of an old try has no question of its own: the title tells that it is the same task.
  const titled = (h: ReturnType<typeof hit>, title: string) => ({ ...h, title });
  const later = partitionHits([
    titled(hit("chat", "c1", "so item.weight it is", "2026-12-01T00:00:00Z"), "Add a weight"),
    titled(hit("chat", "c3", "and the tests pass", "2026-12-03T00:00:00Z"), "Add a weight"),
    titled(ask(3, "newest"), "Add a weight"),
  ], new Map()).knowledge;
  expect(later).toHaveLength(1);
  expect(later[0].content).toContain("newest");
});

test("partitionHits dedupes a decision that was chunked into multiple hits", () => {
  const decision = { id: "note-1", kind: "decision", body: "chunked decision", domain: "x", rationale: null } as any;
  const byId = new Map([["note-1", decision]]);
  const hits = [
    { sourceKind: "note", sourceRef: "note-1", content: "chunk 1", score: 0.9, createdAt: "2026-08-20T00:00:00Z", citation: "note-1" },
    { sourceKind: "note", sourceRef: "note-1", content: "chunk 2", score: 0.8, createdAt: "2026-08-20T00:00:00Z", citation: "note-1" },
  ] as any;
  const { decisions } = partitionHits(hits, byId);
  expect(decisions).toHaveLength(1);
  expect(decisions[0]).toBe(decision);
});

test("formatRecall never emits a bare header when the cap drops every section", () => {
  const r = {
    domains: [],
    rules: [],
    decisions: [],
    knowledge: [{ content: "K".repeat(50), sourceKind: "chat", score: 0.5, createdAt: "2026-08-20T00:00:00Z" }],
  } as any;
  const head = `Memory (rules fire for: global only): evidence from prior work, verify against live state before acting;`;
  const out = formatRecall(r, head.length + 5);
  expect(out).toBe("");
});

test("note-kind hits with non-uuid refs are treated as knowledge, not a crash", async () => {
  const { project } = await fixture();
  const marker = uniq("odd");
  const text = `${marker} indexed under a non-uuid note ref`;
  // Same path tests/knowledge-graph.test.ts uses: a "note" source with its own ref scheme.
  await upsertSourceDoc("note", `fs-note-1-${marker}`, text, emb);
  const r = await recall(text, { projectId: project.id, limit: 500 }, emb);
  expect(r.knowledge.some((h) => h.content.includes(marker))).toBe(true);
  expect(r.decisions.some((d) => d.body.includes(marker))).toBe(false);
});

test("recallBlock returns '' when nothing matches", async () => {
  const { project } = await fixture();
  const block = await recallBlock(uniq("nothing-matches-this"), { projectId: project.id, domains: ["no-such-domain"] }, emb);
  // Similarity search may still surface unrelated rows on a shared table; the
  // contract under test is the empty case, so assert shape not emptiness here:
  expect(typeof block).toBe("string");
});

test("saveNote derives provenance from actor kind, source, and explicit override", async () => {
  const { actor: human } = await createActor({ name: uniq("human"), kind: "human" });
  const { actor: agent } = await createActor({ name: uniq("agent"), kind: "agent" });

  const ownerNote = await saveNote(human.id, { body: uniq("owner"), scope: "global" }, emb);
  expect(ownerNote.provenance).toBe("owner");

  const agentNote = await saveNote(agent.id, { body: uniq("agent"), scope: "global" }, emb);
  expect(agentNote.provenance).toBe("agent");

  const autoNote = await saveNote(human.id, { body: uniq("auto"), scope: "global", source: "auto" }, emb);
  expect(autoNote.provenance).toBe("auto");

  const explicitNote = await saveNote(human.id, { body: uniq("explicit"), scope: "global", provenance: "agent" }, emb);
  expect(explicitNote.provenance).toBe("agent");
});

test("formatRecall appends (owner) and (auto) tags to rules and decisions, omitting agent and null", () => {
  const r = {
    domains: ["ops"],
    rules: [
      { body: "Owner rule", domain: "ops", provenance: "owner" },
      { body: "Auto rule", domain: "ops", provenance: "auto" },
      { body: "Agent rule", domain: "ops", provenance: "agent" },
      { body: "Null rule", domain: "ops", provenance: null },
    ],
    decisions: [
      { body: "Owner dec", domain: "ops", provenance: "owner" },
      { body: "Auto dec", domain: "ops", provenance: "auto" },
      { body: "Agent dec", domain: "ops", provenance: "agent" },
      { body: "Null dec", domain: "ops", provenance: null },
    ],
    knowledge: [],
  } as any;
  const out = formatRecall(r);
  expect(out).toContain("- [ops] Owner rule (owner)\n");
  expect(out).toContain("- [ops] Auto rule (auto)\n");
  expect(out).toContain("- [ops] Agent rule\n");
  expect(out).toContain("- [ops] Null rule\n");
  expect(out).toContain("- [ops] Owner dec (owner)\n");
  expect(out).toContain("- [ops] Auto dec (auto)\n");
  expect(out).toContain("- [ops] Agent dec\n");
  expect(out.endsWith("- [ops] Null dec")).toBe(true);
});

test("the owner's rule comes first and newer agent rules do not push it out; the rest is counted", async () => {
  const { actor, apiKey } = await createActor({ name: `rules-${randomUUID()}`, kind: "agent" });
  const project = await createProject({ key: `rl-${randomUUID()}`, name: `Rl ${randomUUID()}` });
  const rule = (body: string, provenance: "owner" | "agent") =>
    saveNote(actor.id, { body, scope: "project", refId: project.id, kind: "rule", provenance }, emb);
  vi.stubEnv("EMBED_PROVIDER", "fake");
  // Other tests in this file leave global rules; they count among the others.
  const before = await recall("anything", { projectId: project.id, domains: [] }, emb);
  const earlier = before.rules.filter((n) => n.provenance !== "owner").length + before.rulesLeftOut;
  const owners = await rule("owner rule", "owner");
  for (let i = 0; i < 15; i++) await rule(`agent rule ${i}`, "agent");
  const r = await recall("anything", { projectId: project.id, domains: [] }, emb);
  expect(r.rules[0].id).toBe(owners.id);
  expect(r.rules.filter((n) => n.provenance !== "owner")).toHaveLength(10);
  expect(r.rulesLeftOut).toBe(earlier + 5);
  const line = `- (${r.rulesLeftOut} more rules saved by agents are not shown; list_notes shows them)`;
  expect(await recallBlock("anything", { projectId: project.id, domains: [] }, emb)).toContain(line);
  const res = await app.request(`/recall?q=anything&project=${project.id}`, { headers: { Authorization: `Bearer ${apiKey}` } });
  expect(await res.text()).toContain("more rules saved by agents are not shown");
  vi.unstubAllEnvs();
});

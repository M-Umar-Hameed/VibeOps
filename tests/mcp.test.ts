import { afterEach, expect, test, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createActor } from "../src/services/actors.js";
import { createProject } from "../src/services/projects.js";
import { deleteNote, saveNote, similarActiveDecisions } from "../src/services/notes.js";
import { createTicket } from "../src/services/tickets.js";
import { app } from "../src/api/app.js";
import { buildServer } from "../src/mcp/server.js";
import { db } from "../src/db/client.js";
import { embeddings, notes } from "../src/db/schema.js";

// The fake embedder gives equal text an equal vector and other text an unrelated one.
vi.stubEnv("EMBED_PROVIDER", "fake");
afterEach(() => { vi.restoreAllMocks(); });

test("mcp server builds for a valid actor key", async () => {
  const { apiKey } = await createActor({ name: "mcp-agent", kind: "agent" });
  const server = await buildServer(apiKey);
  expect(server).toBeDefined();
});

async function setup() {
  const { actor, apiKey } = await createActor({ name: `mcp-${randomUUID()}`, kind: "agent" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0.0.0" });
  await Promise.all([(await buildServer(apiKey)).connect(b), client.connect(a)]);
  const decision = { text: `Forge bills the API key ${randomUUID()}`, rationale: "why" };
  return {
    actor, decision,
    old: (over: Partial<Parameters<typeof saveNote>[1]> = {}) =>
      saveNote(actor.id, { body: decision.text, rationale: decision.rationale, scope: "global", kind: "decision", ...over }),
    save: async (args: Record<string, unknown> = {}) => {
      const res = await client.callTool({ name: "save_decision", arguments: { ...decision, ...args } });
      expect(res.isError).toBeFalsy();
      return JSON.parse((res.content as any)[0].text);
    },
  };
}

test("save_decision returns similar active decisions", async () => {
  const { actor, old, save } = await setup();
  const project = await createProject({ key: `sim-${randomUUID()}`, name: "Sim" });
  await old({ kind: "note" });
  await old({ scope: "project", refId: project.id });
  await saveNote(actor.id, { body: `Unrelated ${randomUUID()}`, scope: "global", kind: "decision" });
  const gone = await old();
  await deleteNote(actor.id, gone.id, gone.version);
  const first = await old();
  expect((await save()).similarActive).toEqual([{ id: first.id, text: first.body, date: first.createdAt.toISOString() }]);
  await old(); await old();
  const third = await save();
  expect(third.similarActive).toHaveLength(3);
  expect(third.similarActive.map((s: { id: string }) => s.id)).not.toContain(third.id);
});

test("only close decisions are similar", async () => {
  const { old, save } = await setup();
  const near = await old(), far = await old(), other = await old();
  // Cosine 0.8 and 0.6 to the unit vector that the new decision gets below.
  const unit = (cos: number) => `[${cos},${Math.sqrt(1 - cos * cos)}${",0".repeat(1022)}]`;
  await db.execute(sql`update embeddings set embedding = ${unit(0.8)}::vector where source_ref = ${near.id}`);
  await db.execute(sql`update embeddings set embedding = ${unit(0.6)}::vector where source_ref = ${far.id}`);
  // Closest of all, but of another model.
  await db.execute(sql`update embeddings set embedding = ${unit(0.9)}::vector, model = 'old-model' where source_ref = ${other.id}`);
  const mine = await save();
  await db.execute(sql`update embeddings set embedding = ${unit(1)}::vector where source_ref = ${mine.id}`);
  const [row] = await db.select().from(notes).where(eq(notes.id, mine.id));
  expect((await similarActiveDecisions(row)).map((s) => s.id)).toEqual([near.id]);
});

test("a superseded decision is not suggested", async () => {
  const { old, save } = await setup();
  const before = await old();
  expect(await save({ supersedesId: before.id })).not.toHaveProperty("similarActive");
});

test("a failed similarity search still saves the decision", async () => {
  const { old, save, decision } = await setup();
  await old();
  const select = db.select.bind(db);
  vi.spyOn(db, "select").mockImplementation(((fields: any) => {
    if (fields?.vector === embeddings.embedding) throw new Error("search failed");
    return select(fields);
  }) as any);
  const saved = await save();
  expect(saved).not.toHaveProperty("similarActive");
  vi.restoreAllMocks();
  const [row] = await db.select().from(notes).where(eq(notes.id, saved.id));
  expect(row.body).toBe(decision.text);
});

async function client() {
  const { actor, apiKey } = await createActor({ name: `mcp-${randomUUID()}`, kind: "agent" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const c = new Client({ name: "t", version: "0.0.0" });
  await Promise.all([(await buildServer(apiKey)).connect(b), c.connect(a)]);
  const call = async (name: string, args: Record<string, unknown>) => {
    const res = await c.callTool({ name, arguments: args });
    const content = res.content as { text: string }[];
    return { error: !!res.isError, text: content.map((x) => x.text).join("\n") };
  };
  return { actor, apiKey, c, call };
}

test("an unknown argument is refused by its name", async () => {
  const { call } = await client();
  for (const [name, args] of [["save_note", { body: "x", scope: "global", tag: "a" }], ["list_notes", { project: "a" }]] as const) {
    const res = await call(name, args);
    expect(res.error).toBe(true);
    expect(res.text).toContain(name === "save_note" ? '"tag"' : '"project"');
  }
});

test("a decision that update_note marks superseded leaves /recall", async () => {
  const { actor, apiKey, call } = await client();
  const body = `we use tabs ${randomUUID()}`;
  const note = await saveNote(actor.id, { body, scope: "global", kind: "decision" });
  const recalled = async () => (await app.request(`/recall?q=${encodeURIComponent(body)}`, { headers: { Authorization: `Bearer ${apiKey}` } })).text();
  expect(await recalled()).toContain(body);
  expect((await call("update_note", { id: note.id, expectedVersion: note.version, status: "superseded" })).error).toBe(false);
  expect(await recalled()).not.toContain(body);
});

test("search_knowledge takes projectId for project, and an unknown project is an error", async () => {
  const { actor, call } = await client();
  const project = await createProject({ key: `pid-${randomUUID()}`, name: "Pid" });
  const body = `only here ${randomUUID()}`;
  await saveNote(actor.id, { body, scope: "project", refId: project.id });
  expect((await call("search_knowledge", { query: body, projectId: project.id })).text).toContain(body);
  for (const [name, args] of [
    ["search_knowledge", { query: body, projectId: randomUUID() }],
    ["search_knowledge", { query: body, project: "nothing" }],
    ["search_tickets", { q: "x", projectId: randomUUID() }],
    ["list_notes", { scope: "project", refId: randomUUID() }],
  ] as const) {
    const res = await call(name, args);
    expect([name, res.error]).toEqual([name, true]);
    expect(res.text).toContain("project not found: ");
  }
});

test("a project can be named by its key or its name; a name that two projects have asks for the id", async () => {
  const { actor, call } = await client();
  const key = `Key-${randomUUID()}`, name = `Shop ${randomUUID()}`, body = `only here ${randomUUID()}`;
  const project = await createProject({ key, name });
  await saveNote(actor.id, { body, scope: "project", refId: project.id });
  for (const said of [key.toLowerCase(), name.toUpperCase()]) {
    expect((await call("search_knowledge", { query: body, project: said })).text).toContain(body);
    expect((await call("list_notes", { scope: "project", refId: said })).text).toContain(body);
  }
  const made = JSON.parse((await call("create_ticket", { projectId: name, title: "by name" })).text);
  expect(made.projectId).toBe(project.id);
  expect((await call("save_note", { scope: "project", refId: key, body: "by key" })).text).toContain(project.id);
  const twin = await createProject({ key: `twin-${randomUUID()}`, name });
  const res = await call("search_tickets", { q: "x", projectId: name });
  expect(res.error).toBe(true);
  expect(res.text).toContain(twin.id);
  expect(res.text).toContain(project.id);
});

test("update_ticket changes the body", async () => {
  const { actor, call } = await client();
  const project = await createProject({ key: `body-${randomUUID()}`, name: "Body" });
  const ticket = await createTicket(actor.id, { projectId: project.id, title: "t", body: "old" });
  const res = await call("update_ticket", { id: ticket.id, expectedVersion: ticket.version, body: "new" });
  expect(res.error).toBe(false);
  expect(JSON.parse(res.text).body).toBe("new");
});

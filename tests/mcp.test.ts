import { afterEach, expect, test, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createActor } from "../src/services/actors.js";
import { createProject } from "../src/services/projects.js";
import { deleteNote, saveNote, similarActiveDecisions } from "../src/services/notes.js";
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

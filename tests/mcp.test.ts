import { afterEach, expect, test, vi } from "vitest";
import { eq, like } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createActor } from "../src/services/actors.js";
import { buildServer } from "../src/mcp/server.js";
import { saveNote } from "../src/services/notes.js";
import { db } from "../src/db/client.js";
import { notes } from "../src/db/schema.js";

process.env.EMBED_PROVIDER = "fake";
const uniq = (p: string) => `${p}-${Date.now()}-${Math.random().toString(36).slice(2)}`;

// Passthrough unless a test sets override. The fake embedder only matches identical
// text, so tests drive the similarity hits directly.
const search = vi.hoisted(() => ({ override: undefined as undefined | ((query: string) => Promise<unknown[]>) }));
vi.mock("../src/services/knowledge.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/services/knowledge.js")>();
  return {
    ...actual,
    searchKnowledge: (...args: Parameters<typeof actual.searchKnowledge>) =>
      search.override ? search.override(args[0]) : actual.searchKnowledge(...args),
  };
});

// Every note whose body starts with the marker is a hit, as a real search would return it.
const hitsFor = (marker: string) => async () => {
  const rows = await db.select().from(notes).where(like(notes.body, `${marker}%`));
  return rows.map((n) => ({
    content: n.body, sourceKind: "note", sourceRef: n.id, score: 1, citation: n.id, createdAt: n.createdAt.toISOString(),
  }));
};

async function connect(apiKey: string) {
  const server = await buildServer(apiKey);
  const [c, s] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0.0.0" });
  await Promise.all([server.connect(s), client.connect(c)]);
  return client;
}

afterEach(() => { search.override = undefined; });

test("mcp server builds for a valid actor key", async () => {
  const { apiKey } = await createActor({ name: "mcp-agent", kind: "agent" });
  const server = await buildServer(apiKey);
  expect(server).toBeDefined();
});

test("save_decision returns similar active decisions", async () => {
  const { actor, apiKey } = await createActor({ name: uniq("mcp-sim"), kind: "agent" });
  const client = await connect(apiKey);
  const marker = uniq("sim");
  const oldIds: string[] = [];
  for (let i = 0; i < 4; i++) {
    oldIds.push((await saveNote(actor.id, { body: `${marker} old ${i} ${"x".repeat(300)}`, scope: "global", kind: "decision" })).id);
  }
  search.override = hitsFor(marker);

  const res = await client.callTool({ name: "save_decision", arguments: { text: `${marker} new`, rationale: "why" } });
  const saved = JSON.parse((res.content as any)[0].text);

  expect(saved.similarActive).toHaveLength(3);
  for (const s of saved.similarActive) {
    expect(oldIds).toContain(s.id);
    expect(s.id).not.toBe(saved.id);
    expect(s.text.length).toBeLessThanOrEqual(200);
    expect(Number.isNaN(Date.parse(s.date))).toBe(false);
  }
});

test("a superseded decision is not suggested", async () => {
  const { actor, apiKey } = await createActor({ name: uniq("mcp-sup"), kind: "agent" });
  const client = await connect(apiKey);
  const marker = uniq("sup");
  const old = await saveNote(actor.id, { body: `${marker} old`, scope: "global", kind: "decision" });
  search.override = hitsFor(marker);

  const res = await client.callTool({
    name: "save_decision",
    arguments: { text: `${marker} new`, rationale: "why", supersedesId: old.id },
  });
  const saved = JSON.parse((res.content as any)[0].text);

  expect(saved.similarActive ?? []).toEqual([]);
});

test("a failed similarity search still saves the decision", async () => {
  const { apiKey } = await createActor({ name: uniq("mcp-fail"), kind: "agent" });
  const client = await connect(apiKey);
  const marker = uniq("fail");
  search.override = async () => { throw new Error("embedder down"); };

  const res = await client.callTool({ name: "save_decision", arguments: { text: marker, rationale: "why" } });

  expect(res.isError).toBeFalsy();
  const saved = JSON.parse((res.content as any)[0].text);
  expect(saved.similarActive).toBeUndefined();
  const [row] = await db.select().from(notes).where(eq(notes.id, saved.id));
  expect(row.body).toBe(marker);
});

import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { app } from "../src/api/app.js";
import { FakeEmbedder, type Embedder } from "../src/knowledge/embedder.js";
import { configureNanoForTest, stopNano } from "../src/knowledge/nano.js";
import { buildServer } from "../src/mcp/server.js";
import { createActor } from "../src/services/actors.js";
import { createProject } from "../src/services/projects.js";
import { searchCaveat, searchKnowledge } from "../src/services/knowledge.js";
import { saveNote } from "../src/services/notes.js";
import { listKnowledgeQueries } from "../src/services/usage.js";

vi.stubEnv("EMBED_PROVIDER", "fake");
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.stubEnv("EMBED_PROVIDER", "fake"); await stopNano(); configureNanoForTest(); });

const refusing: Embedder = { model: "fake", dim: 1024, embed: async () => { throw new Error("not ready"); } };
const CAVEAT = "The question got no vector";

async function agent() {
  const { actor, apiKey } = await createActor({ name: `words-${randomUUID()}`, kind: "agent" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0.0.0" });
  await Promise.all([(await buildServer(apiKey)).connect(b), client.connect(a)]);
  const headers = { Authorization: `Bearer ${apiKey}` };
  const search = async (query: string) => ((await client.callTool({ name: "search_knowledge", arguments: { query } })).content as { text: string }[]).map((x) => x.text).join("\n");
  return { actor, headers, search };
}

test("an answer without a vector of the question says so, one with a vector does not", async () => {
  const word = `zq${randomUUID().slice(0, 8)}`;
  const { actor, headers, search } = await agent();
  await saveNote(actor.id, { body: `about ${word}`, scope: "global" });
  const all = async () => {
    const hits = await searchKnowledge(word, {});
    const prime = await (await app.request(`/prime?q=${word}`, { headers })).text();
    const route = await app.request(`/knowledge?q=${word}`, { headers });
    return { flag: hits.wordsOnly, caveat: !!searchCaveat(hits), mcp: (await search(word)).includes(CAVEAT), prime: prime.includes(CAVEAT), header: route.headers.get("X-Words-Only") };
  };
  expect(await all()).toEqual({ flag: undefined, caveat: false, mcp: false, prime: false, header: null });
  vi.spyOn(FakeEmbedder.prototype, "embed").mockRejectedValue(new Error("not ready"));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  expect(await all()).toEqual({ flag: true, caveat: true, mcp: true, prime: true, header: "1" });
});

test("an exact hit stands before a near hit with the same points", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const word = `zq${randomUUID().slice(0, 8)}`;
  const { actor } = await agent();
  await saveNote(actor.id, { body: "nothing about the name", scope: "global" });
  await saveNote(actor.id, { body: `about ${word}`, scope: "global" }, refusing);
  // minScore -1: the first near hit always counts and has the points of a first exact hit.
  const [first] = await searchKnowledge(word, { minScore: -1 });
  expect(first.content).toContain(word);
});

test("an empty answer without a vector is not counted as a search without a hit", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const missed = `zq${randomUUID().slice(0, 8)}`;
  const caller = `test:${missed}`;
  const hits = await searchKnowledge(missed, { caller }, refusing);
  expect([hits.length, hits.wordsOnly]).toEqual([0, true]);
  expect(JSON.stringify(hits)).toBe("[]");
  expect((await listKnowledgeQueries({ noHits: true })).map((q) => q.caller)).not.toContain(caller);
});

test("a hook gets the rules in time while the model hangs", async () => {
  vi.stubEnv("FAKE_NANO_NEVER_READY", "1");
  vi.spyOn(console, "warn").mockImplementation(() => {});
  configureNanoForTest({ worker: fileURLToPath(new URL("./fixtures/nano-worker-fake.mjs", import.meta.url)) });
  const { actor, headers } = await agent();
  const project = await createProject({ key: `wo-${randomUUID()}`, name: "Words" });
  const rule = `always ${randomUUID()}`;
  await saveNote(actor.id, { body: rule, scope: "project", refId: project.id, kind: "rule" });
  vi.stubEnv("EMBED_PROVIDER", "local");
  const started = Date.now();
  const text = await (await app.request(`/recall?q=anything&project=${project.id}`, { headers })).text();
  expect(Date.now() - started).toBeLessThan(2_500);
  expect(text).toContain(rule);
});

test("a hit whose stored vector is all zeros has a score, and the search is counted", async () => {
  const word = `zq${randomUUID().slice(0, 8)}`;
  const { actor } = await agent();
  const zeros: Embedder = { model: "fake", dim: 1024, embed: async (texts) => texts.map(() => Array(1024).fill(0)) };
  await saveNote(actor.id, { body: `about ${word}`, scope: "global" }, zeros);
  const caller = `test:${word}`;
  expect((await searchKnowledge(word, { caller })).find((h) => h.content.includes(word))?.score).toBe(0);
  expect((await listKnowledgeQueries({})).map((q) => q.caller)).toContain(caller);
});

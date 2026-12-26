import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import { afterEach, expect, test, vi } from "vitest";
import { app } from "../src/api/app.js";
import * as store from "../src/chat/store.js";
import { chatIdle, runTurn, setChatAgent } from "../src/chat/turns.js";
import { isRunning } from "../src/chat/live.js";
import { db } from "../src/db/client.js";
import { embeddings } from "../src/db/schema.js";
import { sweepOnce } from "../src/ingest/sessions/auto-sync.js";
import type { SessionSource } from "../src/ingest/sessions/source.js";
import { FakeEmbedder, NanoEmbedder, type Embedder } from "../src/knowledge/embedder.js";
import { configureNanoForTest, stopNano } from "../src/knowledge/nano.js";
import { createActor } from "../src/services/actors.js";
import { saveNote, updateNote } from "../src/services/notes.js";
import { upsertSourceDocsBatched, upsertVaultFile } from "../src/services/knowledge.js";
import { getSetting, setSetting } from "../src/services/settings.js";

const worker = fileURLToPath(new URL("./fixtures/nano-worker-fake.mjs", import.meta.url));
const rowsOf = async (ref: string) => (await db.select({ id: embeddings.id }).from(embeddings).where(eq(embeddings.sourceRef, ref))).length;
const tenDaysOld = (ref: string): SessionSource => ({
  source: "fake",
  listSessionDocs: async (sinceDays) => (sinceDays >= 10 ? [{ ref, text: `old talk ${ref}`, hash: ref }] : []),
});

afterEach(async () => { vi.unstubAllEnvs(); await stopNano(); configureNanoForTest(); });

test("documents that were there before the model was ready are indexed", async () => {
  vi.stubEnv("FAKE_NANO_LOAD_MS", "1500");
  vi.stubEnv("FAKE_NANO_DIM", "1024");
  configureNanoForTest({ worker, waitMs: 200 });
  const nano = new NanoEmbedder();
  const id = randomUUID();
  const [vault, repo, session] = [`late-${id}.md`, `late-repo-${id}`, `late-session-${id}`];
  await Promise.all([
    upsertVaultFile(vault, "a vault file", nano),
    upsertSourceDocsBatched("repo", [{ ref: repo, text: "a repo document" }], nano),
    sweepOnce([tenDaysOld(session)], nano, `test.late.${id}`),
  ]);
  for (const ref of [vault, repo, session]) expect(await rowsOf(ref)).toBeGreaterThan(0);
});

test("a sweep with failed documents keeps its time, so the next one looks as far back", async () => {
  const key = `test.failed.${randomUUID()}`;
  const session = `failed-${randomUUID()}`;
  const before = new Date(Date.now() - 20 * 86_400_000).toISOString();
  await setSetting(key, before);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const broken: Embedder = { model: "fake", dim: 1024, embed: async () => { throw new Error("no model"); } };
  await sweepOnce([tenDaysOld(session)], broken, key);
  expect(await getSetting(key)).toBe(before);
  await sweepOnce([tenDaysOld(session)], new FakeEmbedder(1024), key);
  expect(await rowsOf(session)).toBeGreaterThan(0);
  expect(await getSetting(key)).not.toBe(before);
  vi.restoreAllMocks();
});

test("a note is returned after a few seconds while the model is busy, and indexed later", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const fake = new FakeEmbedder(1024);
  const slow: Embedder = { model: "fake", dim: 1024, embed: async (t) => { await gate; return fake.embed(t); } };
  const { actor } = await createActor({ name: `late-${randomUUID()}`, kind: "agent" });
  const first = await saveNote(actor.id, { body: `first ${randomUUID()}`, scope: "global" }, fake);
  const [saved, updated] = await Promise.all([
    saveNote(actor.id, { body: `slow ${randomUUID()}`, scope: "global" }, slow),
    updateNote(actor.id, first.id, first.version, { body: `changed ${randomUUID()}` }, slow),
  ]);
  expect([saved.indexed, updated.indexed]).toEqual([false, false]);
  release();
  await vi.waitFor(async () => expect(await rowsOf(saved.id)).toBeGreaterThan(0));
}, 30_000);

test("while the model is not ready /recall answers within the time of the prompt hook, with the rules", async () => {
  const marker = `rule-${randomUUID()}`;
  const { actor, apiKey } = await createActor({ name: `late-${randomUUID()}`, kind: "agent" });
  await saveNote(actor.id, { body: `${marker} always`, scope: "global", kind: "rule" }, new FakeEmbedder(1024));
  vi.stubEnv("FAKE_NANO_NEVER_READY", "1");
  vi.stubEnv("EMBED_PROVIDER", "local");
  configureNanoForTest({ worker });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const started = Date.now();
  const res = await app.request(`/recall?q=${marker}`, { headers: { Authorization: `Bearer ${apiKey}` } });
  expect(Date.now() - started).toBeLessThan(3_000);
  expect(await res.text()).toContain(marker);
  vi.restoreAllMocks();
});

test("the chat is free while its transcript is embedded, and a chat deleted meanwhile leaves no rows", async () => {
  vi.stubEnv("FAKE_NANO_LOAD_MS", "6000");
  vi.stubEnv("FAKE_NANO_DIM", "1024");
  vi.stubEnv("EMBED_PROVIDER", "local");
  configureNanoForTest({ worker });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const { actor } = await createActor({ name: `late-${randomUUID()}`, kind: "human" });
  const chat = await store.createSession("late");
  setChatAgent(async () => ({ ok: true, text: "reply", sessionId: "sdk-late" }));
  let indexed = false;
  await runTurn(actor, chat.id, "question");
  expect(isRunning(chat.id)).toBe(false);
  const done = chatIdle(chat.id).then(() => { indexed = true; });
  await store.deleteSession(chat.id);
  expect(indexed).toBe(false);
  await done;
  expect(await rowsOf(chat.id)).toBe(0);
  vi.restoreAllMocks();
}, 30_000);

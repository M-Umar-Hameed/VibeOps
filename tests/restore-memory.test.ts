import { afterEach, expect, test, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq, like } from "drizzle-orm";
import { db } from "../src/db/client.js";
import { actors, chatMessages, chatSchedules, chatSessions, comments, embeddings, notes, projects, projectSettings, settings, syncCommentLinks, syncLinks, tickets } from "../src/db/schema.js";
import { dumpDurable, restoreDurable } from "../src/services/backup.js";
import { sweepUnindexedNotes } from "../src/services/notes.js";
import { recallBlock } from "../src/services/recall.js";
import { searchKnowledge } from "../src/services/knowledge.js";
import { FakeEmbedder } from "../src/knowledge/embedder.js";
import * as store from "../src/chat/store.js";
import { runTurn, setChatAgent, sweepUnindexedChats } from "../src/chat/turns.js";
import { createActor } from "../src/services/actors.js";
import { syncProject } from "../src/sync/run.js";
import { withSetting } from "./helpers/settings.js";
import { freshDb } from "./helpers/fresh-db.js";

process.env.EMBED_PROVIDER = "fake";
const uniq = (p: string) => `${p}-${randomUUID().slice(0, 8)}`;

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

async function source() {
  const src = await freshDb();
  const [proj] = await src.d.insert(projects).values({ key: uniq("rm"), name: "P" }).returning();
  const [owner] = await src.d.insert(actors).values({ name: uniq("rm-owner"), kind: "human", role: "admin", apiKeyHash: randomUUID() }).returning();
  return { ...src, proj, owner };
}

// Through JSON, as a restore reads it from the file.
const exported = async (d: any) => JSON.parse(JSON.stringify(await dumpDurable(d)));

const chatRows = (id: string) => db.select({ id: embeddings.id, content: embeddings.content }).from(embeddings)
  .where(and(eq(embeddings.sourceKind, "chat"), like(embeddings.sourceRef, `%${id}`)));

async function answeredChat(word: string) {
  const s = await store.createSession(word);
  await store.appendMessage({ sessionId: s.id, role: "user", body: `asks ${word}` });
  await store.appendMessage({ sessionId: s.id, role: "assistant", body: `answers ${word}`, meta: { status: "ok" } });
  return s;
}

test("after a restore the sweeps bring notes, decisions and chats back into the search", async () => {
  const { d, client, proj, owner } = await source();
  const word = uniq("restored");
  const [note, decision] = await d.insert(notes).values([
    { actorId: owner.id, scope: "project", refId: proj.id, body: `note ${word}`, indexed: true },
    { actorId: owner.id, scope: "project", refId: proj.id, body: `decision ${word}`, title: `title ${word}`, kind: "decision", indexed: true },
  ]).returning();
  const [chat] = await d.insert(chatSessions).values({ title: "t", projectId: proj.id }).returning();
  await d.insert(chatMessages).values([
    { sessionId: chat.id, role: "user", body: `asks ${word}` },
    { sessionId: chat.id, role: "assistant", body: `answers ${word}`, meta: { status: "ok" } },
  ]);
  await d.insert(settings).values([
    { key: "sessions.lastSweepAt", value: "2026-01-01T00:00:00Z" },
    { key: "db.lastCleanup", value: "2026-01-01T00:00:00Z" },
    { key: "local-engine-pid", value: "1" },
    { key: `kept.${word}`, value: "v" },
  ]);
  await restoreDurable(db as any, await exported(d));
  await client.close();

  const keys = (await db.select({ key: settings.key }).from(settings)).map((s) => s.key);
  expect(keys).toContain(`kept.${word}`);
  for (const k of ["sessions.lastSweepAt", "db.lastCleanup", "local-engine-pid"]) expect(keys).not.toContain(k);

  await sweepUnindexedNotes();
  await sweepUnindexedChats();
  for (const [kind, ref] of [["note", note.id], ["chat", store.chatRef(proj.id, chat.id)]] as const) {
    const [row] = await db.select({ content: embeddings.content }).from(embeddings)
      .where(and(eq(embeddings.sourceKind, kind), eq(embeddings.sourceRef, ref)));
    const hits = await searchKnowledge(row.content, { projectId: proj.id, limit: 20 });
    expect(hits.map((h) => h.sourceRef)).toContain(ref);
  }
  expect(await recallBlock(`decision ${word}`, { projectId: proj.id })).toContain(`] decision ${word}`);
  expect(decision.id).toBeTruthy();
});

test("a chat whose indexing failed is indexed by the next sweep, and an indexed one is left alone", async () => {
  await sweepUnindexedChats();
  const s = await answeredChat(uniq("failed"));
  vi.spyOn(FakeEmbedder.prototype, "embed").mockRejectedValueOnce(new Error("local embedding stopped"));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  await sweepUnindexedChats();
  expect(await chatRows(s.id)).toEqual([]);
  await sweepUnindexedChats();
  expect((await chatRows(s.id)).length).toBeGreaterThan(0);
  expect(await sweepUnindexedChats()).toBe(0);

  await store.appendMessage({ sessionId: s.id, role: "assistant", body: "one more answer", meta: { status: "ok" } });
  expect(await sweepUnindexedChats()).toBe(1);
  expect((await chatRows(s.id)).map((r) => r.content).join()).toContain("one more answer");
});

test("a chat with a running turn is left alone by the sweep", async () => {
  const { actor } = await createActor({ name: uniq("sweep-run"), kind: "human" });
  const s = await answeredChat(uniq("running"));
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  let started!: () => void;
  const atAgent = new Promise<void>((r) => { started = r; });
  setChatAgent(async () => { started(); await held; return { ok: true, text: "done" }; });
  const turn = runTurn(actor, s.id, "again");
  await atAgent;
  await sweepUnindexedChats();
  expect(await chatRows(s.id)).toEqual([]);
  release();
  await turn;
});

async function sourceWithLinks() {
  const src = await source();
  const { d, proj, owner } = src;
  const repo = `${uniq("o")}/repo`;
  const at = new Date("2026-01-02T00:00:00Z");
  await d.insert(projectSettings).values({ projectId: proj.id, key: "github.repo", value: repo });
  const linked = await d.insert(tickets).values([{ projectId: proj.id, title: "one" }, { projectId: proj.id, title: "two" }]).returning();
  await d.insert(syncLinks).values(linked.map((t: any, i: number) => ({ source: "github", externalId: `${repo}#${i + 1}`, ticketId: t.id, externalUpdatedAt: at })));
  const [c] = await d.insert(comments).values({ ticketId: linked[0].id, authorId: owner.id, body: "c" }).returning();
  await d.insert(syncCommentLinks).values({ source: "github", externalId: `${repo}#comment-9`, commentId: c.id });
  return { ...src, repo, at };
}

test("links to GitHub come back with a restore, so a sync creates and pushes nothing", async () => {
  const { d, client, proj, at } = await sourceWithLinks();
  await restoreDurable(db as any, await exported(d));
  await client.close();
  const posts: string[] = [];
  vi.stubGlobal("fetch", async (url: string, opts?: { method?: string }) => {
    if (opts?.method) posts.push(url);
    const data = /\/comments/.test(url)
      ? (url.includes("/issues/1/") ? [{ id: 9, body: "c", created_at: at.toISOString() }] : [])
      : [1, 2].map((number) => ({ number, title: number === 1 ? "one" : "two", body: "", state: "open", updated_at: at.toISOString() }));
    return { ok: true, status: 200, headers: { get: () => null }, json: async () => data };
  });
  const r = await withSetting("github.token", "t", () => syncProject(proj.id));
  expect([r.created, r.pushed, r.commentsAdded, r.failed]).toEqual([0, 0, 0, 0]);
  expect(posts).toEqual([]);
});

test("an export without links still restores and says that a sync would create the issues again", async () => {
  const { d, client } = await sourceWithLinks();
  const dump = await exported(d);
  await client.close();
  delete dump.syncLinks;
  delete dump.syncCommentLinks;
  delete dump.projectSettings;
  dump.settings.push({ key: "github.token", value: "t" });
  const tgt = await freshDb();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const counts = await restoreDurable(tgt.d, dump);
  expect(counts.tickets).toBe(2);
  expect(warn.mock.calls.join()).toContain("this export holds no links to GitHub issues");
  await tgt.client.close();
});

test("a planned message comes back with its chat, switched off", async () => {
  const { d, client, proj } = await source();
  const [chat] = await d.insert(chatSessions).values({ title: "t", projectId: proj.id }).returning();
  const [plan] = await d.insert(chatSchedules).values({
    sessionId: chat.id, projectId: proj.id, model: "sonnet", freedom: "free", body: "look at the failed checks", kind: "daily", timeOfDay: "08:00", timezone: "UTC", nextAt: new Date(),
  }).returning();
  await restoreDurable(db as any, await exported(d));
  await client.close();
  const [back] = await db.select().from(chatSchedules).where(eq(chatSchedules.id, plan.id));
  expect(back).toMatchObject({ sessionId: chat.id, projectId: proj.id, body: "look at the failed checks", enabled: false, nextAt: null });
});

import { expect, test } from "vitest";
import { randomUUID } from "node:crypto";
import { sql as dsql } from "drizzle-orm";
import { upsertSourceDoc, listSources, similarSources, listSessionDocs } from "../src/services/knowledge.js";
import { createProject } from "../src/services/projects.js";
import { saveNote } from "../src/services/notes.js";
import { createActor } from "../src/services/actors.js";
import * as store from "../src/chat/store.js";
import { app } from "../src/api/app.js";
import { db } from "../src/db/client.js";
import { FakeEmbedder } from "../src/knowledge/embedder.js";

const emb = new FakeEmbedder(1024);

const project = () => createProject({ key: `src-${randomUUID()}`, name: "Sources" });
const author = () => createActor({ name: "Source Author", kind: "human", role: "member" });

const unit = (v: number[]) => { const m = Math.hypot(...v); return v.map((x) => x / m); };
const randomVec = () => unit(Array.from({ length: 1024 }, () => Math.random() - 0.5));
// A unit vector whose cosine similarity to `base` is exactly `cos`.
function near(base: number[], cos: number): number[] {
  const other = randomVec();
  const d = other.reduce((s, x, i) => s + x * base[i], 0);
  const orth = unit(other.map((x, i) => x - d * base[i]));
  return base.map((x, i) => cos * x + Math.sqrt(1 - cos * cos) * orth[i]);
}

async function place(ref: string, vec: number[], chunk?: number) {
  const only = chunk === undefined ? dsql`` : dsql`and chunk_index = ${chunk}`;
  await db.execute(dsql`update embeddings set embedding = ${`[${vec.join(",")}]`}::vector where source_ref = ${ref} ${only}`);
}

test("listSources groups chunks per source and shows note titles", async () => {
  const k = randomUUID();
  const { actor } = await author();
  const long = `src-long-${k}.md`;
  await upsertSourceDoc("vault", long, `# One\nalpha ${k}\n\n# Two\nbeta ${k}\n\n${"gamma ".repeat(800)}`, emb);
  const titled = await saveNote(actor.id, { title: `Titled ${k}`, body: "body text", scope: "global" }, emb);
  const body = `untitled ${k} ${"x".repeat(300)}`;
  const untitled = await saveNote(actor.id, { body, scope: "global" }, emb);
  await upsertSourceDoc("note", titled.id, "body text", emb);
  await upsertSourceDoc("note", untitled.id, body, emb);

  const rows = await listSources();
  const stored: any = await db.execute(dsql`select count(*) as n from embeddings where source_ref = ${long}`);
  const n = Number((Array.isArray(stored) ? stored : stored.rows)[0].n);
  expect(n).toBeGreaterThan(1);
  const hits = rows.filter((r) => r.ref === long);
  expect(hits).toHaveLength(1);
  expect(hits[0]).toMatchObject({ kind: "vault", title: null, chunks: n });
  expect(new Date(hits[0].indexedAt).toISOString()).toBe(hits[0].indexedAt);
  expect(rows.find((r) => r.ref === titled.id)?.title).toBe(`Titled ${k}`);
  expect(rows.find((r) => r.ref === untitled.id)?.title).toBe(body.slice(0, 200));
  const times = rows.map((r) => r.indexedAt);
  expect(times).toEqual([...times].sort().reverse());
});

test("listSources and similarSources name a chat by its title", async () => {
  const k = randomUUID();
  const chat = await store.createSession(`Chat ${k}`);
  await upsertSourceDoc("chat", store.chatRef(null, chat.id), `user: ${k}`, emb);
  await upsertSourceDoc("vault", `near-${k}.md`, `near ${k}`, emb);
  const v = randomVec();
  await place(chat.id, v);
  await place(`near-${k}.md`, near(v, 0.9));
  expect((await listSources()).find((r) => r.ref === chat.id)?.title).toBe(`Chat ${k}`);
  expect((await similarSources("vault", `near-${k}.md`)).find((r) => r.ref === chat.id)?.title).toBe(`Chat ${k}`);
});

test("listSources(project) shows its own sources, global notes and the vault, and hides other projects and unattributed sessions", async () => {
  const k = randomUUID();
  const { actor } = await author();
  const A = await project();
  const B = await project();
  const sessA = `src-sessA-${k}`;
  const sessB = `src-sessB-${k}`;
  const sessNull = `src-sessN-${k}`;
  const vault = `src-vault-${k}.md`;
  const replay = await createProject({ key: `replay-${k}`, name: "Replay" });
  await upsertSourceDoc("session", `src-replay-${k}`, "r", emb, undefined, replay.id);
  await upsertSourceDoc("session", sessA, "a", emb, undefined, A.id);
  await upsertSourceDoc("session", sessB, "b", emb, undefined, B.id);
  await upsertSourceDoc("session", sessNull, "n", emb, undefined, null);
  await upsertSourceDoc("vault", vault, "v", emb);
  const gNote = await saveNote(actor.id, { body: `global ${k}`, scope: "global" }, emb);
  await upsertSourceDoc("note", gNote.id, `global ${k}`, emb);

  const scoped = (await listSources(A.id)).map((r) => r.ref);
  for (const r of [sessA, vault, gNote.id]) expect(scoped).toContain(r);
  expect(scoped).not.toContain(sessB);
  expect(scoped).not.toContain(sessNull);
  const all = (await listSources()).map((r) => r.ref);
  for (const r of [sessA, sessB, sessNull, vault, gNote.id]) expect(all).toContain(r);
  expect(all).not.toContain(`src-replay-${k}`);
});

test("similarSources returns the nearest other sources in scope, without the source itself", async () => {
  const k = randomUUID();
  const { actor } = await author();
  const A = await project();
  const B = await project();
  const base = randomVec();
  const self = `sim-self-${k}`;
  const twoChunks = `sim-two-${k}.md`;
  const far = `sim-far-${k}.md`;
  const hidden = `sim-hidden-${k}`;
  await upsertSourceDoc("session", self, "self", emb, undefined, A.id);
  await upsertSourceDoc("vault", twoChunks, `# One\n${"alpha ".repeat(500)}\n\n# Two\n${"beta ".repeat(500)}`, emb);
  await upsertSourceDoc("vault", far, "far", emb);
  await upsertSourceDoc("session", hidden, "hidden", emb, undefined, B.id);
  const note = await saveNote(actor.id, { title: `Near ${k}`, body: "near note", scope: "global" }, emb);
  await upsertSourceDoc("note", note.id, "near note", emb);
  await place(self, base);
  await place(twoChunks, near(base, 0.6));
  await place(twoChunks, near(base, 0.9), 1);
  await place(note.id, near(base, 0.7));
  await place(far, near(base, 0.3));
  await place(hidden, base);
  // Same vector, another space: its distance means nothing.
  const other = `sim-other-${k}.md`;
  await upsertSourceDoc("vault", other, "other", emb);
  await place(other, base);
  await db.execute(dsql`update embeddings set dim = 384 where source_ref = ${other}`);

  const res = await similarSources("session", self, A.id);
  expect(res.map((r) => r.ref)).toEqual([twoChunks, note.id]);
  expect(res[0]).toMatchObject({ kind: "vault", title: null });
  expect(res[0].score).toBeCloseTo(0.9, 3);
  expect(res[1]).toMatchObject({ kind: "note", title: `Near ${k}` });

  const unscoped = (await similarSources("session", self)).map((r) => r.ref);
  expect(unscoped).toEqual([hidden, twoChunks, note.id]);

  for (let i = 0; i < 5; i++) {
    await upsertSourceDoc("vault", `sim-more-${i}-${k}.md`, `more ${i}`, emb);
    await place(`sim-more-${i}-${k}.md`, near(base, 0.8));
  }
  expect(await similarSources("session", self, A.id)).toHaveLength(5);
  expect(await similarSources("session", `missing-${k}`)).toEqual([]);
  expect(await similarSources("ticket", self)).toEqual([]);
});

test("without a project, replay projects show in neither similar documents nor sessions", async () => {
  const k = randomUUID();
  const replay = await createProject({ key: `replay-hide-${k}`, name: "Replay" });
  const base = randomVec();
  const self = `rep-self-${k}`;
  const hidden = `rep-hidden-${k}`;
  await upsertSourceDoc("session", self, "self", emb, undefined, null);
  await upsertSourceDoc("session", hidden, "hidden", emb, undefined, replay.id);
  await place(self, base);
  await place(hidden, base);
  expect((await similarSources("session", self)).map((r) => r.ref)).not.toContain(hidden);
  const sessions = (await listSessionDocs(1000)).map((d) => d.ref);
  expect(sessions).toContain(self);
  expect(sessions).not.toContain(hidden);
});

test("GET /knowledge/sources and /knowledge/similar", async () => {
  const k = randomUUID();
  const base = randomVec();
  const one = `route-one-${k}.md`;
  const two = `route-two-${k}.md`;
  await upsertSourceDoc("vault", one, "one", emb);
  await upsertSourceDoc("vault", two, "two", emb);
  await place(one, base);
  await place(two, near(base, 0.9));
  const A = await project();
  const headers = { Authorization: `Bearer ${(await author()).apiKey}` };

  const list = await app.request(`/knowledge/sources?project=${A.id}`, { headers });
  expect(list.status).toBe(200);
  expect((await list.json() as { ref: string }[]).map((r) => r.ref)).toContain(one);
  const similar = await app.request(`/knowledge/similar?kind=vault&ref=${one}&project=${A.id}`, { headers });
  expect(similar.status).toBe(200);
  expect((await similar.json() as { ref: string }[]).map((r) => r.ref)).toContain(two);
  expect((await app.request("/knowledge/similar?kind=vault", { headers })).status).toBe(400);
  expect((await app.request(`/knowledge/similar?ref=${one}`, { headers })).status).toBe(400);

  const { apiKey } = await createActor({ name: "Source Viewer", kind: "human", role: "viewer" });
  const viewer = { Authorization: `Bearer ${apiKey}` };
  expect((await app.request("/knowledge/sources", { headers: viewer })).status).toBe(403);
  expect((await app.request(`/knowledge/similar?kind=vault&ref=${one}`, { headers: viewer })).status).toBe(403);
});

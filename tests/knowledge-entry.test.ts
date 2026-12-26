import { expect, test } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql as dsql } from "drizzle-orm";
import { upsertSourceDoc } from "../src/services/knowledge.js";
import { createProject } from "../src/services/projects.js";
import { saveNote } from "../src/services/notes.js";
import { createActor } from "../src/services/actors.js";
import { createTicket } from "../src/services/tickets.js";
import { sessionTitle } from "../src/services/knowledge-map.js";
import * as store from "../src/chat/store.js";
import { app } from "../src/api/app.js";
import { db } from "../src/db/client.js";
import { comments, forgeRuns, sessionNames } from "../src/db/schema.js";
import { FakeEmbedder } from "../src/knowledge/embedder.js";

const emb = new FakeEmbedder(1024);
const project = (name: string) => createProject({ key: `entry-${randomUUID()}`, name });
const unit = (v: number[]) => { const m = Math.hypot(...v); return v.map((x) => x / m); };
const randomVec = () => unit(Array.from({ length: 1024 }, () => Math.random() - 0.5));
function near(base: number[], cos: number): number[] {
  const other = randomVec();
  const d = other.reduce((s, x, i) => s + x * base[i], 0);
  const orth = unit(other.map((x, i) => x - d * base[i]));
  return base.map((x, i) => cos * x + Math.sqrt(1 - cos * cos) * orth[i]);
}
const place = (kind: string, ref: string, vec: number[]) =>
  db.execute(dsql`update embeddings set embedding = ${`[${vec.join(",")}]`}::vector where source_kind = ${kind}::source_kind and source_ref = ${ref} and chunk_index = 0`);
async function headers(role = "member") {
  return { Authorization: `Bearer ${(await createActor({ name: `Reader ${randomUUID()}`, kind: "human", role })).apiKey}` };
}
const get = async (path: string, h: Record<string, string>) => {
  const res = await app.request(path, { headers: h });
  return { status: res.status, body: await res.json() as any };
};
const entry = (h: Record<string, string>, kind: string, ref: string) => get(`/knowledge/entry?kind=${kind}&ref=${encodeURIComponent(ref)}`, h);

test("sessionTitle leaves out tags, role words and short lines", () => {
  expect(sessionTitle("<system-reminder>\nuser:\nok\nuser: fix the login redirect bug\nlater lines are not used here")).toBe("fix the login redirect bug");
  expect(sessionTitle("<command-name>/clear</command-name>\n\nyes please\nWrite the report for me")).toBe("Write the report for me");
  expect(sessionTitle(`x ${"word ".repeat(60)}`)!.length).toBe(90);
  expect(sessionTitle("<a>\nuser:\nhi there\n\n")).toBeNull();
  expect(sessionTitle("")).toBeNull();
});

test("the points of a brain: every kind, titles, order, main brain, ids", async () => {
  const h = await headers();
  const { actor } = await createActor({ name: "Points Author", kind: "human", role: "member" });
  const P = await project("Points");
  const k = randomUUID();
  const long = "L".repeat(200);
  const note = await saveNote(actor.id, { body: `body one ${k}`, title: long, scope: "project", refId: P.id }, emb);
  const plain = await saveNote(actor.id, { body: `first line ${k}\nsecond`, scope: "project", refId: P.id }, emb);
  const decision = await saveNote(actor.id, { body: `Use X ${k}\nmore`, title: "ignored", kind: "decision", scope: "project", refId: P.id }, emb);
  const rule = await saveNote(actor.id, { body: `Never Y ${k}`, kind: "rule", scope: "project", refId: P.id }, emb);
  const handoff = await saveNote(actor.id, { body: "h", title: "Handoff title", kind: "handoff", scope: "project", refId: P.id }, emb);
  for (const n of [note, plain, decision, rule, handoff]) await upsertSourceDoc("note", n.id, n.body, emb, undefined, P.id);
  await upsertSourceDoc("session", `sess-${k}`, "<x>\nuser: please refactor the parser module\nok", emb, undefined, P.id);
  await upsertSourceDoc("session", `sess-none-${k}`, "ok", emb, undefined, P.id);
  await upsertSourceDoc("repo", `${P.id}:a.ts`, "r", emb, undefined, P.id);
  await upsertSourceDoc("vault", `v-${k}.md`, "v", emb, undefined, P.id);
  const chat = await store.createSession("Chat title", "sonnet", P.id);
  await upsertSourceDoc("chat", store.chatRef(P.id, chat.id), "user: hi\n\nassistant: hello", emb, undefined, P.id);
  const ticket = await createTicket(actor.id, { projectId: P.id, title: "Ticket title" });

  const { status, body } = await get(`/knowledge/map/${P.id}/points`, h);
  expect(status).toBe(200);
  expect(body.total).toBe(11);
  const by = new Map<string, [string, string, string | null, string][]>();
  for (const p of body.points) by.set(p[1], p);
  expect(by.get(note.id)!.slice(0, 3)).toEqual([ "note", note.id, "L".repeat(90) ]);
  expect(by.get(plain.id)![2]).toBe(`first line ${k}`);
  expect(by.get(decision.id)!.slice(0, 3)).toEqual(["decision", decision.id, `Use X ${k}`]);
  expect(by.get(rule.id)![0]).toBe("rule");
  expect(by.get(handoff.id)!.slice(0, 3)).toEqual(["handoff", handoff.id, "Handoff title"]);
  expect(by.get(`sess-${k}`)![2]).toBe("please refactor the parser module");
  expect(by.get(`sess-none-${k}`)![2]).toBeNull();
  expect(by.get(`${P.id}:a.ts`)!.slice(0, 3)).toEqual(["repo", `${P.id}:a.ts`, null]);
  expect(by.get(`v-${k}.md`)![2]).toBeNull();
  expect(by.get(store.chatRef(P.id, chat.id))!.slice(0, 3)).toEqual(["chat", store.chatRef(P.id, chat.id), "Chat title"]);
  expect(by.get(ticket.id)!.slice(0, 3)).toEqual(["ticket", ticket.id, "Ticket title"]);
  const dates = body.points.map((p: string[]) => p[3]);
  expect(dates).toEqual([...dates].sort().reverse());

  await upsertSourceDoc("vault", `main-${k}.md`, "m", emb, undefined, null);
  const main = await get("/knowledge/map/main/points", h);
  expect(main.body.points.some((p: string[]) => p[1] === `main-${k}.md`)).toBe(true);
  expect(main.body.points.some((p: string[]) => p[1] === note.id)).toBe(false);
  expect((await get("/knowledge/map/nope/points", h)).status).toBe(400);
  expect((await get(`/knowledge/map/${P.id}/points`, await headers("viewer"))).status).toBe(403);
});

test("/points is fast for 3,000 notes and 6,000 pieces and cuts at 5,000", async () => {
  const h = await headers();
  const { actor } = await createActor({ name: "Bulk Author", kind: "human", role: "member" });
  const P = await project("Bulk");
  await db.execute(dsql`
    with n as (
      insert into notes (actor_id, body, title, scope, ref_id)
      select ${actor.id}, 'bulk body ' || g, 'Bulk ' || g, 'project', ${P.id} from generate_series(1, 3000) g returning id)
    insert into embeddings (source_kind, source_ref, chunk_index, content, embedding, model, dim, content_hash, project_id)
    select 'note', n.id::text, c, 'piece ' || c, array_fill(0.01::real, array[1024])::vector, 'bulk', 1024, md5(n.id::text || c), ${P.id}
    from n, generate_series(0, 1) c`);
  const t0 = performance.now();
  const { body } = await get(`/knowledge/map/${P.id}/points`, h);
  expect(performance.now() - t0).toBeLessThan(1000);
  expect(body.total).toBe(3000);
  expect(body.points[0][2]).toMatch(/^Bulk /);

  await db.execute(dsql`
    insert into embeddings (source_kind, source_ref, chunk_index, content, embedding, model, dim, content_hash, project_id)
    select 'vault', 'cap-' || g || '.md', 0, 'v', array_fill(0.01::real, array[1024])::vector, 'bulk', 1024, md5('cap' || g), ${P.id}
    from generate_series(1, 2500) g`);
  const cut = (await get(`/knowledge/map/${P.id}/points`, h)).body;
  expect(cut.total).toBe(5500);
  expect(cut.points).toHaveLength(5000);
});

test("entry: decision with reason, domain and the one that replaced it; notes as Markdown", async () => {
  const h = await headers();
  const { actor } = await createActor({ name: "Writer", kind: "human", role: "member" });
  const P = await project("Entry notes");
  const old = await saveNote(actor.id, { body: "Old way\nlong", kind: "decision", rationale: "it was simple", domain: "API", scope: "project", refId: P.id }, emb);
  await upsertSourceDoc("note", old.id, old.body, emb, undefined, P.id);
  await saveNote(actor.id, { body: "New way", kind: "decision", scope: "project", refId: P.id, supersedesId: old.id }, emb);
  const d = await entry(h, "decision", old.id);
  expect(d.status).toBe(200);
  expect(d.body).toMatchObject({
    kind: "decision", ref: old.id, title: "Old way", by: "Writer", origin: "person", projectId: P.id, project: "Entry notes",
    about: { text: "Old way\nlong", reason: "it was simple", domain: "api" }, holds: { pieces: 1 }, use: { found: 0, last: null },
  });
  expect(d.body.about.replaced).toEqual({ date: expect.stringMatching(/^\d{4}-.+Z$/), by: "Writer" });
  expect(d.body.holds.words).toBeGreaterThan(0);
  expect(typeof d.body.until).toBe("string");

  const agent = await saveNote(actor.id, { body: "# Heading\ntext", title: "Agent note", scope: "global", provenance: "agent" }, emb);
  await upsertSourceDoc("note", agent.id, agent.body, emb, undefined, null);
  const n = await entry(h, "note", agent.id);
  expect(n.body).toMatchObject({ title: "Agent note", origin: "agent", project: "Main brain", projectId: null, about: { text: "# Heading\ntext", markdown: true } });
  const ho = await saveNote(actor.id, { body: "handoff text", kind: "handoff", provenance: "auto", scope: "global" }, emb);
  await upsertSourceDoc("note", ho.id, ho.body, emb, undefined, null);
  expect((await entry(h, "handoff", ho.id)).body).toMatchObject({ origin: "session", about: { text: "handoff text", markdown: true } });
  expect((await entry(h, "rule", ho.id)).status).toBe(404); // not a rule
});

test("entry: session, chat, ticket", async () => {
  const h = await headers();
  const { actor } = await createActor({ name: "Owner", kind: "human", role: "member" });
  const P = await project("Entry rest");
  const k = randomUUID();
  const forms: [string, string][] = [
    [`claude-mem#${k}`, "claude-mem"], [`brain/${k}/log.md`, "Antigravity"], [`rollout-2026-01-01T00-00-${k}`, "Codex"], [k, "Claude Code"],
  ];
  for (const [ref] of forms) await upsertSourceDoc("session", ref, "user: please explain the build\n\nassistant: it compiles with tsc", emb, undefined, P.id);
  for (const [ref, program] of forms) {
    const s = await entry(h, "session", ref);
    expect(s.body).toMatchObject({ kind: "session", origin: "session", by: null, project: "Entry rest", about: { program, first: "please explain the build" } });
    expect(s.body.about.last).toContain("it compiles with tsc");
  }

  const chat = await store.createSession("About builds", "sonnet", P.id);
  await store.appendMessage({ sessionId: chat.id, role: "user", body: "How does it build?" });
  await store.appendMessage({ sessionId: chat.id, role: "assistant", body: "With tsc." });
  const ref = store.chatRef(P.id, chat.id);
  await upsertSourceDoc("chat", ref, "user: How does it build?\n\nassistant: With tsc.", emb, undefined, P.id);
  expect((await entry(h, "chat", ref)).body).toMatchObject({
    title: "About builds", about: { model: "sonnet", messages: 2, first: "How does it build?", last: "With tsc.", chatId: chat.id },
  });

  const t = await createTicket(actor.id, { projectId: P.id, title: "A ticket", body: "# Do it\nnow", priority: "high" });
  for (let i = 0; i < 6; i++) await db.insert(comments).values({ ticketId: t.id, authorId: actor.id, body: `c${i}`, createdAt: new Date(Date.now() + i * 1000) });
  await db.insert(forgeRuns).values({ id: randomUUID(), ticketId: t.id, status: "passed", stage: "review", planAgent: "a", workAgent: "b", reviewAgent: "c", startedAt: new Date() });
  const e = await entry(h, "ticket", t.id);
  expect(e.body).toMatchObject({ title: "A ticket", project: "Entry rest", near: [], holds: { pieces: 0 }, about: { priority: "high", text: "# Do it\nnow" } });
  expect(e.body.about.comments.map((c: any) => c.text)).toEqual(["c5", "c4", "c3", "c2", "c1"]);
  expect(e.body.about.comments[0].by).toBe("Owner");
  expect(e.body.about.runs).toMatchObject([{ status: "passed", stage: "review" }]);
});

test("entry: vault and repo give the text of the file or the pieces", async () => {
  const h = await headers();
  const P = await project("Entry files");
  const ref = `${P.id}:src/${randomUUID()}.ts`;
  await upsertSourceDoc("repo", ref, "const a = 1;", emb, undefined, P.id);
  const r = await entry(h, "repo", ref);
  expect(r.body).toMatchObject({ kind: "repo", title: null, project: "Entry files", about: { text: "const a = 1;", markdown: false } });
  const md = `${randomUUID()}.md`;
  await upsertSourceDoc("vault", md, "# vault text", emb, undefined, null);
  const v = await entry(h, "vault", md);
  expect(v.status).toBe(200);
  expect(v.body.about.markdown).toBe(true);
});

test("content in pages of 20", async () => {
  const h = await headers();
  const ref = `pages-${randomUUID()}`;
  const text = Array.from({ length: 45 }, (_, i) => `${i % 2 ? "assistant" : "user"}: piece ${i} ${"word ".repeat(300)}`).join("\n\n");
  await upsertSourceDoc("chat", ref, text, emb, undefined, null);
  const total = (await db.execute(dsql`select count(*)::int as n from embeddings where source_ref = ${ref}`)) as any;
  const n = (total.rows ?? total)[0].n as number;
  expect(n).toBeGreaterThan(40);
  const q = (from: number) => get(`/knowledge/entry/content?kind=chat&ref=${ref}&from=${from}`, h);
  const a = (await q(0)).body;
  expect(a.pieces).toHaveLength(20);
  expect(a.pieces[0]).toMatchObject({ index: 0, role: "user" });
  expect(a.next).toBe(20);
  const b = (await q(20)).body;
  expect(b.next).toBe(40);
  const c = (await q(40)).body;
  expect(c.pieces).toHaveLength(n - 40);
  expect(c.next).toBeNull();
  expect((await q(-1)).status).toBe(400);
  expect((await get("/knowledge/entry/content?kind=chat&ref=nothing-here", h)).status).toBe(404);
});

test("use is counted from the log, 30 days only", async () => {
  const h = await headers();
  const ref = `use-${randomUUID()}.md`;
  await upsertSourceDoc("vault", ref, "used", emb, undefined, null);
  expect((await entry(h, "vault", ref)).body.use).toEqual({ found: 0, last: null });
  const log = (ago: string, hits: object[]) => db.execute(dsql`
    insert into knowledge_query_logs (caller, hit_count, hit_kinds, hits, created_at)
    values ('test', ${hits.length}, '[]'::jsonb, ${JSON.stringify(hits)}::jsonb, now() - ${ago}::interval)`);
  const hit = { kind: "vault", ref, score: 0.9 };
  await log("2 hours", [hit, { ...hit, score: 0.5 }]); // one search, counted once
  await log("3 days", [hit]);
  await log("40 days", [hit]);
  await log("1 day", [{ kind: "vault", ref: "other.md", score: 0.9 }]);
  const u = (await entry(h, "vault", ref)).body.use;
  expect(u.found).toBe(2);
  expect(Date.now() - new Date(u.last).getTime()).toBeLessThan(3 * 3600_000);
});

test("near: the closest of all brains, without itself, with the project's name", async () => {
  const h = await headers();
  const k = randomUUID();
  const A = await project("Near A");
  const B = await project("Near B");
  const base = randomVec();
  const refs = { self: `n-self-${k}.md`, close: `n-close-${k}.md`, far: `n-far-${k}.md`, sess: `n-sess-${k}` };
  await upsertSourceDoc("vault", refs.self, "self", emb, undefined, A.id);
  await upsertSourceDoc("vault", refs.close, "close", emb, undefined, B.id);
  await upsertSourceDoc("vault", refs.far, "far", emb, undefined, B.id);
  await upsertSourceDoc("session", refs.sess, "user: some words in a session", emb, undefined, B.id);
  await place("vault", refs.self, base);
  await place("vault", refs.close, near(base, 0.9));
  await place("vault", refs.far, near(base, 0.2));
  await place("session", refs.sess, near(base, 0.95));
  const e = (await entry(h, "vault", refs.self)).body;
  expect(e.near).toHaveLength(1);
  expect(e.near[0]).toMatchObject({ kind: "vault", ref: refs.close, projectId: B.id, project: "Near B" });
  expect(e.near[0].score).toBeGreaterThan(0.85);
  const s = (await entry(h, "session", refs.sess)).body;
  expect(s.near.map((x: any) => x.ref)).toContain(refs.self);
  expect(s.near.map((x: any) => x.ref)).not.toContain(refs.sess);
});

test("404, 400 and 403", async () => {
  const h = await headers();
  expect((await entry(h, "note", randomUUID())).status).toBe(404);
  expect((await entry(h, "vault", "nowhere.md")).status).toBe(404);
  expect((await entry(h, "ticket", randomUUID())).status).toBe(404);
  expect((await get("/knowledge/entry?kind=bogus&ref=x", h)).status).toBe(400);
  expect((await get("/knowledge/entry?kind=note", h)).status).toBe(400);
  const viewer = await headers("viewer");
  expect((await entry(viewer, "note", randomUUID())).status).toBe(403);
  expect((await get("/knowledge/entry/content?kind=chat&ref=x", viewer)).status).toBe(403);
});

test("a vault or repo ref that is not in the index gives no file from the disk", async () => {
  const h = await headers();
  const dir = mkdtempSync(join(tmpdir(), "entry-"));
  const file = join(dir, "secret.md");
  writeFileSync(file, "TOP-SECRET-TEXT");
  for (const [kind, ref] of [["vault", file], ["vault", "../secret.md"], ["repo", `${randomUUID()}:secret.md`]]) {
    const res = await app.request(`/knowledge/entry?kind=${kind}&ref=${encodeURIComponent(ref)}`, { headers: h });
    expect(res.status).toBe(404);
    expect(await res.text()).not.toContain("TOP-SECRET-TEXT");
  }
});

test("entry, points, sources and sessions: a session with a name shows it; one without keeps the old title", async () => {
  const h = await headers();
  const P = await project("Named sessions");
  const k = randomUUID();
  const named = `named-${k}`, plain = `plain-${k}`;
  for (const ref of [named, plain]) await upsertSourceDoc("session", ref, "user: please explain the build\n\nassistant: it compiles", emb, undefined, P.id);
  await db.insert(sessionNames).values({
    sourceRef: named, title: "Speed up the build", asked: "make the build faster", program: "Codex",
    startedAt: new Date("2020-03-04T10:00:00Z"), endedAt: new Date("2020-03-05T11:00:00Z"), messages: 4, size: 10,
  });

  const e = (await entry(h, "session", named)).body;
  expect(e).toMatchObject({ title: "Speed up the build", date: "2020-03-04T10:00:00.000Z", until: "2020-03-05T11:00:00.000Z", about: { program: "Codex", first: "make the build faster" } });
  const p = (await entry(h, "session", plain)).body;
  expect(p).toMatchObject({ title: "please explain the build", about: { program: "Claude Code", first: "please explain the build" } });

  const points = (await get(`/knowledge/map/${P.id}/points`, h)).body.points as [string, string, string | null, string][];
  expect(points.find((x) => x[1] === named)!.slice(2)).toEqual(["Speed up the build", "2020-03-04T10:00:00.000Z"]);
  expect(points.find((x) => x[1] === plain)![2]).toBe("please explain the build");

  const sources = (await get(`/knowledge/sources?project=${P.id}`, h)).body as { ref: string; title: string | null }[];
  expect(sources.find((s) => s.ref === named)!.title).toBe("Speed up the build");
  const sessions = (await get(`/knowledge/sessions?project=${P.id}`, h)).body as { ref: string; title: string | null }[];
  expect(sessions.find((s) => s.ref === named)!.title).toBe("Speed up the build");
  expect(sessions.find((s) => s.ref === plain)!.title).toBeNull();
});

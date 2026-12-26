import { beforeEach, expect, test } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql as dsql } from "drizzle-orm";
import { upsertSourceDoc } from "../src/services/knowledge.js";
import { createProject, updateProjectRepo } from "../src/services/projects.js";
import { saveNote } from "../src/services/notes.js";
import { createActor } from "../src/services/actors.js";
import { createTicket } from "../src/services/tickets.js";
import { app } from "../src/api/app.js";
import { db } from "../src/db/client.js";
import { FakeEmbedder } from "../src/knowledge/embedder.js";
import { sessionNames } from "../src/db/schema.js";
import { getKnowledgeMap, getPoints, getSharedPairs, resetKnowledgeMapCache } from "../src/services/knowledge-map.js";

const emb = new FakeEmbedder(1024);

const unit = (v: number[]) => { const m = Math.hypot(...v); return v.map((x) => x / m); };
const randomVec = () => unit(Array.from({ length: 1024 }, () => Math.random() - 0.5));
function near(base: number[], cos: number): number[] {
  const other = randomVec();
  const d = other.reduce((s, x, i) => s + x * base[i], 0);
  const orth = unit(other.map((x, i) => x - d * base[i]));
  return base.map((x, i) => cos * x + Math.sqrt(1 - cos * cos) * orth[i]);
}
async function place(ref: string, vec: number[]) {
  await db.execute(dsql`update embeddings set embedding = ${`[${vec.join(",")}]`}::vector where source_ref = ${ref}`);
}
// Five vault documents of a project around one subject.
async function subject(projectId: string, base: number[], tag: string) {
  const refs: string[] = [];
  for (let i = 0; i < 5; i++) {
    const ref = `map-${tag}-${i}.md`;
    await upsertSourceDoc("vault", ref, `${tag} ${i}`, emb, undefined, projectId);
    await place(ref, near(base, 0.95));
    refs.push(ref);
  }
  return refs;
}
const project = (name: string) => createProject({ key: `map-${randomUUID()}`, name });

beforeEach(() => resetKnowledgeMapCache());

test("counts per kind and the main brain", async () => {
  const k = randomUUID();
  const { actor } = await createActor({ name: "Map Author", kind: "human", role: "member" });
  const P = await project(`Counts ${k}`);
  const E = await project(`Empty ${k}`);
  const decision = await saveNote(actor.id, { title: `Decision ${k}`, body: "d", kind: "decision", scope: "project", refId: P.id }, emb);
  const note = await saveNote(actor.id, { title: `Note ${k}`, body: "n", scope: "project", refId: P.id }, emb);
  await upsertSourceDoc("note", decision.id, "d", emb, undefined, P.id);
  await upsertSourceDoc("note", note.id, "n", emb, undefined, P.id);
  await upsertSourceDoc("session", `map-sess-${k}`, "s", emb, undefined, P.id);
  await upsertSourceDoc("repo", `map-repo-${k}`, "r", emb, undefined, P.id);
  await upsertSourceDoc("vault", `map-main-${k}.md`, "v", emb, undefined, null);
  await createTicket(actor.id, { projectId: P.id, title: `Ticket ${k}` });

  const map = await getKnowledgeMap();
  const brain = map.brains.find((b) => b.projectId === P.id)!;
  expect(brain.kinds).toMatchObject({ decision: 1, note: 1, session: 1, repo: 1, ticket: 1, rule: 0, chat: 0 });
  expect(brain.documents).toBe(5);
  expect(map.brains[0]).toMatchObject({ projectId: null, name: "Main brain" });
  expect(map.brains[0].kinds.vault).toBeGreaterThanOrEqual(1);
  expect(map.brains.some((b) => b.projectId === E.id)).toBe(false);
  expect(map.empty).toBeGreaterThanOrEqual(1);
  expect(map.links.find((l) => l.kind === "main" && l.b === P.id)).toMatchObject({ a: "main", strength: 0.2 });

  const headers = { Authorization: `Bearer ${(await createActor({ name: "Map Reader", kind: "human", role: "member" })).apiKey}` };
  const res = await app.request(`/knowledge/map/${P.id}`, { headers });
  expect(res.status).toBe(200);
  const detail = await res.json() as { kinds: { kind: string; count: number; entries: { title: string | null }[] }[] };
  expect(detail.kinds.find((x) => x.kind === "decision")?.entries[0].title).toBe(`Decision ${k}`);
  expect(detail.kinds.find((x) => x.kind === "ticket")).toMatchObject({ count: 1 });
  expect((await app.request("/knowledge/map/main", { headers })).status).toBe(200);
  expect((await app.request("/knowledge/map/nope", { headers })).status).toBe(400);
});

test("a git worktree hangs on its project, not on the main brain", async () => {
  const dir = mkdtempSync(join(tmpdir(), "map-"));
  for (const d of ["main", "copy", "lost"]) mkdirSync(join(dir, d));
  mkdirSync(join(dir, "main", ".git"));
  writeFileSync(join(dir, "copy", ".git"), `gitdir: ${join(dir, "main").replaceAll("\\", "/")}/.git/worktrees/copy\n`);
  writeFileSync(join(dir, "lost", ".git"), "gitdir: /not/registered/.git/worktrees/lost\n");
  const [main, copy, lost] = await Promise.all(["main", "copy", "lost"].map(async (d) => (await updateProjectRepo((await project(d)).id, join(dir, d))).id));
  for (const id of [main, copy, lost]) await upsertSourceDoc("vault", `map-wt-${id}.md`, "w", emb, undefined, id);

  const map = await getKnowledgeMap();
  expect(map.brains.find((b) => b.projectId === copy)?.copyOf).toBe(main);
  const to = (id: string) => map.links.find((l) => l.b === id && l.kind !== "similar");
  expect(to(copy)).toMatchObject({ a: main, kind: "copy" });
  expect(to(main)).toMatchObject({ a: "main", kind: "main" });
  expect(to(lost)).toMatchObject({ a: "main", kind: "main" });
});

test("links two projects about the same subject and not a third", async () => {
  await db.execute(dsql`delete from embeddings where project_id is not null`); // what other files left would count in the comparison
  const A = await project("Shop");
  const B = await project("Store");
  const C = await project("Garden");
  const base = randomVec();
  await subject(A.id, base, `a-${A.id}`);
  await subject(B.id, base, `b-${B.id}`);
  await subject(C.id, randomVec(), `c-${C.id}`);

  const { links } = await getKnowledgeMap();
  const similar = links.filter((l) => l.kind === "similar");
  const has = (x: string, y: string) => similar.some((l) => (l.a === x && l.b === y) || (l.a === y && l.b === x));
  expect(has(A.id, B.id)).toBe(true);
  expect(has(A.id, C.id) || has(B.id, C.id)).toBe(false);
  expect(similar.find((l) => has(A.id, B.id))!.strength).toBeGreaterThan(0.8);
});

test("shared pairs returns the five closest", async () => {
  const A = await project("Left");
  const B = await project("Right");
  const base = randomVec();
  await subject(A.id, base, `l-${A.id}`);
  await subject(B.id, base, `r-${B.id}`);
  const pairs = await getSharedPairs(A.id, B.id);
  expect(pairs).toHaveLength(5);
  expect(pairs[0].score).toBeGreaterThanOrEqual(pairs[4].score);
  expect(pairs[0].a.ref).toContain(`l-${A.id}`);
  expect(pairs[0].b.ref).toContain(`r-${B.id}`);
  expect(JSON.stringify(pairs)).not.toContain("content");

  const headers = { Authorization: `Bearer ${(await createActor({ name: "Map Pairs", kind: "human", role: "member" })).apiKey}` };
  const res = await app.request(`/knowledge/map/shared?a=${A.id}&b=${B.id}`, { headers });
  expect(res.status).toBe(200);
  expect(await res.json()).toHaveLength(5);
  expect((await app.request(`/knowledge/map/shared?a=${A.id}`, { headers })).status).toBe(400);
});

test("answer is cached and a second request waits for the same work", async () => {
  const [first, second] = await Promise.all([getKnowledgeMap(), getKnowledgeMap()]);
  expect(second).toBe(first);
  expect(await getKnowledgeMap()).toBe(first);
  await db.execute(dsql`select 1`);
  resetKnowledgeMapCache();
  expect(await getKnowledgeMap()).not.toBe(first);
});

test("a session point carries its name and start from session_names", async () => {
  const k = randomUUID();
  const P = await project(`Names ${k}`);
  const named = `map-named-${k}`;
  const bare = `map-bare-${k}`;
  await upsertSourceDoc("session", named, "assistant text without a question", emb, undefined, P.id);
  await upsertSourceDoc("session", bare, "plain text of a session", emb, undefined, P.id);
  await db.insert(sessionNames).values({ sourceRef: named, title: "Fix the login redirect", asked: "Why does login redirect twice?", program: "claude-code", startedAt: new Date("2026-03-01T10:00:00Z") });

  const { points } = await getPoints(P.id);
  const a = points.find((p) => p[1] === named)!;
  expect(a[2]).toBe("Fix the login redirect");
  expect(a[3]).toBe("2026-03-01T10:00:00.000Z");
  const b = points.find((p) => p[1] === bare)!;
  expect(b[2]).not.toBe("Fix the login redirect");
});

test("user without rights gets forbidden", async () => {
  const { apiKey } = await createActor({ name: "Map Viewer", kind: "human", role: "viewer" });
  const headers = { Authorization: `Bearer ${apiKey}` };
  for (const path of ["/knowledge/map", "/knowledge/map/main", `/knowledge/map/shared?a=main&b=${randomUUID()}`]) {
    expect((await app.request(path, { headers })).status).toBe(403);
  }
});

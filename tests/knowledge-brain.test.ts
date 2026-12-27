import { beforeEach, expect, test, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { sql as dsql } from "drizzle-orm";
import { app } from "../src/api/app.js";
import { db } from "../src/db/client.js";
import { knowledgeQueryLogs, sessionNames } from "../src/db/schema.js";
import { FakeEmbedder } from "../src/knowledge/embedder.js";
import { createActor } from "../src/services/actors.js";
import { getTopics, resetBrainCache } from "../src/services/knowledge-brain.js";
import { MIN_SCORE, upsertSourceDoc } from "../src/services/knowledge.js";
import { resetKnowledgeMapCache } from "../src/services/knowledge-map.js";
import { saveNote } from "../src/services/notes.js";
import { createProject } from "../src/services/projects.js";
import { setOverride, clearOverride } from "../src/services/settings.js";

const emb = new FakeEmbedder(1024);
const unit = (v: number[]) => { const m = Math.hypot(...v); return v.map((x) => x / m); };
const randomVec = () => unit(Array.from({ length: 1024 }, () => Math.random() - 0.5));
function near(base: number[], cos: number): number[] {
  const other = randomVec();
  const d = other.reduce((s, x, i) => s + x * base[i], 0);
  const orth = unit(other.map((x, i) => x - d * base[i]));
  return base.map((x, i) => cos * x + Math.sqrt(1 - cos * cos) * orth[i]);
}
function ortho(bases: number[][]): number[] {
  let v = randomVec();
  for (const b of bases) {
    const d = v.reduce((s, x, i) => s + x * b[i], 0);
    v = v.map((x, i) => x - d * b[i]);
  }
  return unit(v);
}
async function place(ref: string, vec: number[]) {
  await db.execute(dsql`update embeddings set embedding = ${`[${vec.join(",")}]`}::vector where source_ref = ${ref}`);
}
const project = (name: string) => createProject({ key: `br-${randomUUID()}`, name });
const bearer = (apiKey: string) => ({ Authorization: `Bearer ${apiKey}` });

async function memberHeaders() {
  const { actor, apiKey } = await createActor({ name: "Brain Member", kind: "human", role: "member" });
  return { actor, headers: bearer(apiKey) };
}

beforeEach(() => {
  resetBrainCache();
  resetKnowledgeMapCache();
  clearOverride("knowledge.logQueryText");
});

test("decisions section lists replaced decisions newest first", async () => {
  const { actor, headers } = await memberHeaders();
  const P = await project("Decisions");
  const old = await saveNote(actor.id, {
    body: "Use REST everywhere", rationale: "Simple", kind: "decision", domain: "api", scope: "project", refId: P.id,
  }, emb);
  const newer = await saveNote(actor.id, {
    body: "Use JSON RPC", rationale: "Typed", kind: "decision", domain: "api", scope: "project", refId: P.id, supersedesId: old.id,
  }, emb);
  await saveNote(actor.id, {
    body: "Always paginate", rationale: "Safety", kind: "rule", domain: "db", scope: "project", refId: P.id,
  }, emb);

  const res = await app.request(`/knowledge/brain/${P.id}/decisions`, { headers });
  expect(res.status).toBe(200);
  const body = await res.json() as {
    total: number; domains: string[];
    items: { ref: string; kind: string; text: string; reason: string | null; by: string; domain: string | null; replaced: { date: string } | null }[];
  };
  expect(body.total).toBe(3);
  expect(body.domains).toEqual(["api", "db"]);
  expect(body.items[0].kind).toBe("rule");
  expect(body.items[1]).toMatchObject({ ref: newer.id, text: "Use JSON RPC", reason: "Typed", by: "Brain Member", domain: "api", replaced: null });
  expect(body.items[2]).toMatchObject({ ref: old.id, text: "Use REST everywhere", domain: "api" });
  expect(body.items[2].replaced?.date).toBeTruthy();

  const filtered = await (await app.request(`/knowledge/brain/${P.id}/decisions?domain=api`, { headers })).json() as typeof body;
  expect(filtered.total).toBe(2);
  expect(filtered.items.every((i) => i.domain === "api")).toBe(true);

  for (let i = 0; i < 20; i++) {
    await saveNote(actor.id, { body: `Rule ${i}`, kind: "rule", domain: "bulk", scope: "project", refId: P.id }, emb);
  }
  const page1 = await (await app.request(`/knowledge/brain/${P.id}/decisions?offset=0`, { headers })).json() as typeof body;
  const page2 = await (await app.request(`/knowledge/brain/${P.id}/decisions?offset=20`, { headers })).json() as typeof body;
  expect(page1.total).toBe(23);
  expect(page1.items).toHaveLength(20);
  expect(page2.items).toHaveLength(3);
});

test("head counts documents, new in 30 days, last used, and main brain", async () => {
  const { actor, headers } = await memberHeaders();
  const P = await project("Head");
  const n1 = await saveNote(actor.id, { body: "Fresh note", scope: "project", refId: P.id }, emb);
  await upsertSourceDoc("note", n1.id, "Fresh note", emb, undefined, P.id);
  const oldRef = `head-old-${randomUUID()}.md`;
  await upsertSourceDoc("vault", oldRef, "Old doc", emb, undefined, P.id);
  await db.execute(dsql`update embeddings set created_at = now() - interval '45 days' where source_ref = ${oldRef}`);
  await db.insert(knowledgeQueryLogs).values({
    caller: "agent", projectId: P.id, hitCount: 1, hitKinds: ["note"], topScore: 700000, hits: [{ kind: "note", ref: n1.id, score: 0.7 }],
  });

  const head = await (await app.request(`/knowledge/brain/${P.id}/head`, { headers })).json() as {
    name: string; documents: number; newLast30: number; lastUsed: string | null;
  };
  expect(head.name).toBe("Head");
  expect(head.documents).toBe(2);
  expect(head.newLast30).toBe(1);
  expect(head.lastUsed).toBeTruthy();

  const mainRef = `main-doc-${randomUUID()}.md`;
  await upsertSourceDoc("vault", mainRef, "Global doc", emb, undefined, null);
  const mainHead = await (await app.request("/knowledge/brain/main/head", { headers })).json() as typeof head;
  expect(mainHead.name).toBe("Main brain");
  expect(mainHead.documents).toBeGreaterThanOrEqual(1);
});

test("topics needs 12 docs, clusters 3 subjects into 3 stable groups", async () => {
  const { headers } = await memberHeaders();
  const small = await project("Small");
  for (let i = 0; i < 5; i++) await upsertSourceDoc("vault", `sm-${small.id}-${i}.md`, `doc ${i}`, emb, undefined, small.id);
  const tooSmall = await (await app.request(`/knowledge/brain/${small.id}/topics`, { headers })).json() as { tooLittle: boolean; count: number };
  expect(tooSmall).toEqual({ tooLittle: true, count: 5 });

  const P = await project("Topics");
  const a = randomVec();
  const b = ortho([a]);
  const c = ortho([a, b]);
  const tags = [["billing", a], ["search", b], ["deploy", c]] as const;
  for (const [tag, vec] of tags) {
    for (let i = 0; i < 5; i++) {
      const ref = `${tag}-${P.id}-${i}.md`;
      await upsertSourceDoc("vault", ref, `${tag} doc ${i}`, emb, undefined, P.id);
      await place(ref, near(vec, 0.99));
    }
  }
  const first = await (await app.request(`/knowledge/brain/${P.id}/topics`, { headers })).json() as {
    tooLittle: false; total: number; groups: { name: string; count: number; typical: { ref: string }[]; members: { ref: string }[] }[];
  };
  expect(first.tooLittle).toBe(false);
  expect(first.total).toBe(15);
  expect(first.groups).toHaveLength(3);
  expect(first.groups.map((g) => g.count)).toEqual([5, 5, 5]);
  expect(first.groups[0].typical).toHaveLength(3);

  const second = await (await app.request(`/knowledge/brain/${P.id}/topics`, { headers })).json() as typeof first;
  expect(second).toEqual(first);

  resetBrainCache();
  const rebuilt = await (await app.request(`/knowledge/brain/${P.id}/topics`, { headers })).json() as typeof first;
  expect(rebuilt.groups.map((g) => g.name)).toEqual(first.groups.map((g) => g.name));
});

test("use section reports top hits and never found entries oldest first", async () => {
  const { headers } = await memberHeaders();
  const P = await project("Use");
  const refs: string[] = [];
  for (let i = 0; i < 12; i++) {
    const ref = `use-${P.id}-${String(i).padStart(2, "0")}.md`;
    await upsertSourceDoc("vault", ref, `Use ${i}`, emb, undefined, P.id);
    await db.execute(dsql`update embeddings set created_at = now() - interval '${dsql.raw(String(100 - i))} days' where source_ref = ${ref}`);
    refs.push(ref);
  }
  // Hits for refs[0..10] with varying counts so refs[11] is never found.
  for (let i = 0; i < 11; i++) {
    for (let c = 0; c <= i; c++) {
      await db.insert(knowledgeQueryLogs).values({
        caller: "mcp", projectId: P.id, hitCount: 1, hitKinds: ["vault"], topScore: 800000,
        hits: [{ kind: "vault", ref: refs[i], score: 0.8 }],
      });
    }
  }
  const use = await (await app.request(`/knowledge/brain/${P.id}/use`, { headers })).json() as {
    since: string | null; top: { ref: string; count: number }[]; neverCount: number; never: { ref: string }[];
  };
  expect(use.since).toBeTruthy();
  expect(use.top).toHaveLength(10);
  expect(use.top[0]).toMatchObject({ ref: refs[10], count: 11 });
  expect(use.neverCount).toBe(1);
  expect(use.never[0].ref).toBe(refs[11]);
});

test("gaps section handles logQueryText off and on with weak score threshold", async () => {
  const { headers } = await memberHeaders();
  const P = await project("Gaps");
  const weakScore = Math.round(MIN_SCORE * 1e6) - 1000;
  const strongScore = Math.round(MIN_SCORE * 1e6) + 50000;
  await db.insert(knowledgeQueryLogs).values([
    { caller: "alice", projectId: P.id, hitCount: 0, hitKinds: [], topScore: null, queryText: "How do we deploy?" },
    { caller: "bob", projectId: P.id, hitCount: 1, hitKinds: ["note"], topScore: weakScore, queryText: "deploy" },
    { caller: "carol", projectId: P.id, hitCount: 1, hitKinds: ["note"], topScore: strongScore, queryText: "working query" },
    { caller: "dave", projectId: P.id, hitCount: 0, hitKinds: [], topScore: null, queryText: null },
  ]);

  setOverride("knowledge.logQueryText", "false");
  const off = await (await app.request(`/knowledge/brain/${P.id}/gaps`, { headers })).json() as {
    logText: false; count: number; last: string | null;
  };
  expect(off.logText).toBe(false);
  expect(off.count).toBe(3);
  expect(off.last).toBeTruthy();

  setOverride("knowledge.logQueryText", "true");
  const on = await (await app.request(`/knowledge/brain/${P.id}/gaps`, { headers })).json() as {
    logText: true; count: number; items: { text: string; words: string[]; count: number; callers: string[] }[];
  };
  expect(on.logText).toBe(true);
  expect(on.count).toBe(3);
  expect(on.items).toHaveLength(1);
  expect(on.items[0].words).toEqual(["deploy"]);
  expect(on.items[0].count).toBe(2);
  expect(on.items[0].callers).toEqual(["alice", "bob"]);
});

test("growth, connections and origin sections return expected shapes", async () => {
  const { headers } = await memberHeaders();
  await db.execute(dsql`delete from embeddings where project_id is not null`);
  const A = await project("Alpha");
  const B = await project("Beta");
  const C = await project("Gamma");
  const base = randomVec();
  const other = ortho([base]);
  for (let i = 0; i < 5; i++) {
    const refA = `conn-a-${A.id}-${i}.md`;
    const refB = `conn-b-${B.id}-${i}.md`;
    const refC = `conn-c-${C.id}-${i}.md`;
    await upsertSourceDoc("vault", refA, `a ${i}`, emb, undefined, A.id);
    await upsertSourceDoc("vault", refB, `b ${i}`, emb, undefined, B.id);
    await upsertSourceDoc("vault", refC, `c ${i}`, emb, undefined, C.id);
    await place(refA, near(base, 0.95));
    await place(refB, near(base, 0.95));
    await place(refC, near(other, 0.95));
  }
  const staleRef = `rollout-2026-09-01T10-00-00-${randomUUID()}`;
  await upsertSourceDoc("session", staleRef, "old codex session", emb, undefined, A.id);
  await db.execute(dsql`update embeddings set created_at = now() - interval '60 days' where source_ref = ${staleRef}`);

  const growth = await (await app.request(`/knowledge/brain/${A.id}/growth`, { headers })).json() as {
    weeks: { week: string; count: number }[]; busiest: { week: string; count: number } | null;
  };
  expect(growth.weeks).toHaveLength(26);
  expect(growth.busiest?.count).toBeGreaterThanOrEqual(5);

  const conn = await (await app.request(`/knowledge/brain/${A.id}/connections`, { headers })).json() as {
    items: { other: string; name: string; percent: number }[];
  };
  expect(conn.items.some((c) => c.other === B.id && c.percent > 80)).toBe(true);

  const origin = await (await app.request(`/knowledge/brain/${A.id}/origin`, { headers })).json() as {
    kinds: { kind: string; count: number }[];
    sources: { source: string; count: number; stale: boolean; since: string | null }[];
  };
  expect(origin.kinds.find((k) => k.kind === "vault")?.count).toBe(5);
  expect(origin.kinds.find((k) => k.kind === "session")?.count).toBe(1);
  expect(origin.sources.find((s) => s.source === "Codex sessions")).toMatchObject({ count: 1, stale: true });
  expect(origin.sources.find((s) => s.source === "Codex sessions")?.since).toBeTruthy();
});

test("permissions match /knowledge/sources and log-query-text is admin only", async () => {
  const viewer = await createActor({ name: "Viewer", kind: "human", role: "viewer" });
  const member = await createActor({ name: "Member", kind: "human", role: "member" });
  const admin = await createActor({ name: "Admin", kind: "human", role: "admin" });
  for (const s of ["head", "decisions", "topics", "use", "gaps", "growth", "connections", "origin"]) {
    expect((await app.request(`/knowledge/brain/main/${s}`, { headers: bearer(viewer.apiKey) })).status).toBe(403);
  }
  expect((await app.request("/knowledge/brain/nope/head", { headers: bearer(member.apiKey) })).status).toBe(400);
  expect((await app.request("/knowledge/brain/log-query-text", {
    method: "POST", headers: { ...bearer(member.apiKey), "Content-Type": "application/json" }, body: JSON.stringify({ on: true }),
  })).status).toBe(403);
  expect((await app.request("/knowledge/brain/log-query-text", {
    method: "POST", headers: { ...bearer(admin.apiKey), "Content-Type": "application/json" }, body: JSON.stringify({}),
  })).status).toBe(400);
  expect((await app.request("/knowledge/brain/log-query-text", {
    method: "POST", headers: { ...bearer(admin.apiKey), "Content-Type": "application/json" }, body: JSON.stringify({ on: "true" }),
  })).status).toBe(400);
  expect((await app.request("/knowledge/brain/log-query-text", {
    method: "POST", headers: { ...bearer(admin.apiKey), "Content-Type": "application/json" }, body: JSON.stringify({ on: 1 }),
  })).status).toBe(400);
  const ok = await app.request("/knowledge/brain/log-query-text", {
    method: "POST", headers: { ...bearer(admin.apiKey), "Content-Type": "application/json" }, body: JSON.stringify({ on: true }),
  });
  expect(ok.status).toBe(200);
  expect(await ok.json()).toEqual({ logQueryText: true });
  await app.request("/knowledge/brain/log-query-text", {
    method: "POST", headers: { ...bearer(admin.apiKey), "Content-Type": "application/json" }, body: JSON.stringify({ on: false }),
  });
});

test("session_names supplies title in use and program in origin, with programOf fallback", async () => {
  const { headers } = await memberHeaders();
  const P = await project("SessionNames");
  const namedRef = `rollout-2026-12-01T10-00-00-${randomUUID()}`;
  const bareRef = `rollout-2026-12-02T10-00-00-${randomUUID()}`;
  const goneRef = `rollout-2026-12-03T10-00-00-${randomUUID()}`;
  await upsertSourceDoc("session", namedRef, "user: raw fallback text one two three", emb, undefined, P.id);
  await upsertSourceDoc("session", bareRef, "user: bare fallback text one two three", emb, undefined, P.id);
  await upsertSourceDoc("session", goneRef, "user: gone fallback text one two three", emb, undefined, P.id);
  await db.insert(sessionNames).values([
    { sourceRef: namedRef, title: "Named session title", asked: "Asked question", program: "CustomTool" },
    { sourceRef: goneRef, title: null, asked: null, program: "IgnoredTool" },
  ]);
  await db.insert(knowledgeQueryLogs).values({
    caller: "agent", projectId: P.id, hitCount: 1, hitKinds: ["session"], topScore: 800000,
    hits: [{ kind: "session", ref: namedRef, score: 0.8 }],
  });

  const use = await (await app.request(`/knowledge/brain/${P.id}/use`, { headers })).json() as {
    top: { kind: string; ref: string; title: string | null }[];
    never: { kind: string; ref: string; title: string | null }[];
  };
  expect(use.top.find((x) => x.ref === namedRef)?.title).toBe("Named session title");
  expect(use.never.find((x) => x.ref === goneRef)?.title).toBe("gone fallback text one two three");

  const origin = await (await app.request(`/knowledge/brain/${P.id}/origin`, { headers })).json() as {
    sources: { source: string; count: number }[];
  };
  expect(origin.sources.find((s) => s.source === "CustomTool sessions")?.count).toBe(1);
  expect(origin.sources.find((s) => s.source === "Codex sessions")?.count).toBe(2);
  expect(origin.sources.find((s) => s.source === "IgnoredTool sessions")).toBeUndefined();
});

test("topics queries the most frequent dim only and does not stop early on mixed dims", async () => {
  const { headers } = await memberHeaders();
  const P = await project("MixedDims");
  const base = randomVec();
  const vStr = `[${base.join(",")}]`;
  // 260 rows of the space 2048 (older; the stored vector has 1024 numbers) and 200 of the space 512 (newer): page 0 would mix both without the filter.
  await db.execute(dsql`
    insert into embeddings (source_kind, source_ref, chunk_index, content, embedding, model, dim, content_hash, project_id, created_at)
    select 'vault'::source_kind, ${`md-1024-${P.id}-`} || g || '.md', 0, 'doc ' || g, ${vStr}::vector, 'fake', 2048, 'h' || g, ${P.id}::uuid,
      now() - make_interval(mins => 1000 + g)
    from generate_series(1, 260) g`);
  await db.execute(dsql`
    insert into embeddings (source_kind, source_ref, chunk_index, content, embedding, model, dim, content_hash, project_id, created_at)
    select 'vault'::source_kind, ${`md-512-${P.id}-`} || g || '.md', 0, 'old ' || g, ${vStr}::vector, 'fake', 512, 'o' || g, ${P.id}::uuid,
      now() - make_interval(mins => g)
    from generate_series(1, 200) g`);

  const res = await (await app.request(`/knowledge/brain/${P.id}/topics`, { headers })).json() as {
    tooLittle: false; total: number; groups: { count: number }[];
  };
  expect(res.tooLittle).toBe(false);
  expect(res.total).toBe(260);
});

test("topics with 1000 documents keeps event loop responsive and deduplicates concurrent requests", async () => {
  const P = await project("LargeTopics");
  // Deterministic LCG vectors (1000 distinct 1024-dim unit vectors) so k-means runs multiple full rounds with k = 12.
  let seed = 42;
  const next = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 0x100000000 - 0.5; };
  const makeVec = () => unit(Array.from({ length: 1024 }, next));
  const batchSize = 50;
  for (let start = 0; start < 1000; start += batchSize) {
    const vals = Array.from({ length: batchSize }, (_, j) => {
      const idx = start + j + 1;
      const v = makeVec().map((x) => x.toFixed(4)).join(",");
      return dsql`('vault'::source_kind, ${`lg-${P.id}-${String(idx).padStart(4, "0")}.md`}, 0, ${`doc ${idx}`}, ${`[${v}]`}::vector, 'fake', 1024, ${`lh${idx}`}, ${P.id}::uuid, now() - make_interval(secs => ${idx}::int))`;
    });
    await db.execute(dsql`
      insert into embeddings (source_kind, source_ref, chunk_index, content, embedding, model, dim, content_hash, project_id, created_at)
      values ${dsql.join(vals, dsql`, `)}`);
  }

  const spy = vi.spyOn(db, "execute");
  let maxLate = 0;
  let last = performance.now();
  const started = last;
  const timer = setInterval(() => {
    const now = performance.now();
    const late = now - last - 10;
    if (late > maxLate) maxLate = late;
    last = now;
  }, 10);

  let first: Awaited<ReturnType<typeof getTopics>>;
  let second: Awaited<ReturnType<typeof getTopics>>;
  try {
    [first, second] = await Promise.all([getTopics(P.id), getTopics(P.id)]);
  } finally {
    clearInterval(timer);
  }
  const total = performance.now() - started;
  const execCalls = spy.mock.calls.length;
  spy.mockRestore();

  expect(first).toEqual(second);
  expect(first.tooLittle).toBe(false);
  if (!first.tooLittle) {
    expect(first.total).toBe(1000);
    expect(first.groups).toHaveLength(12);
    expect(first.groups.reduce((s, g) => s + g.count, 0)).toBe(1000);
  }
  // Concurrent call awaited the same inflight work (single loadTopicVectors pass of 4 pages + 1 dim + count queries).
  expect(execCalls).toBeLessThanOrEqual(15);
  // Done in one piece, nearly the whole time would be late; on a busy machine both grow.
  expect(maxLate).toBeLessThanOrEqual(Math.max(100, total / 3));

  resetBrainCache();
  const rebuilt = await getTopics(P.id);
  expect(rebuilt).toEqual(first);
}, 30_000);

test("a topic is called by the words that many of its notes have and few others", async () => {
  const { headers } = await memberHeaders();
  const { actor } = await createActor({ name: `Topic Author ${randomUUID()}`, kind: "human", role: "member" });
  const P = await project("TopicNames");
  const a = randomVec();
  const sets = [[a, "The invoice picker keeps the keyboard focus"], [ortho([a]), "The backup server copies the database at night"]] as const;
  for (const [vec, text] of sets) {
    for (let i = 0; i < 7; i++) {
      const n = await saveNote(actor.id, { body: `${text}, change number ${i} with 4f2a9c11`, scope: "project", refId: P.id }, emb);
      await upsertSourceDoc("note", n.id, n.body, emb, undefined, P.id);
      await place(n.id, near(vec, 0.99));
    }
  }
  const { groups } = await (await app.request(`/knowledge/brain/${P.id}/topics`, { headers })).json() as { groups: { name: string; count: number }[] };
  const real = groups.filter((g) => g.count > 3); // a third group of one or two is called by its document
  expect(real).toHaveLength(2);
  for (const g of real) {
    const words = g.name.split(", ");
    expect(words).toHaveLength(3);
    const from = words.some((w) => ["invoice", "picker", "keeps", "keyboard", "focus"].includes(w)) ? sets[0][1] : sets[1][1];
    for (const w of words) expect(from.toLowerCase()).toContain(w);
  }
});

test("a global entry found by a project search is not never found", async () => {
  const { headers } = await memberHeaders();
  const P = await project("MainUse");
  const gRef = `global-hit-${randomUUID()}.md`;
  await upsertSourceDoc("vault", gRef, "Global shared fact", emb, undefined, null);
  // Fifty times: other tests fill the same list of the most used.
  await db.insert(knowledgeQueryLogs).values(Array.from({ length: 50 }, () => ({
    caller: "agent", projectId: P.id, hitCount: 1, hitKinds: ["vault"], topScore: 850000,
    hits: [{ kind: "vault", ref: gRef, score: 0.85 }],
  })));

  const mainUse = await (await app.request("/knowledge/brain/main/use", { headers })).json() as {
    top: { ref: string; count: number }[]; never: { ref: string }[];
  };
  expect(mainUse.never.some((e) => e.ref === gRef)).toBe(false);
  expect(mainUse.top.some((e) => e.ref === gRef)).toBe(true);
});

test("top list of a project holds only its own entries", async () => {
  const { headers } = await memberHeaders();
  const P = await project("ProjUseOwn");
  const gRef = `global-in-proj-${randomUUID()}.md`;
  const pRef = `proj-own-${randomUUID()}.md`;
  await upsertSourceDoc("vault", gRef, "Global doc", emb, undefined, null);
  await upsertSourceDoc("vault", pRef, "Project doc", emb, undefined, P.id);
  await db.insert(knowledgeQueryLogs).values({
    caller: "agent", projectId: P.id, hitCount: 2, hitKinds: ["vault"], topScore: 900000,
    hits: [{ kind: "vault", ref: gRef, score: 0.9 }, { kind: "vault", ref: pRef, score: 0.8 }],
  });

  const projUse = await (await app.request(`/knowledge/brain/${P.id}/use`, { headers })).json() as {
    top: { ref: string }[];
  };
  expect(projUse.top.map((e) => e.ref)).toEqual([pRef]);
});

import { expect, test } from "vitest";
import { createActor } from "../src/services/actors.js";
import { app } from "../src/api/app.js";
import { randomUUID } from "node:crypto";
import { db } from "../src/db/client.js";
import { knowledgeQueryLogs } from "../src/db/schema.js";
import { saveNote } from "../src/services/notes.js";
import { createProject } from "../src/services/projects.js";

process.env.EMBED_PROVIDER = "fake";

test("REST: save a note then retrieve it via /knowledge", async () => {
  const { apiKey } = await createActor({ name: "kapi", kind: "human" });
  const h = { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };

  const unauth = await app.request("/notes", { method: "POST", body: "{}" });
  expect(unauth.status).toBe(401);

  // FakeEmbedder has no semantic ranking (hash-seeded vectors), and the embeddings
  // table is shared across test runs, so the body must be unique per run: querying
  // with that exact text guarantees a distance-0 top hit instead of relying on
  // semantic similarity between differently-phrased query and note text.
  const uniq = `run-${Date.now()}-${Math.round(performance.now() * 1000)}`;
  const body = `deploy runbook lives in confluence ${uniq}`;

  const created = await app.request("/notes", {
    method: "POST", headers: h,
    body: JSON.stringify({ body, scope: "global" }),
  });
  expect(created.status).toBe(201);

  // Membership, not rank — and retry once: hnsw recall for a just-inserted row
  // is transiently unreliable while parallel test files hammer inserts. A
  // permanent miss (both attempts) is a real bug and should fail loudly.
  const search = async () => {
    const res = await app.request(`/knowledge?q=${encodeURIComponent(body)}&limit=20`, { headers: h });
    expect(res.status).toBe(200);
    const hits = await res.json();
    expect(Array.isArray(hits)).toBe(true);
    return hits.some((x: { content: string }) => x.content.includes(uniq));
  };
  let found = await search();
  if (!found) {
    await new Promise((r) => setTimeout(r, 750));
    found = await search();
  }
  expect(found).toBe(true);
});

test("REST: retrieve knowledge source via /knowledge/source", async () => {
  const { apiKey } = await createActor({ name: "ksource", kind: "human" });
  const h = { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };

  const uniq = `source-${Date.now()}-${Math.round(performance.now() * 1000)}`;
  const body = `test source content ${uniq}`;

  const created = await app.request("/notes", {
    method: "POST", headers: h,
    body: JSON.stringify({ body, scope: "global" }),
  });
  const note = await created.json();
  console.log("NOTE:", note);

  const res = await app.request(`/knowledge/source?kind=note&ref=${note.id}`, { headers: h });
  if (res.status !== 200) {
    console.log("ERR:", await res.text());
  }
  expect(res.status).toBe(200);
  const data = await res.json();
  expect(data.text).toBe(body);
});

test("REST: /knowledge/searches lists searches with their sources", async () => {
  const { actor, apiKey } = await createActor({ name: "ksearches", kind: "human" });
  const h = { Authorization: `Bearer ${apiKey}` };
  const project = await createProject({ key: `ks-${randomUUID()}`, name: "Searches" });
  const note = await saveNote(actor.id, { body: `${"n".repeat(100)} ${randomUUID()}`, scope: "global" });
  const runId = randomUUID();
  await db.insert(knowledgeQueryLogs).values([
    { caller: "t-old", projectId: project.id, runId, hitCount: 1, hitKinds: ["vault"], createdAt: new Date(Date.now() - 1000) },
    { caller: "t-hit", projectId: project.id, runId, hitCount: 2, hitKinds: ["note", "vault"], topScore: 500000,
      hits: [{ kind: "note", ref: note.id, score: 0.5 }, { kind: "vault", ref: "a.md", score: 0.4 }] },
    { caller: "t-none", projectId: project.id, hitCount: 0, hitKinds: [], hits: [] },
  ]);
  const get = async (query: string) => {
    const res = await app.request(`/knowledge/searches?${query}`, { headers: h });
    expect(res.status).toBe(200);
    return res.json();
  };

  const run = await get(`run=${runId}`);
  expect(run.map((r: any) => r.caller)).toEqual(["t-hit", "t-old"]);
  expect(run[0]).toMatchObject({ projectId: project.id, projectName: "Searches", runId, hitCount: 2, topScore: 0.5 });
  expect(run[0].hits).toEqual([
    { kind: "note", ref: note.id, score: 0.5, title: "n".repeat(80) },
    { kind: "vault", ref: "a.md", score: 0.4 },
  ]);
  expect(run[1]).toMatchObject({ topScore: null, hits: null });

  expect((await get(`project=${project.id}`)).map((r: any) => r.caller).sort()).toEqual(["t-hit", "t-none", "t-old"]);
  expect((await get(`project=${project.id}&noHits=1`)).map((r: any) => r.caller)).toEqual(["t-none"]);

  expect((await app.request("/knowledge/searches?run=nope", { headers: h })).status).toBe(400);
  expect((await app.request("/knowledge/searches?project=nope", { headers: h })).status).toBe(400);
  const viewer = await createActor({ name: "kviewer", kind: "human", role: "viewer" });
  expect((await app.request("/knowledge/searches", { headers: { Authorization: `Bearer ${viewer.apiKey}` } })).status).toBe(403);
});

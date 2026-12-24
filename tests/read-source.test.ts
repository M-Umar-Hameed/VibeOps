import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { expect, test, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { db } from "../src/db/client.js";
import { projects } from "../src/db/schema.js";
import { buildServer } from "../src/mcp/server.js";
import { createActor } from "../src/services/actors.js";
import { createProject } from "../src/services/projects.js";
import { indexRepoDocs, searchKnowledge } from "../src/services/knowledge.js";
import { saveNote } from "../src/services/notes.js";
import { startJob } from "../src/services/jobs.js";
import { reindexRepoDocs } from "../src/services/reindex.js";

vi.stubEnv("EMBED_PROVIDER", "fake");
const word = () => `zq${randomUUID().slice(0, 8)}`;

async function agent() {
  const { actor, apiKey } = await createActor({ name: `src-${randomUUID()}`, kind: "agent" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0.0.0" });
  await Promise.all([(await buildServer(apiKey)).connect(b), client.connect(a)]);
  const read = async (kind: string, ref: string) => {
    const res = await client.callTool({ name: "read_source", arguments: { kind, ref } });
    return { error: !!res.isError, text: (res.content as { text: string }[])[0].text };
  };
  return { actor, read };
}

test("a hit of a long note says which part it is, and read_source gives the whole text", async () => {
  const { actor, read } = await agent();
  const long = word(), short = word();
  const body = Array.from({ length: 12 }, (_, i) => `## Section ${i}\n\n${i === 7 ? long : "filler"} ${"text ".repeat(150)}`).join("\n\n");
  const note = await saveNote(actor.id, { body, scope: "global" });
  await saveNote(actor.id, { body: `short ${short}`, scope: "global" });
  const hit = (await searchKnowledge(long, {})).find((h) => h.sourceRef === note.id);
  expect(hit?.part).toMatch(/^([2-9]|1\d) of \d+$/);
  expect((await searchKnowledge(short, {})).find((h) => h.content.includes(short))).not.toHaveProperty("part");

  const whole = await read("note", note.id);
  expect(whole.error).toBe(false);
  expect(whole.text).toContain('<UNTRUSTED label="knowledge">');
  expect(whole.text).toContain("## Section 0");
  expect(whole.text).toContain("## Section 11");
  for (const kind of ["note", "repo", "vault", "session", "chat"]) {
    const gone = await read(kind, randomUUID());
    expect([kind, gone.error]).toEqual([kind, true]);
    expect(gone.text).toContain("not found");
  }
});

test("read_source cuts a very long text and says so", async () => {
  const { actor, read } = await agent();
  const note = await saveNote(actor.id, { body: "a", scope: "global" });
  const spy = vi.spyOn(await import("../src/services/knowledge.js"), "getKnowledgeSource").mockResolvedValueOnce("x".repeat(100_001));
  const { text } = await read("note", note.id);
  expect(text).toContain("x".repeat(100_000));
  expect(text).not.toContain("x".repeat(100_001));
  expect(text).toContain("cut after 100000 characters");
  spy.mockRestore();
});

test("the job reads a changed document of an indexed repository again, but not while a run is active", async () => {
  const root = mkdtempSync(join(tmpdir(), "reread-"));
  mkdirSync(join(root, "docs"));
  const file = join(root, "docs", "a.md");
  const project = await createProject({ key: `rr-${randomUUID()}`, name: "Reread" });
  await db.update(projects).set({ repoPath: root }).where(eq(projects.id, project.id));
  const found = async (w: string) => (await searchKnowledge(w, { projectId: project.id })).some((h) => h.content.includes(w));
  try {
    const first = word(), second = word();
    writeFileSync(file, `about ${first}`);
    expect(await reindexRepoDocs(() => false)).toBe(true);
    expect(await found(first)).toBe(false); // never indexed: the folder is not read unasked
    await indexRepoDocs(project.id);
    expect(await found(first)).toBe(true);
    writeFileSync(file, `about ${second}`);
    expect(await reindexRepoDocs(() => true)).toBe(false);
    expect(await found(second)).toBe(false);
    await reindexRepoDocs(() => false);
    expect(await found(second)).toBe(true);
  } finally {
    await db.update(projects).set({ repoPath: null }).where(eq(projects.id, project.id));
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

test("the re-read waits for a running Index docs job of the project and starts no second one", async () => {
  const root = mkdtempSync(join(tmpdir(), "reread-"));
  mkdirSync(join(root, "docs"));
  const file = join(root, "docs", "a.md");
  const project = await createProject({ key: `rj-${randomUUID()}`, name: "Reread job" });
  await db.update(projects).set({ repoPath: root }).where(eq(projects.id, project.id));
  try {
    writeFileSync(file, "first text");
    await indexRepoDocs(project.id);
    const second = word();
    writeFileSync(file, `about ${second}`);
    let end = () => {};
    const button = startJob("index-repo", `index-repo:${project.id}`, "Index docs", () => new Promise<void>((resolve) => { end = resolve; }));
    let done = false;
    const reread = reindexRepoDocs(() => false).then(() => { done = true; });
    await new Promise((r) => setTimeout(r, 1_000));
    expect(done).toBe(false);
    end();
    await Promise.all([button.promise, reread]);
    // The job of this test reads nothing, so a second run would show here.
    expect((await searchKnowledge(second, { projectId: project.id })).some((h) => h.content.includes(second))).toBe(false);
  } finally {
    await db.update(projects).set({ repoPath: null }).where(eq(projects.id, project.id));
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

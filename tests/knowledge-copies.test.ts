import { afterAll, beforeAll, expect, test } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { db } from "../src/db/client.js";
import { notes, projects } from "../src/db/schema.js";
import { createActor } from "../src/services/actors.js";
import { createProject, deleteProject, normalizePath, refreshRepoKeys, repoKey, updateProjectRepo } from "../src/services/projects.js";
import { saveNote } from "../src/services/notes.js";
import { recall } from "../src/services/recall.js";
import { clearProjectKnowledge, searchKnowledge, upsertSourceDoc } from "../src/services/knowledge.js";
import { FakeEmbedder } from "../src/knowledge/embedder.js";

const emb = new FakeEmbedder(1024);
let seq = 0;
// One word with a digit: the search takes it as an identifier and matches it exactly.
const mark = (p: string) => `${p}${++seq}${randomUUID().replace(/-/g, "").slice(0, 12)}`;
const uniq = (p: string) => `${p}-${randomUUID()}`;

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "vibeops-test", GIT_AUTHOR_EMAIL: "vibeops-test@example.invalid",
  GIT_COMMITTER_NAME: "vibeops-test", GIT_COMMITTER_EMAIL: "vibeops-test@example.invalid",
};
function git(cwd: string, ...args: string[]): void {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", env: GIT_ENV });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
}

let root: string;
let actorId: string;
let A: string, W: string, B: string, S: string, F: string, MODULES: string;
let main: string, copy: string, other: string, sub: string, inner: string;

async function makeProject(name: string, repoPath: string): Promise<string> {
  const p = await createProject({ key: uniq("copies"), name });
  await updateProjectRepo(p.id, repoPath);
  return p.id;
}

async function saveOwn(refId: string, kind: "rule" | "decision" | "note") {
  const body = mark(kind);
  const note = await saveNote(actorId, { body, scope: "project", refId, kind }, emb);
  return { id: note.id, body };
}

// Ids that a reader gets for a question: through recall (rules, decisions, knowledge) and through searchKnowledge.
async function seen(projectId: string, query: string): Promise<{ recall: string[]; search: string[] }> {
  const r = await recall(query, { projectId }, emb);
  const hits = await searchKnowledge(query, { projectId, limit: 20 }, emb);
  return {
    recall: [...r.rules, ...r.decisions].map((n) => n.id).concat(r.knowledge.map((h) => h.sourceRef)),
    search: hits.map((h) => h.sourceRef),
  };
}

async function expectShared(reader: string, item: { id: string; body: string }): Promise<void> {
  const found = await seen(reader, item.body);
  expect(found.recall).toContain(item.id);
  expect(found.search).toContain(item.id);
}

async function storedKey(projectId: string): Promise<string | null> {
  const [p] = await db.select({ repoKey: projects.repoKey }).from(projects).where(eq(projects.id, projectId));
  return p.repoKey;
}

beforeAll(async () => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "vibeops-copies-")));
  A = join(root, "repo-a");
  B = join(root, "repo-b");
  W = join(root, "copy-of-a");
  S = join(root, "submodule");
  MODULES = join(root, "modules", "submodule-git");
  F = join(A, "packages", "inner");

  for (const dir of [A, B]) {
    mkdirSync(dir);
    git(dir, "init", "-q");
    git(dir, "commit", "--allow-empty", "-q", "-m", "init");
  }
  git(A, "worktree", "add", "--detach", "-q", W);
  mkdirSync(MODULES, { recursive: true });
  mkdirSync(S);
  writeFileSync(join(S, ".git"), `gitdir: ${MODULES}\n`);
  mkdirSync(F, { recursive: true });

  const { actor } = await createActor({ name: uniq("copies"), kind: "agent" });
  actorId = actor.id;
  main = await makeProject("Main", A);
  copy = await makeProject("Copy", W);
  other = await makeProject("Other", B);
  sub = await makeProject("Submodule", S);
  inner = await makeProject("Inner", F);
});

afterAll(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

test("repoKey: a plain folder and a folder inside a repository have no key; a copy shares its repository's key, a submodule has its own", () => {
  const plain = join(root, "plain");
  mkdirSync(plain);
  expect(repoKey(plain)).toBeNull();
  expect(repoKey(F)).toBeNull();
  expect(repoKey(A)).toBe(normalizePath(join(A, ".git")));
  expect(repoKey(W)).toBe(repoKey(A));
  expect(repoKey(S)).toBe(normalizePath(MODULES));
  expect(repoKey(B)).not.toBe(repoKey(A));
});

type Item = { id: string; body: string };
let mainItems: Record<"rule" | "decision" | "note", Item>;
let copyItems: Record<"rule" | "decision" | "note", Item>;

test("a rule, a decision and a note of the main project come with recall and searchKnowledge in the copy, and the other way round", async () => {
  mainItems = { rule: await saveOwn(main, "rule"), decision: await saveOwn(main, "decision"), note: await saveOwn(main, "note") };
  copyItems = { rule: await saveOwn(copy, "rule"), decision: await saveOwn(copy, "decision"), note: await saveOwn(copy, "note") };

  for (const it of [mainItems.rule, mainItems.decision, mainItems.note]) await expectShared(copy, it);
  for (const it of [copyItems.rule, copyItems.decision, copyItems.note]) await expectShared(main, it);
});

test("a repository document of the main project does not come in the copy", async () => {
  const doc = mark("doc");
  const ref = `${main}:docs/${doc}.md`;
  await upsertSourceDoc("repo", ref, doc, emb);

  const inMain = await searchKnowledge(doc, { projectId: main, limit: 20 }, emb);
  expect(inMain.map((h) => h.sourceRef)).toContain(ref);
  const inCopy = await searchKnowledge(doc, { projectId: copy, limit: 20 }, emb);
  expect(inCopy.map((h) => h.sourceRef)).not.toContain(ref);
});

test("the second repository, the submodule and the inner folder see nothing of the main project, and the main project nothing of them", async () => {
  const outside = {
    other: await saveOwn(other, "note"),
    sub: await saveOwn(sub, "note"),
    inner: await saveOwn(inner, "note"),
  };
  for (const pid of [other, sub, inner]) {
    for (const it of [mainItems.rule, mainItems.decision, mainItems.note]) {
      const found = await seen(pid, it.body);
      expect(found.recall).not.toContain(it.id);
      expect(found.search).not.toContain(it.id);
    }
  }
  for (const it of Object.values(outside)) {
    const found = await seen(main, it.body);
    expect(found.recall).not.toContain(it.id);
    expect(found.search).not.toContain(it.id);
  }
});

test("the folder of the copy is deleted: refreshRepoKeys keeps its key and its notes are still found in the main project", async () => {
  const key = repoKey(A);
  rmSync(W, { recursive: true, force: true });
  await refreshRepoKeys();

  expect(await storedKey(copy)).toBe(key);
  for (const it of [copyItems.rule, copyItems.decision, copyItems.note]) await expectShared(main, it);
});

test("updateProjectRepo to the second repository changes the relation", async () => {
  await updateProjectRepo(copy, B);

  expect(await storedKey(copy)).toBe(repoKey(B));
  const toMain = await seen(main, copyItems.note.body);
  expect(toMain.recall).not.toContain(copyItems.note.id);
  expect(toMain.search).not.toContain(copyItems.note.id);
  await expectShared(other, copyItems.note);
  await expectShared(other, copyItems.rule);
});

test("removing the index of the copy leaves the rows of the main project alone", async () => {
  await clearProjectKnowledge(copy);

  for (const it of [mainItems.rule, mainItems.decision, mainItems.note]) await expectShared(main, it);
});

test("a deleted copy leaves its notes, rules and decisions to the oldest project of the repository", async () => {
  const D = join(root, "copy-to-delete");
  git(A, "worktree", "add", "--detach", "-q", D);
  const doomed = await makeProject("copy to delete", D);
  const items = [await saveOwn(doomed, "rule"), await saveOwn(doomed, "decision"), await saveOwn(doomed, "note")];
  await deleteProject(doomed);
  for (const item of items) {
    const [row] = await db.select({ refId: notes.refId }).from(notes).where(eq(notes.id, item.id));
    expect(row.refId).toBe(main);
    await expectShared(main, item);
  }
});

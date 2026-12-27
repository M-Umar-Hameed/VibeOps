import { afterEach, beforeEach, expect, test } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app } from "../src/api/app.js";
import { createActor } from "../src/services/actors.js";
import { createProject, updateProjectRepo } from "../src/services/projects.js";
import { git, must } from "../src/forge/sandbox.js";
import { GIT_MISSING, gitInstalled, resetGitCheck } from "../src/runtime/git-check.js";

let folder = "";
let auth = {};

beforeEach(async () => {
  folder = mkdtempSync(join(tmpdir(), "vibeops-git-check-"));
  auth = { Authorization: `Bearer ${(await createActor({ name: "git-check-" + Math.random().toString(36).slice(2), kind: "human", role: "admin" })).apiKey}` };
  resetGitCheck();
});

afterEach(() => {
  rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  resetGitCheck();
});

test("without git every step says what to install", async () => {
  const { PATH, Path } = process.env;
  process.env.PATH = process.env.Path = folder;
  try {
    expect(await gitInstalled()).toBe(false);
    expect((await git(folder, "status")).out).toBe(GIT_MISSING);
    await expect(must(folder, "status")).rejects.toThrow(new RegExp(`^${GIT_MISSING.replace(/[.]/g, "\\.")}$`));
    const res = await app.request("/system/first-run", { headers: auth });
    expect((await res.json()).gitMissing).toBe(GIT_MISSING);
    const project = await createProject({ key: "no-git-" + Math.random().toString(36).slice(2), name: "No git" });
    await updateProjectRepo(project.id, folder);
    const init = await app.request(`/projects/${project.id}/git-init`, { method: "POST", headers: auth });
    expect([init.status, (await init.json()).error]).toEqual([409, GIT_MISSING]);
  } finally {
    if (PATH === undefined) delete process.env.PATH; else process.env.PATH = PATH;
    if (Path === undefined) delete process.env.Path; else process.env.Path = Path;
  }
});

test("a missing folder is not taken for a missing git", async () => {
  const { out } = await git(join(folder, "does-not-exist"), "status");
  expect(out).not.toBe(GIT_MISSING);
});

test("with git the field is null", async () => {
  const res = await app.request("/system/first-run", { headers: auth });
  expect((await res.json()).gitMissing).toBeNull();
});

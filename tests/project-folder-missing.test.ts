import { expect, test } from "vitest";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { createProject, listProjects, updateProjectRepo } from "../src/services/projects.js";

function repoDir(): string {
  const d = join(mkdtempSync(join(tmpdir(), "pfm-")), "repo");
  mkdirSync(d, { recursive: true });
  return d;
}

test("a project whose folder is gone is told apart from a folder without git", async () => {
  const git = repoDir();
  mkdirSync(join(git, ".git"));
  const plain = repoDir();
  const gone = repoDir();

  const pGit = await createProject({ key: `pfm-git-${randomUUID()}`, name: "PFM Git" });
  const pPlain = await createProject({ key: `pfm-plain-${randomUUID()}`, name: "PFM Plain" });
  const pGone = await createProject({ key: `pfm-gone-${randomUUID()}`, name: "PFM Gone" });
  await updateProjectRepo(pGit.id, git);
  await updateProjectRepo(pPlain.id, plain);
  await updateProjectRepo(pGone.id, gone);
  rmSync(gone, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });

  const rows = new Map((await listProjects()).map((p) => [p.id, p]));
  expect(rows.get(pGit.id)).toMatchObject({ isGit: true, folderMissing: false });
  expect(rows.get(pPlain.id)).toMatchObject({ isGit: false, folderMissing: false });
  expect(rows.get(pGone.id)).toMatchObject({ isGit: false, folderMissing: true });
});

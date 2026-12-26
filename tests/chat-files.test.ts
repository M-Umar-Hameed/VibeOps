import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { eq } from "drizzle-orm";
import { app } from "../src/api/app.js";
import { db } from "../src/db/client.js";
import { projects } from "../src/db/schema.js";
import { createActor } from "../src/services/actors.js";
import { createProject } from "../src/services/projects.js";
import * as store from "../src/chat/store.js";
import { ensureChatCopy } from "../src/chat/workspace.js";
import { resetSandboxUsageCache } from "../src/forge/sandbox.js";

process.env.EMBED_PROVIDER = "fake";

const uniq = (p: string) => `${p}-${Date.now()}-${Math.random().toString(36).slice(2)}`;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf-8" });
}

async function adminHeaders(): Promise<Record<string, string>> {
  const { apiKey } = await createActor({ name: uniq("chat-files-admin"), kind: "human", role: "admin" });
  return { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
}

async function memberHeaders(): Promise<Record<string, string>> {
  const { apiKey } = await createActor({ name: uniq("chat-files-user"), kind: "human", role: "member" });
  return { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
}

async function createRepoProject(repoPath: string) {
  const proj = await createProject({ key: uniq("cfl").toLowerCase(), name: "chat files proj" });
  await db.update(projects).set({ repoPath }).where(eq(projects.id, proj.id));
  return proj;
}

let workdir: string;
let outsideDir: string;
let sandboxRoot: string;
let projectId: string;

beforeEach(async () => {
  workdir = mkdtempSync(join(tmpdir(), "chat-files-base-"));
  outsideDir = mkdtempSync(join(tmpdir(), "chat-files-out-"));
  sandboxRoot = mkdtempSync(join(tmpdir(), "chat-files-sbx-"));
  process.env.VIBEOPS_SANDBOX_ROOT = sandboxRoot;
  resetSandboxUsageCache();
  git(workdir, "init", "-b", "main");
  git(workdir, "config", "user.email", "owner@example.test");
  git(workdir, "config", "user.name", "Owner");
  git(workdir, "config", "core.autocrlf", "false");
  writeFileSync(join(workdir, ".gitignore"), "ignored.log\n");
  writeFileSync(join(workdir, "keep.txt"), "line1\nline2\nline3\nline4\n");
  writeFileSync(join(workdir, "gone.txt"), "to be deleted\n");
  writeFileSync(join(workdir, "flags.txt"), "use -x option here\n");
  writeFileSync(join(workdir, "secret-needle.txt"), "visible needle_token\n");
  git(workdir, "add", "-A");
  git(workdir, "commit", "-m", "base");
  writeFileSync(join(workdir, "ignored.log"), "should stay out\n");
  const secretVal = "sk-test-" + "dummyvalue1234";
  writeFileSync(join(workdir, ".env"), `API_KEY=${secretVal}\nNOTE=needle_token\n`);
  writeFileSync(join(outsideDir, "outside.txt"), "secret outside\n");
  projectId = (await createRepoProject(workdir)).id;
});

afterEach(() => {
  delete process.env.VIBEOPS_SANDBOX_ROOT;
  rmSync(workdir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  rmSync(outsideDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  rmSync(sandboxRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

describe("chat files routes", () => {
  it("tree leaves out ignored and deleted files and lists new files", async () => {
    const h = await adminHeaders();
    const projectChat = await store.createSession("proj only", "default", projectId);

    const projRes = await app.request(`/chat/sessions/${projectChat.id}/files`, { headers: h });
    expect(projRes.status).toBe(200);
    const projTree = await projRes.json();
    expect(projTree.root).toBe("project");
    expect(projTree.branch).toBe("main");
    expect(projTree.more).toBe(false);
    expect(projTree.changed).toEqual([]);
    expect(projTree.files).toContain("keep.txt");
    expect(projTree.files).toContain("gone.txt");
    expect(projTree.files).not.toContain("ignored.log");

    const copyChat = await store.createSession("with copy", "default", projectId);
    const dir = await ensureChatCopy(copyChat.id);
    writeFileSync(join(dir, "ignored.log"), "ignored in copy\n");
    writeFileSync(join(dir, "added.txt"), "new file\n");
    rmSync(join(dir, "gone.txt"));

    const copyRes = await app.request(`/chat/sessions/${copyChat.id}/files`, { headers: h });
    expect(copyRes.status).toBe(200);
    const copyTree = await copyRes.json();
    expect(copyTree.root).toBe("copy");
    expect(copyTree.branch).toBe(`vibeops/chat-${copyChat.id.slice(0, 8)}`);
    expect(copyTree.more).toBe(false);
    expect(copyTree.files).toContain("added.txt");
    expect(copyTree.files).not.toContain("ignored.log");
    expect(copyTree.files).not.toContain("gone.txt");
    const sorted = [...copyTree.files].sort();
    expect(copyTree.files).toEqual(sorted);

    const changedByPath = Object.fromEntries(copyTree.changed.map((c: { path: string; status: string }) => [c.path, c.status]));
    expect(changedByPath["added.txt"]).toBe("A");
    expect(changedByPath["gone.txt"]).toBe("D");
  });

  it("content returns changedLines, detects binary files, and truncates over 1 MB at a line boundary", async () => {
    const h = await adminHeaders();
    const sess = await store.createSession("content test", "default", projectId);
    const dir = await ensureChatCopy(sess.id);

    writeFileSync(join(dir, "keep.txt"), "line1\nchanged2\nline3\nline4\nadded5\n");
    const modRes = await app.request(`/chat/sessions/${sess.id}/files/content?path=keep.txt`, { headers: h });
    expect(modRes.status).toBe(200);
    const modBody = await modRes.json();
    expect(modBody.binary).toBe(false);
    expect(modBody.truncated).toBe(false);
    expect(modBody.changedLines).toEqual([[2, 2], [5, 5]]);
    expect(modBody.text).toContain("changed2");

    const binBuf = Buffer.from([0x61, 0x62, 0x00, 0x63, 0x64]);
    writeFileSync(join(dir, "bin.dat"), binBuf);
    const binRes = await app.request(`/chat/sessions/${sess.id}/files/content?path=bin.dat`, { headers: h });
    expect(binRes.status).toBe(200);
    const binBody = await binRes.json();
    expect(binBody.binary).toBe(true);
    expect(binBody.text).toBe("");
    expect(binBody.size).toBe(binBuf.length);

    const line = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcde\n"; // 64 bytes
    const bigContent = line.repeat(17_000) + "tail-without-newline";
    writeFileSync(join(dir, "big.txt"), bigContent);
    const bigRes = await app.request(`/chat/sessions/${sess.id}/files/content?path=big.txt`, { headers: h });
    expect(bigRes.status).toBe(200);
    const bigBody = await bigRes.json();
    expect(bigBody.truncated).toBe(true);
    expect(bigBody.binary).toBe(false);
    expect(bigBody.size).toBe(Buffer.byteLength(bigContent));
    expect(bigBody.text.endsWith("\n")).toBe(true);
    expect(Buffer.byteLength(bigBody.text)).toBeLessThanOrEqual(1_048_576);
  });

  it("search matches plain text and leading dash, rejects bad regex, and hides secret files", async () => {
    const h = await adminHeaders();
    const sess = await store.createSession("search test", "default", projectId);

    const plainRes = await app.request(
      `/chat/sessions/${sess.id}/files/search?q=${encodeURIComponent("needle_token")}`,
      { headers: h },
    );
    expect(plainRes.status).toBe(200);
    const plainBody = await plainRes.json();
    expect(plainBody.more).toBe(false);
    expect(plainBody.hits.some((hit: { path: string }) => hit.path === "secret-needle.txt")).toBe(true);
    expect(plainBody.hits.some((hit: { path: string }) => hit.path === ".env")).toBe(false);

    const dashRes = await app.request(
      `/chat/sessions/${sess.id}/files/search?q=${encodeURIComponent("-x")}`,
      { headers: h },
    );
    expect(dashRes.status).toBe(200);
    const dashBody = await dashRes.json();
    expect(dashBody.hits.some((hit: { path: string; text: string }) => hit.path === "flags.txt" && hit.text.includes("-x"))).toBe(true);

    const badRes = await app.request(
      `/chat/sessions/${sess.id}/files/search?q=${encodeURIComponent("(")}&regex=1`,
      { headers: h },
    );
    expect(badRes.status).toBe(400);
    const badBody = await badRes.json();
    expect(typeof badBody.error).toBe("string");
    expect(badBody.error.length).toBeGreaterThan(0);
  });

  it("content refuses traversal, absolute paths, outside symlinks, .env, and .git/config", async () => {
    const h = await adminHeaders();
    const sess = await store.createSession("refuse test", "default", projectId);

    const travRes = await app.request(
      `/chat/sessions/${sess.id}/files/content?path=${encodeURIComponent("../outside.txt")}`,
      { headers: h },
    );
    expect(travRes.status).toBe(400);

    const absRes = await app.request(
      `/chat/sessions/${sess.id}/files/content?path=${encodeURIComponent(join(outsideDir, "outside.txt"))}`,
      { headers: h },
    );
    expect(absRes.status).toBe(400);

    const envRes = await app.request(
      `/chat/sessions/${sess.id}/files/content?path=${encodeURIComponent(".env")}`,
      { headers: h },
    );
    expect(envRes.status).toBe(403);
    expect((await envRes.json()).error).toBe("this file holds secrets; open it in your editor");

    const gitRes = await app.request(
      `/chat/sessions/${sess.id}/files/content?path=${encodeURIComponent(".git/config")}`,
      { headers: h },
    );
    expect(gitRes.status).toBe(403);

    const linkPath = join(workdir, "escape-link.txt");
    let linked = false;
    try {
      symlinkSync(join(outsideDir, "outside.txt"), linkPath);
      linked = true;
    } catch {
      // Symlink creation may require extra privileges on some Windows setups.
    }
    if (linked) {
      const linkRes = await app.request(
        `/chat/sessions/${sess.id}/files/content?path=escape-link.txt`,
        { headers: h },
      );
      expect(linkRes.status).toBe(403);
    }
  });

  it("returns 409 without project or git repo and 403 for non-admin members", async () => {
    const h = await adminHeaders();
    const m = await memberHeaders();

    const noProj = await store.createSession("no project", "default", null);
    const noProjRes = await app.request(`/chat/sessions/${noProj.id}/files`, { headers: h });
    expect(noProjRes.status).toBe(409);
    expect((await noProjRes.json()).error).toBe("this chat has no project folder");

    const nonGit = mkdtempSync(join(tmpdir(), "chat-files-nongit-"));
    try {
      mkdirSync(join(nonGit, "sub"));
      const badProj = await createRepoProject(nonGit);
      const badChat = await store.createSession("non git", "default", badProj.id);
      const badRes = await app.request(`/chat/sessions/${badChat.id}/files`, { headers: h });
      expect(badRes.status).toBe(409);
    } finally {
      rmSync(nonGit, { recursive: true, force: true });
    }

    const okChat = await store.createSession("auth check", "default", projectId);
    expect((await app.request(`/chat/sessions/${okChat.id}/files`, { headers: m })).status).toBe(403);
    expect((await app.request(`/chat/sessions/${okChat.id}/files/content?path=keep.txt`, { headers: m })).status).toBe(403);
    expect((await app.request(`/chat/sessions/${okChat.id}/files/search?q=line1`, { headers: m })).status).toBe(403);
  });
});

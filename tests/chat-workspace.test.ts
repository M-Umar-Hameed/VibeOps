import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, rmSync, existsSync, mkdirSync, readFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { eq } from "drizzle-orm";
import { app } from "../src/api/app.js";
import { db } from "../src/db/client.js";
import { projects } from "../src/db/schema.js";
import { createActor } from "../src/services/actors.js";
import { createProject } from "../src/services/projects.js";
import { ConflictError } from "../src/services/errors.js";
import * as store from "../src/chat/store.js";
import { setChatAgent } from "../src/chat/turns.js";
import {
  ensureChatCopy,
  chatCopyState,
  checkpoint,
  undoLast,
  takeOver,
  updateFromBase,
  discardChatCopy,
} from "../src/chat/workspace.js";
import {
  branchName,
  chatKey,
  listForgeBranches,
  listSandboxTicketIds,
  resetSandboxUsageCache,
  sandboxExists,
  sandboxPath,
  sandboxUsage,
} from "../src/forge/sandbox.js";
import { cleanupMergedSandboxes } from "../src/forge/runs.js";
import type { RelayConfig } from "../src/relay/config.js";

process.env.EMBED_PROVIDER = "fake";

const uniq = (p: string) => `${p}-${Date.now()}-${Math.random().toString(36).slice(2)}`;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf-8" });
}

function relayConfig(wd: string): RelayConfig {
  return { workdir: wd, agents: {} } as RelayConfig;
}

async function adminHeaders(): Promise<Record<string, string>> {
  const { apiKey } = await createActor({ name: uniq("chat-ws-admin"), kind: "human", role: "admin" });
  return { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
}

async function memberHeaders(): Promise<Record<string, string>> {
  const { apiKey } = await createActor({ name: uniq("chat-ws-user"), kind: "human", role: "member" });
  return { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
}

async function createRepoProject(repoPath: string) {
  const proj = await createProject({ key: uniq("cws").toLowerCase(), name: "chat workspace proj" });
  await db.update(projects).set({ repoPath }).where(eq(projects.id, proj.id));
  return proj;
}

let workdir: string;
let sandboxRoot: string;
let projectId: string;

beforeEach(async () => {
  workdir = mkdtempSync(join(tmpdir(), "chat-ws-base-"));
  sandboxRoot = mkdtempSync(join(tmpdir(), "chat-ws-sbx-"));
  process.env.VIBEOPS_SANDBOX_ROOT = sandboxRoot;
  resetSandboxUsageCache();
  git(workdir, "init", "-b", "main");
  git(workdir, "config", "user.email", "owner@example.test");
  git(workdir, "config", "user.name", "Owner");
  git(workdir, "config", "core.autocrlf", "false");
  writeFileSync(join(workdir, "a.txt"), "hello\n");
  writeFileSync(join(workdir, ".gitignore"), "node_modules/\n");
  mkdirSync(join(workdir, "node_modules"));
  writeFileSync(join(workdir, "node_modules", "marker.txt"), "base-marker\n");
  git(workdir, "add", "-A");
  git(workdir, "commit", "-m", "base");
  projectId = (await createRepoProject(workdir)).id;
});

afterEach(() => {
  setChatAgent(async () => ({ ok: true, text: "default" }));
  delete process.env.VIBEOPS_SANDBOX_ROOT;
  rmSync(workdir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  rmSync(sandboxRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

describe("chat workspace", () => {
  it("ensureChatCopy makes the worktree on the chat branch and gives the folder back", async () => {
    const sess = await store.createSession("make copy", "default", projectId);
    const key = chatKey(sess.id);
    const expectedBranch = `vibeops/chat-${sess.id.slice(0, 8)}`;

    expect(await chatCopyState(sess.id)).toEqual({ exists: false });

    const dir = await ensureChatCopy(sess.id);
    expect(dir).toBe(sandboxPath(key));
    expect(branchName(key)).toBe(expectedBranch);
    expect(git(dir, "symbolic-ref", "--short", "HEAD").trim()).toBe(expectedBranch);
    expect(readFileSync(join(dir, "node_modules", "marker.txt"), "utf-8")).toBe("base-marker\n");

    writeFileSync(join(dir, "keep.txt"), "kept\n");
    const again = await ensureChatCopy(sess.id);
    expect(again).toBe(dir);
    expect(existsSync(join(dir, "keep.txt"))).toBe(true);

    // Chat without a project fails clearly.
    const orphanChat = await store.createSession("no project", "default", null);
    await expect(ensureChatCopy(orphanChat.id)).rejects.toThrow(/no project/i);

    // Project whose folder is not a git repo fails clearly.
    const nonGit = mkdtempSync(join(tmpdir(), "chat-ws-nongit-"));
    try {
      const badProj = await createRepoProject(nonGit);
      const badChat = await store.createSession("bad repo", "default", badProj.id);
      await expect(ensureChatCopy(badChat.id)).rejects.toThrow(/not a git repository/i);
    } finally {
      rmSync(nonGit, { recursive: true, force: true });
    }
  });

  it("chatCopyState reports branch, base, changed files with counts, and commits", async () => {
    const sess = await store.createSession("state test", "default", projectId);
    const dir = await ensureChatCopy(sess.id);
    writeFileSync(join(dir, "a.txt"), "line1\nline2\n");
    writeFileSync(join(dir, "b.txt"), "new\n");
    expect(await checkpoint(sess.id, "first")).toBe(true);

    const state = await chatCopyState(sess.id);
    expect(state.exists).toBe(true);
    if (!state.exists) return;
    expect(state.branch).toBe(`vibeops/chat-${sess.id.slice(0, 8)}`);
    expect(state.base).toBe("main");
    expect(state.commits).toBe(1);
    const byPath = Object.fromEntries(state.files.map((f) => [f.path, f]));
    expect(byPath["a.txt"]).toEqual({ path: "a.txt", status: "M", additions: 2, deletions: 1 });
    expect(byPath["b.txt"]).toEqual({ path: "b.txt", status: "A", additions: 1, deletions: 0 });
    expect(state.additions).toBe(3);
    expect(state.deletions).toBe(1);
  });

  it("checkpoint makes two commits, skips when clean, uses forge identity, and never runs hooks", async () => {
    const sess = await store.createSession("checkpoints", "default", projectId);
    const dir = await ensureChatCopy(sess.id);

    // Plant a failing pre-commit hook in the base repo.
    const hookPath = join(workdir, ".git", "hooks", "pre-commit");
    const hookMarker = join(sandboxRoot, "hook-ran.txt");
    mkdirSync(join(workdir, ".git", "hooks"), { recursive: true });
    writeFileSync(hookPath, `#!/bin/sh\necho ran > "${hookMarker.replace(/\\/g, "/")}"\nexit 1\n`);
    try { chmodSync(hookPath, 0o755); } catch { /* Windows */ }

    writeFileSync(join(dir, "one.txt"), "1\n");
    expect(await checkpoint(sess.id, "one")).toBe(true);
    expect(await checkpoint(sess.id, "noop")).toBe(false);

    writeFileSync(join(dir, "two.txt"), "2\n");
    expect(await checkpoint(sess.id, "two")).toBe(true);

    expect(existsSync(hookMarker)).toBe(false);
    const state = await chatCopyState(sess.id);
    expect(state.exists && state.commits).toBe(2);
    if (state.exists) {
      expect(state.checkpoints).toHaveLength(2);
      expect(git(dir, "log", "-1", "--format=%s", state.checkpoints[0]).trim()).toBe("chat: two");
      expect(git(dir, "log", "-1", "--format=%s", state.checkpoints[1]).trim()).toBe("chat: one");
    }
    const author = git(dir, "log", "-1", "--format=%an <%ae>").trim();
    expect(author).toContain("VibeOps <");
    const subj = git(dir, "log", "-1", "--format=%s").trim();
    expect(subj).toBe("chat: two");
  });

  it("undoLast removes newest checkpoint and refuses dirty tree or non-checkpoint HEAD", async () => {
    const sess = await store.createSession("undo test", "default", projectId);
    const dir = await ensureChatCopy(sess.id);

    // Base commit is not a chat checkpoint -> refuse.
    await expect(undoLast(sess.id)).rejects.toThrow(ConflictError);

    writeFileSync(join(dir, "one.txt"), "1\n");
    await checkpoint(sess.id, "one");
    writeFileSync(join(dir, "two.txt"), "2\n");
    await checkpoint(sess.id, "two");

    // Uncommitted change -> refuse.
    writeFileSync(join(dir, "dirty.txt"), "dirty\n");
    await expect(undoLast(sess.id)).rejects.toThrow(/uncommitted/i);
    rmSync(join(dir, "dirty.txt"));

    await undoLast(sess.id);
    expect(existsSync(join(dir, "one.txt"))).toBe(true);
    expect(existsSync(join(dir, "two.txt"))).toBe(false);
    const state = await chatCopyState(sess.id);
    expect(state.exists && state.commits).toBe(1);

    // Manual non-checkpoint commit -> refuse.
    writeFileSync(join(dir, "manual.txt"), "m\n");
    git(dir, "add", "manual.txt");
    git(dir, "commit", "-m", "manual commit");
    await expect(undoLast(sess.id)).rejects.toThrow(/not a chat checkpoint/i);
  });

  it("takeOver merges into base, handles dirty project, refuses wrong branch or conflict markers", async () => {
    const sess = await store.createSession("take over", "default", projectId);
    const dir = await ensureChatCopy(sess.id);
    writeFileSync(join(dir, "added.txt"), "from chat\n");

    // Wrong branch open in project -> refuse.
    git(workdir, "checkout", "-b", "other");
    await expect(takeOver(sess.id)).rejects.toThrow(/on branch other, the copy was cut from main/i);
    git(workdir, "checkout", "main");

    // Conflict markers -> refuse.
    const L = "<".repeat(7), M = "=".repeat(7), R = ">".repeat(7);
    writeFileSync(join(dir, "bad.txt"), `${L} HEAD\nx\n${M}\ny\n${R} other\n`);
    await expect(takeOver(sess.id)).rejects.toThrow(/conflict markers/i);
    rmSync(join(dir, "bad.txt"));
    await checkpoint(sess.id, "remove markers");

    // Non-overlapping dirty project folder -> applies as uncommitted change.
    writeFileSync(join(workdir, "a.txt"), "dirty\n");
    await takeOver(sess.id);
    expect(readFileSync(join(workdir, "a.txt"), "utf-8")).toBe("dirty\n");
    expect(existsSync(join(workdir, "added.txt"))).toBe(true);
    expect(sandboxExists(chatKey(sess.id))).toBe(true);
    const state = await chatCopyState(sess.id);
    expect(state.exists && state.commits).toBe(0);
    git(workdir, "checkout", "--", "a.txt");
    rmSync(join(workdir, "added.txt"));
  });

  it("a take-over that conflicts names the files and the button, not a ticket", async () => {
    const sess = await store.createSession("conflict", "default", projectId);
    const dir = await ensureChatCopy(sess.id);
    writeFileSync(join(dir, "a.txt"), "chat version\n");
    await checkpoint(sess.id, "edit a");
    writeFileSync(join(workdir, "a.txt"), "base version\n");
    git(workdir, "add", "-A");
    git(workdir, "commit", "-m", "base edit a");

    const err = await takeOver(sess.id).then(() => null, (e: Error) => e);
    expect(err).toBeInstanceOf(ConflictError);
    expect(err!.message).toContain("a.txt");
    expect(err!.message).toContain("Update the copy");
    expect(err!.message).not.toMatch(/ticket|sandbox/i);
    expect(readFileSync(join(dir, "a.txt"), "utf-8")).toBe("chat version\n");
  });

  it("updateFromBase merges base changes, refuses when dirty, and keeps conflicts with markers", async () => {
    const sess = await store.createSession("update test", "default", projectId);
    const dir = await ensureChatCopy(sess.id);

    writeFileSync(join(workdir, "base-new.txt"), "upstream\n");
    git(workdir, "add", "-A");
    git(workdir, "commit", "-m", "upstream");

    writeFileSync(join(dir, "wip.txt"), "uncommitted\n");
    await expect(updateFromBase(sess.id)).rejects.toThrow(/uncommitted/i);
    rmSync(join(dir, "wip.txt"));

    const updated = await updateFromBase(sess.id);
    expect(updated.exists).toBe(true);
    expect(existsSync(join(dir, "base-new.txt"))).toBe(true);

    // Diverging edit on a.txt -> conflict stays in copy with markers.
    writeFileSync(join(dir, "a.txt"), "chat version\n");
    await checkpoint(sess.id, "edit a");
    writeFileSync(join(workdir, "a.txt"), "base version\n");
    git(workdir, "add", "-A");
    git(workdir, "commit", "-m", "base edit a");

    const conflicted = await updateFromBase(sess.id);
    expect(conflicted.exists && conflicted.conflicts).toEqual(["a.txt"]);
    expect(readFileSync(join(dir, "a.txt"), "utf-8")).toContain("<".repeat(7));
  });

  it("discardChatCopy removes worktree and branch while preserving linked dependency content", async () => {
    const sess = await store.createSession("discard test", "default", projectId);
    const key = chatKey(sess.id);
    const branch = branchName(key);
    await ensureChatCopy(sess.id);

    await discardChatCopy(sess.id);
    expect(sandboxExists(key)).toBe(false);
    expect(git(workdir, "branch", "--list", branch).trim()).toBe("");
    expect(readFileSync(join(workdir, "node_modules", "marker.txt"), "utf-8")).toBe("base-marker\n");
  });

  it("orphan sweep and forge listings leave live chat copies alone and remove deleted ones", async () => {
    const sess = await store.createSession("sweep test", "default", projectId);
    const key = chatKey(sess.id);
    const branch = branchName(key);
    const dir = await ensureChatCopy(sess.id);
    writeFileSync(join(dir, "c.txt"), "chat\n");
    await checkpoint(sess.id, "add c");

    // Ticket listings and usage never see or count chat copies.
    expect(listSandboxTicketIds()).not.toContain(sess.id);
    expect((await sandboxUsage()).map((u) => u.ticketId)).not.toContain(sess.id);
    expect(await listForgeBranches(workdir, "ticket")).not.toContain(branch);
    expect(await listForgeBranches(workdir, "chat")).toContain(branch);

    // While chat exists, sweep leaves both copy and branch untouched.
    const firstSweep = await cleanupMergedSandboxes(relayConfig(workdir));
    expect(firstSweep.discarded).not.toContain(key);
    expect(firstSweep.orphans).not.toContain(key);
    expect(firstSweep.deletedBranches).not.toContain(branch);
    expect(sandboxExists(key)).toBe(true);
    expect(await listForgeBranches(workdir, "chat")).toContain(branch);

    // Once chat is deleted, sweep discards the orphan copy and branch; deps stay intact.
    await store.deleteSession(sess.id);
    const secondSweep = await cleanupMergedSandboxes(relayConfig(workdir));
    expect(secondSweep.discarded).toContain(key);
    expect(sandboxExists(key)).toBe(false);
    expect(await listForgeBranches(workdir, "chat")).not.toContain(branch);
    expect(readFileSync(join(workdir, "node_modules", "marker.txt"), "utf-8")).toBe("base-marker\n");
  });

  it("routes serve state and diff, enforce owner-only, return 409 during a turn, and guard session delete", async () => {
    const h = await adminHeaders();
    const m = await memberHeaders();
    const sess = await store.createSession("routes test", "default", projectId);

    // Non-admin rejected.
    expect((await app.request(`/chat/sessions/${sess.id}/copy`, { headers: m })).status).toBe(403);

    // Before copy exists: state exists=false, diff=404.
    const missing = await app.request(`/chat/sessions/${sess.id}/copy`, { headers: h });
    expect(missing.status).toBe(200);
    expect(await missing.json()).toEqual({ exists: false });
    expect((await app.request(`/chat/sessions/${sess.id}/copy/diff`, { headers: h })).status).toBe(404);

    // Create copy and write two checkpointed changes.
    const dir = await ensureChatCopy(sess.id);
    writeFileSync(join(dir, "route.txt"), "route change\n");
    await checkpoint(sess.id, "route change");
    writeFileSync(join(dir, "second.txt"), "second change\n");
    await checkpoint(sess.id, "second change");

    const stateRes = await app.request(`/chat/sessions/${sess.id}/copy`, { headers: h });
    expect(stateRes.status).toBe(200);
    const state = await stateRes.json();
    expect(state.exists).toBe(true);
    expect(state.commits).toBe(2);
    expect(state.checkpoints).toHaveLength(2);

    const diffRes = await app.request(`/chat/sessions/${sess.id}/copy/diff`, { headers: h });
    expect(diffRes.status).toBe(200);
    const { diff } = await diffRes.json();
    expect(diff).toContain("route.txt");
    expect(diff).toContain("+route change");
    expect(diff).toContain("second.txt");

    // Per-checkpoint diff returns only that commit's changes.
    const firstDiffRes = await app.request(`/chat/sessions/${sess.id}/copy/diff?commit=${state.checkpoints[1]}`, { headers: h });
    expect(firstDiffRes.status).toBe(200);
    const firstDiff = (await firstDiffRes.json()).diff;
    expect(firstDiff).toContain("route.txt");
    expect(firstDiff).not.toContain("second.txt");

    const secondDiffRes = await app.request(`/chat/sessions/${sess.id}/copy/diff?commit=${state.checkpoints[0]}`, { headers: h });
    expect(secondDiffRes.status).toBe(200);
    const secondDiff = (await secondDiffRes.json()).diff;
    expect(secondDiff).toContain("second.txt");
    expect(secondDiff).not.toContain("route.txt");

    // Any commit not in checkpoints list is a 400 (base commit, short hash, garbage, empty).
    const baseHash = git(workdir, "rev-parse", "HEAD").trim();
    for (const bad of [baseHash, state.checkpoints[0].slice(0, 8), "HEAD", ""]) {
      const badRes = await app.request(`/chat/sessions/${sess.id}/copy/diff?commit=${encodeURIComponent(bad)}`, { headers: h });
      expect(badRes.status, `commit=${bad}`).toBe(400);
    }

    // DELETE session without discardCopy refuses with changedFiles.
    const blockedDel = await app.request(`/chat/sessions/${sess.id}`, { method: "DELETE", headers: h });
    expect(blockedDel.status).toBe(409);
    const blockedBody = await blockedDel.json();
    expect(blockedBody.changedFiles).toBe(2);

    // Hold a turn open: every POST and DELETE on /copy answers 409.
    let release!: () => void;
    const hold = new Promise<void>((r) => { release = r; });
    setChatAgent(async () => { await hold; return { ok: true, text: "done" }; });
    await app.request(`/chat/sessions/${sess.id}/messages`, {
      method: "POST", headers: h, body: JSON.stringify({ body: "hold" }),
    });
    await new Promise((r) => setTimeout(r, 50));

    for (const [method, path] of [
      ["POST", `/chat/sessions/${sess.id}/copy/take-over`],
      ["POST", `/chat/sessions/${sess.id}/copy/update`],
      ["POST", `/chat/sessions/${sess.id}/copy/undo`],
      ["DELETE", `/chat/sessions/${sess.id}/copy`],
    ] as const) {
      const res = await app.request(path, { method, headers: h });
      expect(res.status, `${method} ${path}`).toBe(409);
      expect((await res.json()).error).toMatch(/already running/i);
    }

    release();
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 100));
      const out = await app.request(`/chat/sessions/${sess.id}/output?after=0`, { headers: h });
      if ((await out.json()).status === "idle") break;
    }

    // DELETE session with ?discardCopy=1 removes copy and session.
    const okDel = await app.request(`/chat/sessions/${sess.id}?discardCopy=1`, { method: "DELETE", headers: h });
    expect(okDel.status).toBe(200);
    expect(sandboxExists(chatKey(sess.id))).toBe(false);
    expect(await store.getSession(sess.id)).toBeUndefined();
    expect(readFileSync(join(workdir, "node_modules", "marker.txt"), "utf-8")).toBe("base-marker\n");
  });
});

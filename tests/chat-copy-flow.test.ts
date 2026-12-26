import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, rmSync, existsSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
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
import { runTurn, setChatAgent } from "../src/chat/turns.js";
import { beginWork, finishWork } from "../src/chat/work.js";
import {
  ensureChatCopy,
  chatCopyState,
  chatCopyRewind,
  checkpoint,
  undoLast,
  takeOver,
  updateFromBase,
} from "../src/chat/workspace.js";
import { chatKey, resetSandboxUsageCache, sandboxExists, sandboxPath } from "../src/forge/sandbox.js";

process.env.EMBED_PROVIDER = "fake";

const uniq = (p: string) => `${p}-${Date.now()}-${Math.random().toString(36).slice(2)}`;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf-8" });
}

async function adminHeaders(): Promise<Record<string, string>> {
  const { apiKey } = await createActor({ name: uniq("chat-cf-admin"), kind: "human", role: "admin" });
  return { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
}

async function createRepoProject(repoPath: string, name = "Alpha") {
  const proj = await createProject({ key: uniq("ccf").toLowerCase(), name });
  await db.update(projects).set({ repoPath }).where(eq(projects.id, proj.id));
  return proj;
}

let workdir: string;
let sandboxRoot: string;
let projectId: string;
let otherProjectId: string;

beforeEach(async () => {
  workdir = mkdtempSync(join(tmpdir(), "chat-cf-base-"));
  sandboxRoot = mkdtempSync(join(tmpdir(), "chat-cf-sbx-"));
  process.env.VIBEOPS_SANDBOX_ROOT = sandboxRoot;
  resetSandboxUsageCache();
  git(workdir, "init", "-b", "main");
  git(workdir, "config", "user.email", "owner@example.test");
  git(workdir, "config", "user.name", "Owner");
  git(workdir, "config", "core.autocrlf", "false");
  writeFileSync(join(workdir, "a.txt"), "line1\nline2\nline3\n");
  writeFileSync(join(workdir, "del.txt"), "bye\n");
  writeFileSync(join(workdir, ".gitignore"), "node_modules/\n*.log\n");
  mkdirSync(join(workdir, "node_modules"));
  writeFileSync(join(workdir, "node_modules", "marker.txt"), "base-marker\n");
  git(workdir, "add", "-A");
  git(workdir, "commit", "-m", "base");
  projectId = (await createRepoProject(workdir, "Alpha")).id;
  otherProjectId = (await createProject({ key: uniq("ccf-b").toLowerCase(), name: "Beta" })).id;
});

afterEach(() => {
  setChatAgent(async () => ({ ok: true, text: "default" }));
  delete process.env.VIBEOPS_SANDBOX_ROOT;
  rmSync(workdir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  rmSync(sandboxRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

describe("chat copy flow", () => {
  it("starts from uncommitted changes without touching the project", async () => {
    writeFileSync(join(workdir, "a.txt"), "line1-mod\nline2\nline3\n");
    writeFileSync(join(workdir, "new.txt"), "brand new\n");
    unlinkSync(join(workdir, "del.txt"));
    writeFileSync(join(workdir, "ignored.log"), "skip me\n");

    const statusBefore = git(workdir, "status", "--porcelain=v2", "--untracked-files=all");
    const indexBefore = readFileSync(join(workdir, ".git", "index"));

    const sess = await store.createSession("dirty start", "default", projectId);
    const dir = await ensureChatCopy(sess.id);

    const statusAfter = git(workdir, "status", "--porcelain=v2", "--untracked-files=all");
    const indexAfter = readFileSync(join(workdir, ".git", "index"));
    expect(statusAfter).toBe(statusBefore);
    expect(indexAfter.equals(indexBefore)).toBe(true);

    expect(readFileSync(join(dir, "a.txt"), "utf-8")).toBe("line1-mod\nline2\nline3\n");
    expect(readFileSync(join(dir, "new.txt"), "utf-8")).toBe("brand new\n");
    expect(existsSync(join(dir, "del.txt"))).toBe(false);
    expect(existsSync(join(dir, "ignored.log"))).toBe(false);
    expect(git(dir, "log", "-1", "--format=%s").trim()).toBe("your changes at the start");

    const state = await chatCopyState(sess.id);
    expect(state.exists).toBe(true);
    if (!state.exists) return;
    expect(state.commits).toBe(0);
    expect(state.checkpoints).toEqual([]);
    expect(state.files).toEqual([]);
    expect(state.behind).toBe(false);
    await expect(undoLast(sess.id)).rejects.toThrow(/not a chat checkpoint/i);
  });

  it("take over into a dirty project leaves uncommitted changes, keeps owner's own, and leaves the index", async () => {
    const sess = await store.createSession("dirty takeover", "default", projectId);
    const dir = await ensureChatCopy(sess.id);
    writeFileSync(join(dir, "chat.txt"), "from chat\n");
    await checkpoint(sess.id, "add chat file");

    // Owner makes an uncommitted change and stages a separate file.
    writeFileSync(join(workdir, "owner.txt"), "from owner\n");
    writeFileSync(join(workdir, "staged.txt"), "staged\n");
    git(workdir, "add", "staged.txt");
    const indexBefore = readFileSync(join(workdir, ".git", "index"));
    const cachedBefore = git(workdir, "diff", "--cached", "--name-only");

    await takeOver(sess.id);

    expect(readFileSync(join(workdir, "owner.txt"), "utf-8")).toBe("from owner\n");
    expect(readFileSync(join(workdir, "chat.txt"), "utf-8")).toBe("from chat\n");
    expect(git(workdir, "diff", "--cached", "--name-only")).toBe(cachedBefore);
    expect(readFileSync(join(workdir, ".git", "index")).equals(indexBefore)).toBe(true);

    const state = await chatCopyState(sess.id);
    expect(state.exists).toBe(true);
    if (!state.exists) return;
    expect(state.commits).toBe(0);
    expect(state.files).toEqual([]);
    expect(state.behind).toBe(false);
  });

  it("same line changed on both sides refuses with file names and writes nothing", async () => {
    const sess = await store.createSession("both changed", "default", projectId);
    const dir = await ensureChatCopy(sess.id);
    writeFileSync(join(dir, "a.txt"), "chat-line1\nline2\nline3\n");
    await checkpoint(sess.id, "edit a");

    writeFileSync(join(workdir, "a.txt"), "owner-line1\nline2\nline3\n");
    const statusBefore = git(workdir, "status", "--porcelain=v2");

    let err: unknown;
    try { await takeOver(sess.id); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(Error);
    const msg = (err as Error).message;
    expect(msg).toBe("These files changed in the project as well: a.txt. Update the copy, let the agent resolve it, then take over.");
    expect(msg).not.toMatch(/commit or stash before promoting/i);
    expect(readFileSync(join(workdir, "a.txt"), "utf-8")).toBe("owner-line1\nline2\nline3\n");
    expect(git(workdir, "status", "--porcelain=v2")).toBe(statusBefore);
  });

  it("tracks behind and updates with a new commit, a new uncommitted change, and keeps conflict markers", async () => {
    const sess = await store.createSession("update flow", "default", projectId);
    const dir = await ensureChatCopy(sess.id);
    expect((await chatCopyState(sess.id)).exists && (await chatCopyState(sess.id) as any).behind).toBe(false);

    // New commit in project.
    writeFileSync(join(workdir, "c1.txt"), "commit 1\n");
    git(workdir, "add", "c1.txt");
    git(workdir, "commit", "-m", "c1");
    let st = await chatCopyState(sess.id);
    expect(st.exists && st.behind).toBe(true);

    st = await updateFromBase(sess.id);
    expect(readFileSync(join(dir, "c1.txt"), "utf-8")).toBe("commit 1\n");
    expect(st.exists && st.behind).toBe(false);

    // New uncommitted change in project.
    writeFileSync(join(workdir, "u1.txt"), "uncommitted 1\n");
    st = await chatCopyState(sess.id);
    expect(st.exists && st.behind).toBe(true);

    st = await updateFromBase(sess.id);
    expect(readFileSync(join(dir, "u1.txt"), "utf-8")).toBe("uncommitted 1\n");
    expect(st.exists && st.behind).toBe(false);

    // Conflicting edit on a.txt.
    writeFileSync(join(dir, "a.txt"), "chat-line1\nline2\nline3\n");
    await checkpoint(sess.id, "chat edit a");
    writeFileSync(join(workdir, "a.txt"), "owner-line1\nline2\nline3\n");

    const updated = await updateFromBase(sess.id);
    expect(updated.exists).toBe(true);
    if (!updated.exists) return;
    expect(updated.conflicts).toEqual(["a.txt"]);
    const content = readFileSync(join(dir, "a.txt"), "utf-8");
    expect(content).toContain("<".repeat(7));
    expect(content).toContain(">".repeat(7));
  });

  it("handles binary files and preserves CRLF line endings", async () => {
    const binStart = Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe, 0x80, 0x00]);
    const binChat = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0a, 0xff, 0x10]);
    writeFileSync(join(workdir, "data.bin"), binStart);
    writeFileSync(join(workdir, "crlf.txt"), "one\r\ntwo\r\nthree\r\n");

    const sess = await store.createSession("bin and crlf", "default", projectId);
    const dir = await ensureChatCopy(sess.id);
    expect(readFileSync(join(dir, "data.bin")).equals(binStart)).toBe(true);
    expect(readFileSync(join(dir, "crlf.txt"), "utf-8")).toBe("one\r\ntwo\r\nthree\r\n");

    writeFileSync(join(dir, "data.bin"), binChat);
    writeFileSync(join(dir, "crlf.txt"), "one\r\ntwo-chat\r\nthree\r\n");
    await checkpoint(sess.id, "edit bin and crlf");

    await takeOver(sess.id);
    expect(readFileSync(join(workdir, "data.bin")).equals(binChat)).toBe(true);
    expect(readFileSync(join(workdir, "crlf.txt"), "utf-8")).toBe("one\r\ntwo-chat\r\nthree\r\n");
  });

  it("try again takes files back and keeps earlier answers' files", async () => {
    const { actor } = await createActor({ name: uniq("cf-retry"), kind: "human", role: "admin" });
    const sess = await store.createSession("retry rewind", "default", projectId, "free");
    const copy = sandboxPath(chatKey(sess.id));

    let call = 0;
    setChatAgent(async () => {
      call++;
      if (call === 1) {
        writeFileSync(join(copy, "first.txt"), "first\n");
        return { ok: true, text: "made first" };
      }
      if (call === 2) {
        writeFileSync(join(copy, "second.txt"), "second\n");
        return { ok: true, text: "made second" };
      }
      return { ok: true, text: "retried second" };
    });

    await runTurn(actor, sess.id, "make first");
    await runTurn(actor, sess.id, "make second");
    const msgs = await store.getMessages(sess.id);
    const user2 = msgs.filter((m) => m.role === "user")[1];
    expect(existsSync(join(copy, "first.txt"))).toBe(true);
    expect(existsSync(join(copy, "second.txt"))).toBe(true);

    expect(await chatCopyRewind(sess.id, user2.id)).toEqual({ files: 1, restorable: true });

    await runTurn(actor, sess.id, "retry second", undefined, { replaceFrom: user2.id });
    expect(existsSync(join(copy, "first.txt"))).toBe(true);
    expect(existsSync(join(copy, "second.txt"))).toBe(false);
    expect((await store.getMessages(sess.id)).at(-1)?.body).toBe("retried second");
  });

  it("try again after take over or update keeps the files and adds the one-line note", async () => {
    const { actor } = await createActor({ name: uniq("cf-kept"), kind: "human", role: "admin" });
    const sess = await store.createSession("retry after takeover", "default", projectId, "free");
    const copy = sandboxPath(chatKey(sess.id));

    let call = 0;
    setChatAgent(async () => {
      call++;
      if (call === 1) {
        writeFileSync(join(copy, "kept.txt"), "kept\n");
        return { ok: true, text: "made kept" };
      }
      return { ok: true, text: "retried after" };
    });

    await runTurn(actor, sess.id, "make kept");
    const user1 = (await store.getMessages(sess.id)).find((m) => m.role === "user")!;
    await takeOver(sess.id);
    expect(await chatCopyRewind(sess.id, user1.id)).toEqual({ files: 0, restorable: false });

    await runTurn(actor, sess.id, "retry kept", undefined, { replaceFrom: user1.id });
    expect(existsSync(join(copy, "kept.txt"))).toBe(true);
    const last = (await store.getMessages(sess.id)).at(-1)?.body ?? "";
    expect(last.startsWith("The files of the deleted answers stay in the copy: it was updated or taken over since.")).toBe(true);
  });

  it("leaves out files over 5 MB and more than 2,000 new files and names them in the first note", async () => {
    writeFileSync(join(workdir, "big.bin"), Buffer.alloc(5 * 1024 * 1024 + 1, 0x41));
    const sess = await store.createSession("skip big", "default", projectId);
    const work = await beginWork(sess.id, projectId);
    expect(existsSync(join(work.copy, "big.bin"))).toBe(false);
    const fin = await finishWork(sess.id, work, "turn 1");
    expect(fin.note).toContain("big.bin");

    const manyDir = join(workdir, "many");
    mkdirSync(manyDir, { recursive: true });
    for (let i = 0; i < 2002; i++) {
      writeFileSync(join(manyDir, `f-${String(i).padStart(4, "0")}.txt`), "x");
    }
    const sess2 = await store.createSession("skip many", "default", projectId);
    const work2 = await beginWork(sess2.id, projectId);
    expect(existsSync(join(work2.copy, "many", "f-2001.txt"))).toBe(false);
    const fin2 = await finishWork(sess2.id, work2, "turn 1");
    expect(fin2.note).toContain("many/f-2000.txt");
    expect(fin2.note).toContain("many/f-2001.txt");
  });

  it("PATCH move refuses 409 with changes and discards an empty copy; DELETE handles discardCopy=1", async () => {
    const h = await adminHeaders();

    // Empty copy -> silently discarded and move succeeds.
    const cleanSess = await store.createSession("move clean", "default", projectId);
    await ensureChatCopy(cleanSess.id);
    const moveClean = await app.request(`/chat/sessions/${cleanSess.id}`, {
      method: "PATCH",
      headers: h,
      body: JSON.stringify({ projectId: otherProjectId }),
    });
    expect(moveClean.status).toBe(200);
    expect(sandboxExists(chatKey(cleanSess.id))).toBe(false);

    // Copy with changes -> 409 naming project and count.
    const dirtySess = await store.createSession("move dirty", "default", projectId);
    const dir = await ensureChatCopy(dirtySess.id);
    writeFileSync(join(dir, "changed.txt"), "c\n");
    await checkpoint(dirtySess.id, "change");

    const moveDirty = await app.request(`/chat/sessions/${dirtySess.id}`, {
      method: "PATCH",
      headers: h,
      body: JSON.stringify({ projectId: otherProjectId }),
    });
    expect(moveDirty.status).toBe(409);
    expect((await moveDirty.json()).error).toBe(
      "This chat has a copy of Alpha with 1 changed file. Take them over or throw them away first.",
    );

    // DELETE without discardCopy fails; with discardCopy=1 succeeds.
    const delBlocked = await app.request(`/chat/sessions/${dirtySess.id}`, { method: "DELETE", headers: h });
    expect(delBlocked.status).toBe(409);
    const delOk = await app.request(`/chat/sessions/${dirtySess.id}?discardCopy=1`, { method: "DELETE", headers: h });
    expect(delOk.status).toBe(200);
    expect(sandboxExists(chatKey(dirtySess.id))).toBe(false);
  });
});

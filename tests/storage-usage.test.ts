import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { existsSync, mkdtempSync, mkdirSync, utimesSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";

const fsHook = vi.hoisted(() => ({ pauseReaddir: null as (() => Promise<void>) | null }));
vi.mock("node:fs/promises", async (orig) => {
  const real = await orig<typeof import("node:fs/promises")>();
  return {
    ...real,
    readdir: async (p: string, o?: Parameters<typeof real.readdir>[1]) => {
      if (fsHook.pauseReaddir && String(p).endsWith("data")) {
        const fn = fsHook.pauseReaddir;
        fsHook.pauseReaddir = null;
        await fn();
      }
      return (real.readdir as any)(p, o);
    },
  };
});

import { app } from "../src/api/app.js";
import { db } from "../src/db/client.js";
import { forgeRuns, projects } from "../src/db/schema.js";
import { createActor } from "../src/services/actors.js";
import { createProject } from "../src/services/projects.js";
import { createTicket, updateTicket } from "../src/services/tickets.js";
import { getTicket } from "../src/services/history.js";
import { setSetting, deleteSetting } from "../src/services/settings.js";
import { cleanUp, keepSandboxDays, resetStorageCache, storageCounting, storageUsage, sweepOldSandboxes } from "../src/services/storage.js";
import * as store from "../src/chat/store.js";
import { ensureChatCopy, sweepIdleChatCopies } from "../src/chat/workspace.js";
import { ensureSandbox, forgeCommit, resetSandboxUsageCache, sandboxExists, sandboxPath } from "../src/forge/sandbox.js";

process.env.EMBED_PROVIDER = "fake";

const DAY = 86_400_000;
const uniq = (p: string) => `${p}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
const git = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf-8" });
const put = (path: string, bytes: number) => { mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, "x".repeat(bytes)); };

let workdir: string;
let sandboxRoot: string;
let fakeHome: string;
let fakeTmp: string;
let projectId: string;
let adminId: string;
let adminH: Record<string, string>;

beforeEach(async () => {
  workdir = mkdtempSync(join(tmpdir(), "storage-base-"));
  sandboxRoot = mkdtempSync(join(tmpdir(), "storage-sbx-"));
  fakeHome = mkdtempSync(join(tmpdir(), "storage-home-"));
  fakeTmp = mkdtempSync(join(tmpdir(), "storage-tmp-"));
  vi.stubEnv("VIBEOPS_SANDBOX_ROOT", sandboxRoot);
  for (const k of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(k, fakeTmp); // the sweep of leftovers never looks into the real one
  git(workdir, "init", "-b", "main");
  git(workdir, "config", "user.email", "owner@example.test");
  git(workdir, "config", "user.name", "Owner");
  writeFileSync(join(workdir, "readme.md"), "base\n");
  git(workdir, "add", "-A");
  git(workdir, "commit", "-m", "base");
  const proj = await createProject({ key: uniq("sto").toLowerCase(), name: "Storage" });
  await db.update(projects).set({ repoPath: workdir }).where(eq(projects.id, proj.id));
  projectId = proj.id;
  const { actor, apiKey } = await createActor({ name: uniq("sto-admin"), kind: "human", role: "admin" });
  adminId = actor.id;
  adminH = { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
  resetSandboxUsageCache();
  resetStorageCache();
});

afterEach(() => {
  vi.unstubAllEnvs();
  for (const d of [workdir, sandboxRoot, fakeHome, fakeTmp]) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

async function closedTicketSandbox(opts: { dirty?: boolean; status?: "open" | "closed"; running?: boolean } = {}): Promise<string> {
  const ticket = await createTicket(adminId, { projectId, title: uniq("work") });
  const sp = await ensureSandbox(workdir, ticket.id);
  writeFileSync(join(sp, "work.txt"), "committed work\n");
  await forgeCommit(ticket.id, "work");
  if (opts.dirty) writeFileSync(join(sp, "readme.md"), "changed after the last commit\n");
  if (opts.running) {
    await db.insert(forgeRuns).values({
      id: randomUUID(), ticketId: ticket.id, status: "running", stage: "work",
      planAgent: "x", workAgent: "x", reviewAgent: "x", startedAt: new Date(), finishedAt: null,
    });
  }
  if ((opts.status ?? "closed") === "closed") await updateTicket(adminId, ticket.id, (await getTicket(ticket.id)).version, { status: "closed" });
  return ticket.id;
}

const branchKept = (id: string) => git(workdir, "branch", "--list", `forge/${id}`).trim().length > 0;

describe("storage sizes", () => {
  it("counts each part of a made up home, in its own temporary folder", async () => {
    vi.stubEnv("VIBEOPS_HOME", fakeHome);
    vi.stubEnv("VIBEOPS_ATTACHMENTS_DIR", join(fakeHome, "att"));
    const home = join(fakeHome, ".vibeops");
    put(join(home, "data", "base", "f"), 1000);
    put(join(home, "data.good-1", "f"), 500);
    put(join(home, "runs", "a.log"), 200);
    put(join(home, "logs", "b.log"), 100);
    put(join(home, "models", "m.bin"), 300);
    put(join(fakeHome, "att", "p.png"), 50);
    put(join(sandboxRoot, randomUUID(), "f"), 700);
    put(join(sandboxRoot, "chat", randomUUID(), "f"), 400);
    put(join(fakeTmp, `vibeops-worker-home-${randomUUID()}`, "f"), 60);
    put(join(fakeTmp, "vibeops-worker-home", "f"), 9999); // not a name VibeOps makes

    const first = storageUsage();
    expect(first.state).toBe("counting");
    await storageCounting();
    const done = storageUsage();

    expect(done.state).toBe("ready");
    const sizes = Object.fromEntries(done.parts.map((p) => [p.key, p.bytes]));
    expect(sizes).toEqual({
      database: 1000, "database-copies": 500, sandboxes: 700, "chat-copies": 400,
      logs: 300, attachments: 50, leftovers: 60, models: 300,
    });
    expect(done.freeBytes).toBeGreaterThan(0);
    expect(done.totalBytes).toBeGreaterThan(0);
  });

  it("answers at once while it counts, and only an admin may ask", async () => {
    const member = await createActor({ name: uniq("sto-member"), kind: "agent" });
    expect((await app.request("/system/storage")).status).toBe(401);
    expect((await app.request("/system/storage", { headers: { Authorization: `Bearer ${member.apiKey}` } })).status).toBe(403);
    expect((await app.request("/system/storage/cleanup", { method: "POST", headers: { Authorization: `Bearer ${member.apiKey}` } })).status).toBe(403);

    const counting = await app.request("/system/storage", { headers: adminH });
    expect(counting.status).toBe(200);
    expect((await counting.json()).state).toBe("counting");
    await storageCounting();
    const ready = await (await app.request("/system/storage", { headers: adminH })).json();
    expect(ready.state).toBe("ready");
    expect(ready.parts.map((p: { key: string }) => p.key)).toEqual([
      "database", "database-copies", "sandboxes", "chat-copies", "logs", "attachments", "leftovers", "models",
    ]);
  });

  it("clean up now says what it freed", async () => {
    const res = await app.request("/system/storage/cleanup", { method: "POST", headers: adminH });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(Object.keys(body.freed).sort()).toEqual(["chatCopiesBytes", "leftoversBytes", "sandboxesBytes"]);
    expect(typeof body.totalBytes).toBe("number");
  });

  it("clean up takes the read-only copies a killed server left behind", async () => {
    const [old, fresh] = ["old-view", "fresh-view"].map((n) => join(sandboxRoot, "views", n));
    put(join(old, "f"), 10);
    put(join(fresh, "f"), 10);
    const past = new Date(Date.now() - 25 * 3_600_000);
    utimesSync(old, past, past);
    await cleanUp();
    expect(existsSync(old)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
  });

  it("a count that began before cleanUp does not store its old sizes", async () => {
    vi.stubEnv("VIBEOPS_HOME", fakeHome);
    vi.stubEnv("VIBEOPS_ATTACHMENTS_DIR", join(fakeHome, "att"));
    const home = join(fakeHome, ".vibeops");
    put(join(home, "data", "f"), 100);
    put(join(home, "models", "m"), 500);

    let entered!: () => void;
    let release!: () => void;
    const hit = new Promise<void>((r) => { entered = r; });
    const gate = new Promise<void>((r) => { release = r; });
    fsHook.pauseReaddir = async () => { entered(); await gate; };

    expect(storageUsage().state).toBe("counting");
    await hit;
    await cleanUp();
    put(join(home, "models", "m2"), 700);
    release();
    await new Promise((r) => setTimeout(r, 50));

    const next = storageUsage();
    expect(next.state).toBe("counting");
    await storageCounting();
    const ready = storageUsage();
    expect(ready.state).toBe("ready");
    expect(ready.parts.find((p) => p.key === "models")?.bytes).toBe(1200);
  });
});

describe("sandboxes of closed tickets", () => {
  it("removes the sandbox of a ticket closed for 8 days and keeps its branch", async () => {
    const id = await closedTicketSandbox();
    const r = await sweepOldSandboxes(7, Date.now() + 8 * DAY);
    expect(r.discarded).toEqual([id]);
    expect(r.bytes).toBeGreaterThan(0);
    expect(sandboxExists(id)).toBe(false);
    expect(branchKept(id)).toBe(true);
  });

  it("keeps the sandbox of a ticket closed for 6 days", async () => {
    const id = await closedTicketSandbox();
    expect((await sweepOldSandboxes(7, Date.now() + 6 * DAY)).discarded).toEqual([]);
    expect(sandboxExists(id)).toBe(true);
  });

  it("keeps one with uncommitted changes, one with a running run and one of an open ticket", async () => {
    const dirty = await closedTicketSandbox({ dirty: true });
    const running = await closedTicketSandbox({ running: true });
    const open = await closedTicketSandbox({ status: "open" });
    const r = await sweepOldSandboxes(7, Date.now() + 30 * DAY);
    expect(r.discarded).toEqual([]);
    for (const id of [dirty, running, open]) expect(sandboxExists(id), id).toBe(true);
    expect(sandboxPath(dirty)).toContain(sandboxRoot);
  });

  it("does nothing when keepSandboxDays is 0, and the setting defaults to 7", async () => {
    const id = await closedTicketSandbox();
    expect((await sweepOldSandboxes(0, Date.now() + 30 * DAY)).discarded).toEqual([]);
    expect(sandboxExists(id)).toBe(true);
    expect(await keepSandboxDays()).toBe(7);
    await setSetting("forge.keepSandboxDays", "0");
    try { expect(await keepSandboxDays()).toBe(0); } finally { await deleteSetting("forge.keepSandboxDays"); }
  });
});

describe("copies of chats", () => {
  it("removes the copy of a chat not used for 30 days that has no changes of its own, and the next use makes it again", async () => {
    const sess = await store.createSession("idle chat", "default", projectId);
    const copy = await ensureChatCopy(sess.id);
    expect(copy).toContain(sandboxRoot);
    const r = await sweepIdleChatCopies(30, Date.now() + 31 * DAY);
    expect(r.removed).toEqual([sess.id]);
    expect(await ensureChatCopy(sess.id)).toBe(copy);
  });

  it("keeps a copy used within 30 days, and one that has changes", async () => {
    const used = await store.createSession("busy chat", "default", projectId);
    await ensureChatCopy(used.id);
    expect((await sweepIdleChatCopies(30, Date.now() + 29 * DAY)).removed).toEqual([]);

    const changed = await store.createSession("changed chat", "default", projectId);
    const copy = await ensureChatCopy(changed.id);
    writeFileSync(join(copy, "mine.txt"), "my own change\n");
    const r = await sweepIdleChatCopies(30, Date.now() + 90 * DAY);
    expect(r.removed).not.toContain(changed.id);
    expect(r.removed).toContain(used.id);
  });
});

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readlinkSync, rmdirSync, unlinkSync, symlinkSync, statSync, readdirSync, rmSync, cpSync, copyFileSync, readFileSync, writeFileSync, lstatSync, realpathSync, statfsSync } from "node:fs";
import { dirname, join, resolve, isAbsolute, normalize, relative, parse, sep } from "node:path";
import { homedir, tmpdir } from "node:os";
import { randomBytes } from "node:crypto";
import { readdir, readlink, rm, stat } from "node:fs/promises";
import { ConflictError } from "../services/errors.js";
import { getSetting } from "../services/settings.js";
import { redactSecrets } from "./redact.js";
import { vibeopsHome } from "../runtime/home.js";
import { GIT_MISSING, gitErrorText } from "../runtime/git-check.js";
import { restoreAgyHook } from "./agy-hook.js";
import { hooksDisabledArgs, rememberHooksUse } from "./sentinel.js";

export function attachmentsDir(): string {
  return process.env.VIBEOPS_ATTACHMENTS_DIR ?? join(homedir(), ".vibeops", "attachments");
}

// Candidate deps dirs to link from the base repo into a sandbox, so work agents
// (fresh worktree, no install) can run tests without a full npm install per ticket.
export const DEPS_DIRS = ["node_modules", join("app", "node_modules")];
const APP_DEPS = join("app", "node_modules");

// Repo-relative folders only: an absolute or ".." entry could link or delete outside the repo.
function parseRelDirs(setting: string | null): string[] | null {
  if (setting === null) return null;
  try {
    const parsed: unknown = JSON.parse(setting);
    if (!Array.isArray(parsed)) return null;
    const dirs = parsed.map((d) => typeof d === "string" ? normalize(d).replace(/[\\/]+$/, "") : "");
    if (dirs.every((d) => d && d !== "." && !d.includes(":") && !isAbsolute(d) && !d.split(/[\\/]/).includes(".."))) return dirs;
  } catch { /* fall through */ }
  return null;
}

// forge.depsDirs.<projectId>: folders to link; unset or invalid -> DEPS_DIRS.
export function resolveDepsDirs(setting: string | null): string[] {
  return parseRelDirs(setting) ?? DEPS_DIRS;
}

// forge.frontendDeps.<projectId>: folders to copy instead of link; unset or invalid -> forge.frontendDeps "true" copies app/node_modules.
export function resolveFrontendDeps(projectSetting: string | null, globalSetting: string | null): string[] {
  return parseRelDirs(projectSetting) ?? (globalSetting === "true" ? [APP_DEPS] : []);
}

// Every folder ever linked into a sandbox, so cleanup unlinks it even if forge.depsDirs changed since.
function linksManifest(ticketId: string): string {
  return `${sandboxPath(ticketId)}.links.json`;
}
function linkedDirs(ticketId: string): string[] {
  let recorded: string[] = [];
  try { recorded = JSON.parse(readFileSync(linksManifest(ticketId), "utf-8")); } catch { /* none recorded */ }
  return [...new Set([...DEPS_DIRS, ...recorded])];
}

const DIFF_CAP = 150_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const CHAT_PREFIX = "chat:";
const CHAT_BRANCH_PREFIX = "vibeops/chat-";

export function assertTicketId(id: string): void {
  if (!UUID.test(id)) throw new Error(`invalid ticket id "${id}"`);
}

export function isChatKey(key: string): boolean {
  return key.startsWith(CHAT_PREFIX);
}

export function chatKey(sessionId: string): string {
  if (!UUID.test(sessionId)) throw new Error(`invalid chat id "${sessionId}"`);
  return `${CHAT_PREFIX}${sessionId}`;
}

function assertKey(key: string): void {
  if (isChatKey(key)) {
    const id = key.slice(CHAT_PREFIX.length);
    if (!UUID.test(id)) throw new Error(`invalid chat id "${id}"`);
  } else {
    assertTicketId(key);
  }
}

export function sandboxRoot(): string {
  return process.env.VIBEOPS_SANDBOX_ROOT ?? join(vibeopsHome(), ".vibeops", "sandbox");
}

function readDiskSpaceDefault(path: string): { freeBytes: number; totalBytes: number } {
  let p = resolve(path);
  while (!existsSync(p) && dirname(p) !== p) p = dirname(p);
  const s = statfsSync(p);
  return { freeBytes: s.bavail * s.bsize, totalBytes: s.blocks * s.bsize };
}

export const diskSpaceReader = { read: readDiskSpaceDefault };

export class DiskFullError extends Error {}

export function checkSandboxDisk(minBytes: number): { root: string; freeBytes: number; totalBytes: number; ok: boolean } {
  const root = sandboxRoot();
  const { freeBytes, totalBytes } = diskSpaceReader.read(root);
  return { root, freeBytes, totalBytes, ok: freeBytes >= minBytes };
}

export function diskFullMessage(d: { root: string; freeBytes: number }, minBytes: number): string {
  const mb = (b: number) => Math.floor(b / 1024 / 1024);
  return `disk full: ${mb(d.freeBytes)} MB free on ${d.root}, need ${mb(minBytes)} MB; free space or set VIBEOPS_SANDBOX_ROOT`;
}

export function sandboxPathIn(root: string, ticketId: string): string {
  assertKey(ticketId);
  if (isChatKey(ticketId)) return join(root, "chat", ticketId.slice(CHAT_PREFIX.length));
  return join(root, ticketId);
}

export function sandboxPath(ticketId: string): string {
  return sandboxPathIn(sandboxRoot(), ticketId);
}

export function branchName(ticketId: string): string {
  assertKey(ticketId);
  if (isChatKey(ticketId)) return `${CHAT_BRANCH_PREFIX}${ticketId.slice(CHAT_PREFIX.length, CHAT_PREFIX.length + 8)}`;
  return `forge/${ticketId}`;
}

export function sandboxExists(ticketId: string): boolean {
  return existsSync(sandboxPath(ticketId));
}

// True if the on-disk sandbox is a live git worktree (has a `.git` file linking
// it to the base repo). An orphan left by a failed removal (partial tree missing
// .git) or an interrupted run (empty dir) has none. Cheap discriminator so the
// backlog sweep can skip a directory git has no record of instead of running
// worktree commands against it and aborting.
export function isLiveWorktree(ticketId: string): boolean {
  return existsSync(join(sandboxPath(ticketId), ".git"));
}

// On-disk sandbox ticket ids (UUID-named dirs under the sandbox root). Used by the
// manual backlog-cleanup pass. Missing root => [].
export function listSandboxTicketIds(): string[] {
  try {
    return readdirSync(sandboxRoot(), { withFileTypes: true })
      .filter((e) => e.isDirectory() && UUID.test(e.name))
      .map((e) => e.name);
  } catch {
    return [];
  }
}

export function listChatCopyIds(): string[] {
  try {
    return readdirSync(join(sandboxRoot(), "chat"), { withFileTypes: true })
      .filter((e) => e.isDirectory() && UUID.test(e.name))
      .map((e) => e.name);
  } catch {
    return [];
  }
}

// Real bytes a discard would reclaim: sum of file sizes under the sandbox, NEVER
// descending a junction/symlink (readlink succeeds). Skipping links excludes the
// shared root node_modules junction (counted once in the base, not reclaimed) and
// still counts a real frontendDeps app/node_modules copy (genuinely reclaimed).
export async function sandboxSizeBytes(ticketId: string): Promise<number> {
  let total = 0;
  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => null);
    if (!entries) return;
    for (const e of entries) {
      const full = join(dir, e.name);
      if (await isLinkAsync(full)) continue;
      if (e.isDirectory()) await walk(full);
      else { try { total += (await stat(full)).size; } catch { /* vanished mid-walk */ } }
    }
  };
  await walk(sandboxPath(ticketId));
  return total;
}

export const SANDBOX_USAGE_TTL_MS = 5 * 60 * 1000;
type SandboxUsage = { ticketId: string; bytes: number }[];
let usageCache: { at: number; root: string; sandboxes: SandboxUsage } | null = null;
let usageInflight: Promise<SandboxUsage> | null = null;

export function resetSandboxUsageCache(): void {
  usageCache = null;
  usageInflight = null;
}

// Per-sandbox sizes for the usage route. Result is cached for SANDBOX_USAGE_TTL_MS; concurrent
// callers share one in-flight measurement; a failed measurement is not cached.
export function sandboxUsage(): Promise<SandboxUsage> {
  const root = sandboxRoot();
  if (usageCache && usageCache.root === root && Date.now() - usageCache.at < SANDBOX_USAGE_TTL_MS) {
    return Promise.resolve(usageCache.sandboxes);
  }
  if (usageInflight) return usageInflight;
  usageInflight = (async () => {
    const sandboxes: SandboxUsage = [];
    for (const ticketId of listSandboxTicketIds()) sandboxes.push({ ticketId, bytes: await sandboxSizeBytes(ticketId) });
    usageCache = { at: Date.now(), root, sandboxes };
    return sandboxes;
  })().finally(() => { usageInflight = null; });
  return usageInflight;
}

// Delete an orphan sandbox dir (no .git, git has no record) and return bytes
// reclaimed -- ONLY if no reparse point exists anywhere inside; returns null if a
// link is found, so the caller leaves and reports it. The recursive link scan IS the
// guard: a forced recursive delete once followed a node_modules junction into the
// base repo and destroyed it. lstat/readlink every entry, never descend a link.
export function deleteOrphanIfLinkFree(ticketId: string): number | null {
  const root = sandboxPath(ticketId);
  let bytes = 0;
  const scan = (dir: string): boolean => {
    let entries: import("node:fs").Dirent[];
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return false; }
    for (const e of entries) {
      const full = join(dir, e.name);
      if (isLink(full)) return true;
      if (e.isDirectory()) { if (scan(full)) return true; }
      else { try { bytes += statSync(full).size; } catch { /* vanished mid-walk */ } }
    }
    return false;
  };
  if (scan(root)) return null;
  rmSync(root, { recursive: true, force: true });
  rmSync(linksManifest(ticketId), { force: true });
  return bytes;
}

// Arg-vector git, never shell. Returns code+combined output; callers decide what's fatal.
export function git(cwd: string, ...args: string[]): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    // quotepath off: a quoted non-ASCII name matches no planned file and no checkout.
    const child = spawn("git", ["-c", "core.quotepath=false", ...args], { cwd, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let out = "";
    const cap = (d: string) => { if (out.length < DIFF_CAP) out += d; };
    child.stdout?.setEncoding("utf-8");
    child.stderr?.setEncoding("utf-8");
    child.stdout?.on("data", cap);
    child.stderr?.on("data", cap);
    child.on("close", (code) => resolve({ code: code ?? 1, out: out.slice(0, DIFF_CAP) }));
    child.on("error", (e) => resolve({ code: 1, out: gitErrorText(e, cwd) }));
  });
}

export async function must(cwd: string, ...args: string[]): Promise<string> {
  const { code, out } = await git(cwd, ...args);
  // A conflict and no plain error: its text reaches the person.
  if (out === GIT_MISSING) throw new ConflictError(out);
  if (code !== 0) throw new Error(`git ${args[0]} failed: ${out.trim()}`);
  return out;
}

// True if p is a junction/symlink (readlink succeeds), false for a real dir or missing path.
export function isLink(p: string): boolean {
  try { readlinkSync(p); return true; } catch { return false; }
}

async function isLinkAsync(p: string): Promise<boolean> {
  try { await readlink(p); return true; } catch { return false; }
}

// Link (or copy, when frontendDeps) base repo deps into the sandbox.
// Never throws — a missing/failed link just means the work agent can't run tests, not a broken sandbox.
export function linkDeps(workdir: string, ticketId: string, frontendDeps: boolean | string[] = false, depsDirs: string[] = DEPS_DIRS): void {
  const sbx = sandboxPath(ticketId);
  const copy = frontendDeps === true ? [APP_DEPS] : frontendDeps === false ? [] : frontendDeps;
  const linked: string[] = [];
  for (const rel of new Set([...depsDirs, ...copy])) {
    const src = resolve(join(workdir, rel));
    const dest = join(sbx, rel);
    if (!existsSync(src)) continue;
    if (existsSync(dest)) {
      // Reconcile an existing dest with the current mode. Only a copy folder
      // converts: frontendDeps wants a real copy, but an earlier off-mode run left
      // a junction. Drop the junction (link-safe rmdir, never a recursive delete)
      // so the copy branch below runs. An off-mode real copy is left as-is -- a
      // copy never leaks, and deleting it for disk isn't worth the risk here.
      if (!(copy.includes(rel) && isLink(dest))) continue;
      try { dropLink(dest); } catch (e) {
        console.warn(`linkDeps: failed to unlink ${rel} for reconcile: ${String(e)}`);
        continue;
      }
    }
    try {
      mkdirSync(dirname(dest), { recursive: true });
      if (copy.includes(rel)) {
        // Real per-sandbox copy (deref links) so vite's config-loader ".vite-temp"
        // and any tool cache write lands here, not through a junction into the base.
        // ponytail: full deref copy -- disk-hungry, paid only when forge.frontendDeps
        // is set. Upgrade path: per-package junction overlay if disk ever bites.
        cpSync(src, dest, { recursive: true, dereference: true });
      } else {
        symlinkSync(src, dest, process.platform === "win32" ? "junction" : "dir");
        linked.push(rel);
      }
    } catch (e) {
      console.warn(`linkDeps: failed to link ${rel}: ${String(e)}`);
    }
  }
  if (linked.length) writeFileSync(linksManifest(ticketId), JSON.stringify([...new Set([...linkedDirs(ticketId), ...linked])]));
}

// Remove only the links created by linkDeps, never a real directory.
// Detection: readlink succeeds on junctions/symlinks, throws (EINVAL/ENOENT) on real dirs or missing paths.
export function unlinkDeps(ticketId: string): void {
  const sbx = sandboxPath(ticketId);
  for (const rel of linkedDirs(ticketId)) {
    const dest = join(sbx, rel);
    try {
      readlinkSync(dest);
      dropLink(dest);
    } catch {
      // not a link (real dir, or doesn't exist) — leave it alone
    }
  }
}

// Removing the LINK, not its target, needs a different call per platform: a Windows
// junction is a directory (rmdir), a POSIX symlink is not (unlink, and rmdir on one
// fails ENOTDIR). The old code used rmdir everywhere, which worked on Windows and
// left every sandbox link in place on Linux — the cause of the ENOTDIR and EEXIST
// failures, and of base node_modules being destroyed when cleanup fell through to a
// recursive delete.
export function dropLink(dest: string): void {
  if (process.platform === "win32") rmdirSync(dest);
  else unlinkSync(dest);
}

function ignoreForgeDir(tree: string): void {
  const dir = join(tree, ".forge");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, ".gitignore"), "*\n");
}

export async function ensureSandbox(workdir: string, ticketId: string, frontendDeps: boolean | string[] = false, depsDirs: string[] = DEPS_DIRS, minFreeBytes?: number): Promise<string> {
  const path = sandboxPath(ticketId);
  if (existsSync(path)) {
    ignoreForgeDir(path);
    linkDeps(workdir, ticketId, frontendDeps, depsDirs);
    return path;
  }
  if (minFreeBytes !== undefined) {
    const disk = checkSandboxDisk(minFreeBytes);
    if (!disk.ok) throw new DiskFullError(diskFullMessage(disk, minFreeBytes));
  }
  const branch = branchName(ticketId);
  const attach = await git(workdir, "worktree", "add", path, branch);
  if (attach.code !== 0) {
    await must(workdir, "worktree", "add", path, "-b", branch);
    // Promote compares against this; `git branch -D` removes the section.
    const base = await currentBranch(workdir);
    if (base) await git(workdir, "config", `branch.${branch}.vibeopsbase`, base);
  }
  ignoreForgeDir(path);
  linkDeps(workdir, ticketId, frontendDeps, depsDirs);
  return path;
}

// null on a detached HEAD.
export async function currentBranch(workdir: string): Promise<string | null> {
  const { code, out } = await git(workdir, "symbolic-ref", "--short", "-q", "HEAD");
  return code === 0 ? out.trim() : null;
}

export function gitRaw(
  cwd: string,
  args: string[],
  opts?: { env?: NodeJS.ProcessEnv; input?: Buffer | string },
): Promise<{ code: number; out: Buffer; err: string }> {
  return new Promise((resolve) => {
    const child = spawn("git", ["-c", "core.quotepath=false", ...args], {
      cwd,
      env: opts?.env ? { ...process.env, ...opts.env } : process.env,
      stdio: [opts?.input !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const outChunks: Buffer[] = [];
    let err = "";
    child.stdout?.on("data", (d: Buffer) => outChunks.push(d));
    child.stderr?.setEncoding("utf-8");
    child.stderr?.on("data", (d: string) => { if (err.length < DIFF_CAP) err += d; });
    child.on("close", (code) => resolve({ code: code ?? 1, out: Buffer.concat(outChunks), err: err.slice(0, DIFF_CAP) }));
    child.on("error", (e) => resolve({ code: 1, out: Buffer.alloc(0), err: gitErrorText(e, cwd) }));
    if (opts?.input !== undefined) {
      child.stdin?.on("error", () => {});
      child.stdin?.end(opts.input);
    }
  });
}

export async function getBranchConfig(workdir: string, key: string, name: string): Promise<string | null> {
  const { code, out } = await git(workdir, "config", "--get", `branch.${branchName(key)}.${name}`);
  return code === 0 ? out.replace(/\r?\n$/, "") : null;
}

export async function getBranchConfigAll(workdir: string, key: string, name: string): Promise<string[]> {
  const { code, out } = await git(workdir, "config", "--get-all", `branch.${branchName(key)}.${name}`);
  return code === 0 ? out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean) : [];
}

export async function setBranchConfig(workdir: string, key: string, name: string, value: string): Promise<void> {
  await git(workdir, "config", `branch.${branchName(key)}.${name}`, value);
}

export async function addBranchConfig(workdir: string, key: string, name: string, value: string): Promise<void> {
  await git(workdir, "config", "--add", `branch.${branchName(key)}.${name}`, value);
}

export async function unsetBranchConfig(workdir: string, key: string, name: string): Promise<void> {
  await git(workdir, "config", "--unset-all", `branch.${branchName(key)}.${name}`);
}

export async function sandboxBaseBranch(workdir: string, ticketId: string): Promise<string | null> {
  return getBranchConfig(workdir, ticketId, "vibeopsbase");
}

export type ViewStage = "plan" | "review" | "explain";

export function viewsRoot(): string {
  return join(sandboxRoot(), "views");
}

// A read-only copy goes when its stage ends. One that a lock or a killed server left behind goes after a day.
// ponytail: by age, a copy has no record of its owner; a register of live copies is the way if a stage ever runs longer than 24 hours.
export async function sweepOldViews(now = Date.now()): Promise<number> {
  let removed = 0;
  for (const name of existsSync(viewsRoot()) ? readdirSync(viewsRoot()) : []) {
    const path = join(viewsRoot(), name);
    try {
      if (now - statSync(path).mtimeMs < 24 * 60 * 60 * 1000) continue;
      await rm(path, { recursive: true, force: true });
      removed++;
    } catch { /* still locked: tried again the next day */ }
  }
  return removed;
}

export async function viewDepsDirs(projectId: string): Promise<string[]> {
  const dirs = resolveDepsDirs(await getSetting(`forge.depsDirs.${projectId}`));
  const copy = resolveFrontendDeps(await getSetting(`forge.frontendDeps.${projectId}`), await getSetting("forge.frontendDeps"));
  return [...new Set([...dirs, ...copy])];
}

// Throwaway detached checkout for stages that must only READ code. Removing it
// is what discards any edits. The agent may create links inside it; the
// fallback delete relies on rmSync removing a link without following it
// (pinned by the link-survival tests).
export async function withReadOnlyView<T>(
  workdir: string, ticketId: string, stage: ViewStage, ref: string,
  fn: (viewPath: string) => Promise<T>,
  deps: string[] = [],
): Promise<{ result: T; strayPaths: string[] }> {
  assertTicketId(ticketId);
  mkdirSync(viewsRoot(), { recursive: true });
  const path = join(viewsRoot(), `${ticketId}-${stage}-${randomBytes(4).toString("hex")}`);
  await must(workdir, "worktree", "add", "--detach", path, ref);
  const linked: string[] = [];
  try {
    for (const rel of deps) {
      const src = resolve(join(workdir, rel));
      const dest = join(path, rel);
      if (!existsSync(src) || existsSync(dest)) continue;
      try {
        mkdirSync(dirname(dest), { recursive: true });
        symlinkSync(src, dest, process.platform === "win32" ? "junction" : "dir");
        linked.push(rel);
      } catch (e) {
        console.warn(`withReadOnlyView: failed to link ${rel}: ${String(e)}`);
      }
    }
    const result = await fn(path);
    const { code, out } = await git(path, "status", "--porcelain", ...without(linked));
    const strayPaths = code !== 0
      ? ["(git status failed in the read-only copy)"]
      : out.split("\n").map((l) => l.slice(3).trim()).filter(Boolean);
    return { result, strayPaths };
  } finally {
    for (const rel of linked) {
      const dest = join(path, rel);
      try { readlinkSync(dest); dropLink(dest); } catch { /* already gone or not a link */ }
    }
    // Never delete through a link that could not be taken away: the packages behind it are the project's own.
    const stuck = linked.filter((rel) => { try { readlinkSync(join(path, rel)); return true; } catch { return false; } });
    if (stuck.length) {
      console.warn(`withReadOnlyView: ${path} stays, its link ${stuck.join(", ")} could not be removed`);
    } else {
      await git(workdir, "worktree", "remove", "--force", path);
      try { rmSync(path, { recursive: true, force: true }); } catch {}
    }
    await git(workdir, "worktree", "prune");
  }
}

// A shell redirect such as `2>nul` from Git Bash creates a real file named "nul",
// which Windows git cannot index ("short read while indexing nul"), so `add -A`
// fails the whole run. Such files are never work, so delete untracked ones first.
const RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

export async function dropReservedNames(path: string): Promise<string[]> {
  const { out } = await git(path, "ls-files", "--others", "--exclude-standard", "-z");
  const dropped = out.split("\0").filter((f) => f && RESERVED_NAME.test(f.split("/").pop() ?? ""));
  for (const f of dropped) {
    const abs = resolve(path, f);
    rmSync(process.platform === "win32" ? `\\\\?\\${abs}` : abs, { force: true });
  }
  return dropped;
}

const DEFAULT_COMMIT_IDENTITY = "VibeOps <367770548+vibeops-official@users.noreply.github.com>";
const COMMIT_IDENTITY_RE = /^\s*([^<>]+?)\s*<([^<>\s]+@[^<>\s]+)>\s*$/;

// forge.commitIdentity ("Name <email>"); unset or malformed -> the vibeops-official noreply identity.
export async function forgeIdentity(): Promise<string[]> {
  const raw = await getSetting("forge.commitIdentity");
  const m = (raw ?? "").match(COMMIT_IDENTITY_RE) ?? DEFAULT_COMMIT_IDENTITY.match(COMMIT_IDENTITY_RE)!;
  return ["-c", `user.name=${m[1]}`, "-c", `user.email=${m[2]}`];
}

// Shared deps/scratch dirs excluded from automated commits.
export const COMMIT_EXCLUDES = ["node_modules", "app/node_modules", ".forge"];

const without = (dirs: string[]) => ["--", ".", ...dirs.map((d) => `:(exclude)${d.replace(/\\/g, "/")}`)];

// The same folders and every other one that was linked into this sandbox (forge.depsDirs).
function leftOut(key: string): string[] {
  return [...COMMIT_EXCLUDES, ...linkedDirs(key).map((d) => d.replace(/\\/g, "/"))];
}

const DIRTY_MAX_FILE_BYTES = 5 * 1024 * 1024;
const DIRTY_MAX_NEW_FILES = 2_000;
const dirtyTreeCache = new Map<string, { at: number; tree: string }>();

function isExcludedRel(rel: string): boolean {
  const norm = rel.replace(/\\/g, "/").replace(/\/+$/, "");
  return COMMIT_EXCLUDES.some((d) => norm === d || norm.startsWith(`${d}/`));
}

// Snapshot the project's uncommitted tracked + non-ignored new files using a temp index,
// leaving the project's index and working tree untouched.
async function buildDirtyTree(workdir: string, commit: boolean): Promise<{ commit: string | null; tree: string; skipped: string[] } | null> {
  const headTreeRes = await gitRaw(workdir, ["rev-parse", "--verify", "HEAD^{tree}"]);
  if (headTreeRes.code !== 0) return null;
  const headTree = headTreeRes.out.toString("utf-8").trim();

  const tmpIndex = join(tmpdir(), `vibeops-idx-${randomBytes(8).toString("hex")}`);
  const env = { GIT_INDEX_FILE: tmpIndex };
  try {
    const read = await gitRaw(workdir, ["read-tree", "HEAD"], { env });
    if (read.code !== 0) return null;
    // Refresh stat cache on the temp index so unchanged tracked files do not appear in diff-files.
    await gitRaw(workdir, ["update-index", "-q", "--refresh"], { env });

    const [changedRes, othersRes] = await Promise.all([
      gitRaw(workdir, ["diff-files", "--name-only", "-z"], { env }),
      gitRaw(workdir, ["ls-files", "--others", "--exclude-standard", "-z"], { env }),
    ]);
    const splitZ = (b: Buffer) => b.toString("utf-8").split("\0").filter(Boolean);
    const changed = splitZ(changedRes.out);
    const others = splitZ(othersRes.out).sort();

    const skipped: string[] = [];
    const toUpdate: string[] = [];
    const seen = new Set<string>();

    for (const rel of changed) {
      if (seen.has(rel)) continue;
      seen.add(rel);
      if (isExcludedRel(rel)) continue;
      if (RESERVED_NAME.test(rel.split("/").pop() ?? "")) continue;
      try {
        const st = lstatSync(join(workdir, rel));
        if (st.isFile() && st.size > DIRTY_MAX_FILE_BYTES) {
          skipped.push(rel);
          continue;
        }
      } catch {
        // Deleted tracked file: pass through so update-index --remove drops it.
      }
      toUpdate.push(rel);
    }

    let newKept = 0;
    for (const rel of others) {
      if (seen.has(rel)) continue;
      seen.add(rel);
      if (isExcludedRel(rel)) continue;
      if (RESERVED_NAME.test(rel.split("/").pop() ?? "")) continue;
      try {
        const st = lstatSync(join(workdir, rel));
        if (st.isFile() && st.size > DIRTY_MAX_FILE_BYTES) {
          skipped.push(rel);
          continue;
        }
      } catch {
        continue;
      }
      if (newKept >= DIRTY_MAX_NEW_FILES) {
        skipped.push(rel);
        continue;
      }
      newKept++;
      toUpdate.push(rel);
    }

    if (toUpdate.length) {
      const upd = await gitRaw(workdir, ["update-index", "--add", "--remove", "-z", "--stdin"], {
        env,
        input: Buffer.from(`${toUpdate.join("\0")}\0`, "utf-8"),
      });
      if (upd.code !== 0) throw new Error(`git update-index failed: ${upd.err.trim()}`);
    }

    const treeRes = await gitRaw(workdir, ["write-tree"], { env });
    if (treeRes.code !== 0) return null;
    const tree = treeRes.out.toString("utf-8").trim();
    if (tree === headTree) {
      return skipped.length ? { commit: null, tree: "", skipped } : null;
    }
    if (!commit) {
      return { commit: null, tree, skipped };
    }
    const headRes = await gitRaw(workdir, ["rev-parse", "HEAD"]);
    if (headRes.code !== 0) return null;
    const head = headRes.out.toString("utf-8").trim();
    const id = await forgeIdentity();
    const commitRes = await gitRaw(workdir, [...id, "commit-tree", tree, "-p", head, "-m", "your changes at the start"]);
    if (commitRes.code !== 0) throw new Error(`git commit-tree failed: ${commitRes.err.trim()}`);
    return { commit: commitRes.out.toString("utf-8").trim(), tree, skipped };
  } finally {
    rmSync(tmpIndex, { force: true });
  }
}

export async function dirtyCommit(workdir: string): Promise<{ commit: string | null; tree: string; skipped: string[] } | null> {
  return buildDirtyTree(workdir, true);
}

export async function dirtyTree(workdir: string, fresh = false): Promise<string> {
  const key = resolve(workdir);
  const cached = dirtyTreeCache.get(key);
  if (!fresh && cached && Date.now() - cached.at < ACTIVITY_CACHE_MS) return cached.tree;
  const res = await buildDirtyTree(workdir, false);
  const tree = res?.tree ?? "";
  dirtyTreeCache.set(key, { at: Date.now(), tree });
  return tree;
}

export async function commitAll(key: string, message: string, extraArgs: string[] = []): Promise<boolean> {
  const path = sandboxPath(key);
  // The exclude pathspec is required on BOTH commands. .gitignore says
  // "node_modules/" — a trailing slash matches directories, so a Windows junction
  // is ignored but a POSIX symlink (a file) is not, and `add -A` would commit the
  // link. Excluding it only from `status` would hide it from the empty-check while
  // still staging it, which is worse: the link lands in the tree and the
  // nothing-changed case reports changes.
  // Stage everything, then drop the deps from the index. An exclude pathspec on
  // `add` looked cleaner but git fails it with "paths are ignored ... use -f" once a
  // real app/node_modules copy exists, with or without a positive "." pathspec —
  // reproduced on Linux both ways. Unstaging cannot hit that.
  //
  // Why this is needed at all: .gitignore says "node_modules/", and a trailing
  // slash matches directories only. A Windows junction is a directory so git
  // ignores it; a POSIX symlink is a file, so without this it gets committed.
  // .forge holds outputs/evidence that live outside git; never committed even if its .gitignore was removed.
  await dropReservedNames(path);
  await must(path, "add", "-A");
  await git(path, "rm", "-r", "--cached", "--quiet", "--ignore-unmatch", ...leftOut(key));
  // The empty-check has to skip the deps too, or an unstaged link reads as a change.
  const { out } = await git(path, "status", "--porcelain", ...without(leftOut(key)));
  if (!out.trim()) return false;
  await must(path, ...extraArgs, ...(await forgeIdentity()), "commit", "-m", message);
  return true;
}

export async function forgeCommit(ticketId: string, title: string): Promise<boolean> {
  restoreAgyHook(sandboxPath(ticketId));
  return commitAll(ticketId, `forge: ${title}`, hooksDisabledArgs(ticketId));
}

export async function sandboxHeadFiles(ticketId: string): Promise<string[]> {
  const out = await must(sandboxPath(ticketId), "diff", "--name-only", "--no-renames", "HEAD~1", "HEAD");
  return out.split("\n").map((l) => l.replace(/\r$/, "")).filter(Boolean);
}

export type BaseSync = { state: "merged" | "current" | "conflict" | "unknown"; files?: string[]; base: string };

export async function syncSandboxWithBase(workdir: string, ticketId: string, keepConflict = false): Promise<BaseSync> {
  const branch = branchName(ticketId);
  const base = (await must(workdir, "rev-parse", "HEAD")).trim();
  if ((await git(workdir, "merge-base", "--is-ancestor", base, branch)).code === 0) return { state: "current", base };
  const path = sandboxPath(ticketId);
  const id = await forgeIdentity();
  const lines = (s: string) => s.split("\n").map((l) => stripCR(l).trim()).filter(Boolean);
  const tree = await git(workdir, "merge-tree", "--write-tree", "--name-only", "--no-messages", base, branch);
  let files: string[];
  if (tree.code === 1) files = lines(tree.out).slice(1);
  else if (tree.code !== 0) {
    console.warn(`syncSandboxWithBase: merge-tree failed for ${ticketId}: ${tree.out.trim()}`);
    return { state: "unknown", base };
  } else {
    const merge = await git(path, ...hooksDisabledArgs(ticketId), ...id, "merge", "--no-ff", "--no-edit", base);
    if (merge.code === 0) return { state: "merged", base };
    files = lines((await git(path, "diff", "--name-only", "--diff-filter=U")).out);
    await git(path, "merge", "--abort");
  }
  if (keepConflict) await git(path, ...hooksDisabledArgs(ticketId), ...id, "merge", "--no-commit", base);
  return { state: "conflict", files, base };
}

// Read-only pre-check: true when the workdir HEAD is not an ancestor of the sandbox branch,
// i.e. the base moved since the sandbox was cut. syncSandboxWithBase stays the merge authority.
export async function sandboxBaseMoved(workdir: string, ticketId: string): Promise<boolean> {
  return (await git(workdir, "merge-base", "--is-ancestor", "HEAD", branchName(ticketId))).code !== 0;
}

const TEST_FILE = /(^|\/)(tests?|__tests__)\/|\.(test|spec)\.[cm]?[jt]sx?$/;

// Files whose ADDED lines open and then close a conflict block (<<<<<<< then >>>>>>>) in the same hunk; ======= is optional so half-resolved blocks still count.
// Skips lines inside backtick template literals in test files.
// ponytail: backtick parity is heuristic; backticks in comments or regexes can fool it.
export function conflictMarkerFiles(diff: string): string[] {
  const files = new Set<string>();
  let file = "";
  let step = 0;
  let inTpl = false;
  for (const raw of diff.split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (line.startsWith("+++ ")) { file = line.slice(4).replace(/^b\//, ""); step = 0; inTpl = false; continue; }
    if (line.startsWith("@@")) { step = 0; inTpl = false; continue; }
    if (!line.startsWith("+") && !line.startsWith(" ")) continue;
    const text = line.slice(1);
    if (TEST_FILE.test(file)) {
      const wasIn = inTpl;
      if ((text.replace(/\\`/g, "").match(/`/g)?.length ?? 0) % 2 === 1) inTpl = !inTpl;
      if (wasIn) continue;
    }
    if (!line.startsWith("+")) continue;
    if (/^<{7}( |$)/.test(text)) step = 1;
    else if (step === 1 && /^>{7}( |$)/.test(text)) { files.add(file); step = 0; }
  }
  return [...files];
}

// Test titles the diff adds more than once in the same file (a worker re-inserting the same block).
// Only calls in code count: text inside string literals, template literals and comments (e.g. a sample test file written by a test) is skipped.
// ponytail: added lines are counted, context lines only feed the string/template state; a title re-added next to an untouched existing copy is not caught.
// Regex literals and ${} inside templates are not understood; a quote inside a regex can hide the rest of its line.
export function duplicateAddedTestTitles(diff: string): string[] {
  const CALL = /^(?:(?:it|test)(?:\.(?:only|skip|todo|concurrent))?\(\s*(["'`])(.+?)\1)/;
  const seen = new Map<string, number>();
  let file = "";
  let tpl = false, block = false;
  for (const raw of diff.split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (line.startsWith("+++ ")) { file = line.slice(4).replace(/^b\//, ""); tpl = block = false; continue; }
    if (line.startsWith("@@")) { tpl = block = false; continue; }
    if (!line.startsWith("+") && !line.startsWith(" ")) continue;
    const added = line.startsWith("+");
    const text = line.slice(1);
    let i = 0;
    while (i < text.length) {
      const c = text[i];
      if (block) { if (text.startsWith("*/", i)) { block = false; i += 2; } else i++; continue; }
      if (tpl) { if (c === "\\") i += 2; else { if (c === "`") tpl = false; i++; } continue; }
      if (c === "/" && text[i + 1] === "/") break;
      if (c === "/" && text[i + 1] === "*") { block = true; i += 2; continue; }
      if (c === "'" || c === '"') {
        i++;
        while (i < text.length && text[i] !== c) i += text[i] === "\\" ? 2 : 1;
        i++;
        continue;
      }
      if (c === "`") { tpl = true; i++; continue; }
      if ((c === "i" || c === "t") && !/[\w$]/.test(text[i - 1] ?? "")) {
        const m = text.slice(i).match(CALL);
        if (m) {
          if (added) { const key = `${file}: "${m[2]}"`; seen.set(key, (seen.get(key) ?? 0) + 1); }
          i += m[0].length;
          continue;
        }
      }
      i++;
    }
  }
  return [...seen].filter(([, n]) => n > 1).map(([key]) => key);
}

// The whole change: what a cap hides here is hidden from the reviewer and from the search for conflict markers too.
export async function sandboxDiff(workdir: string, ticketId: string): Promise<string> {
  const { code, out, err } = await gitRaw(workdir, ["diff", `HEAD...${branchName(ticketId)}`]);
  return code === 0 ? out.toString("utf-8") : err;
}

export async function sandboxDiffSummary(workdir: string, ticketId: string): Promise<string> {
  const { out } = await git(workdir, "diff", "--stat", `HEAD...${branchName(ticketId)}`);
  return out.slice(0, DIFF_CAP);
}

export async function sandboxDiffNames(workdir: string, ticketId: string): Promise<string[]> {
  const { out } = await git(workdir, "diff", "--name-only", `HEAD...${branchName(ticketId)}`);
  return out.split("\n").map((l) => l.replace(/\r$/, "").trim()).filter(Boolean);
}

export async function sandboxDiffNamesNoRenames(workdir: string, ticketId: string): Promise<string[] | null> {
  const { code, out } = await git(workdir, "diff", "--name-only", "--no-renames", `HEAD...${branchName(ticketId)}`);
  if (code !== 0) return null;
  return out.split("\n").map((l) => l.replace(/\r$/, "").trim()).filter(Boolean);
}

export type SandboxActivityFile = { path: string; status: "A" | "M" | "D"; additions: number; deletions: number };
export type SandboxActivity = {
  files: SandboxActivityFile[];
  totalAdditions: number;
  totalDeletions: number;
  lastChangeAt: string;
};

const ACTIVITY_CACHE_MS = 2_000;
// ponytail: cache never evicted, keyed by resolved sandbox path (not raw
// ticketId) so it can't leak stale data across sandboxes. Grows for the
// process lifetime -- ticket volume is small enough this never matters.
// Upgrade path: evict on discardSandbox/promoteSandbox cleanup() if it ever does.
const activityCache = new Map<string, { at: number; data: SandboxActivity }>();

async function baseCommit(workdir: string, ticketId: string): Promise<string> {
  return (await must(workdir, "merge-base", "HEAD", branchName(ticketId))).trim();
}

function stripCR(s: string): string {
  return s.replace(/\r$/, "");
}

// Read-only: status --porcelain (untracked files) + diff --numstat/--name-status
// against the base commit, run from inside the worktree so uncommitted edits
// are included alongside anything already committed to the forge branch.
export async function sandboxActivity(workdir: string, ticketId: string, fresh = false, from?: string): Promise<SandboxActivity> {
  const path = sandboxPath(ticketId);
  const cached = activityCache.get(path);
  if (!fresh && cached && Date.now() - cached.at < ACTIVITY_CACHE_MS) return cached.data;

  const base = from ?? await baseCommit(workdir, ticketId);
  const [numstat, nameStatus, status] = await Promise.all([
    git(path, "diff", "--no-renames", "--numstat", base),
    git(path, "diff", "--no-renames", "--name-status", base),
    git(path, "status", "--porcelain", ...without(leftOut(ticketId))),
  ]);

  const counts = new Map<string, { additions: number; deletions: number }>();
  for (const raw of numstat.out.split("\n")) {
    const line = stripCR(raw);
    const m = line.match(/^(\d+|-)\t(\d+|-)\t(.+)$/);
    if (!m) continue;
    counts.set(m[3], { additions: m[1] === "-" ? 0 : parseInt(m[1], 10), deletions: m[2] === "-" ? 0 : parseInt(m[2], 10) });
  }

  const files: SandboxActivityFile[] = [];
  for (const raw of nameStatus.out.split("\n")) {
    const line = stripCR(raw);
    const m = line.match(/^([AMD])\t(.+)$/);
    if (!m) continue;
    const filePath = m[2];
    const c = counts.get(filePath) ?? { additions: 0, deletions: 0 };
    files.push({ path: filePath, status: m[1] as "A" | "M" | "D", ...c });
  }

  // Untracked files: no baseline to diff against, so counts land at 0 until
  // forgeCommit's `git add -A` stages them -- read-only means no `git add -N` here.
  const seen = new Set(files.map((f) => f.path));
  for (const raw of status.out.split("\n")) {
    const line = stripCR(raw);
    if (!line.startsWith("?? ")) continue;
    const filePath = line.slice(3).trim();
    if (seen.has(filePath)) continue;
    files.push({ path: filePath, status: "A", additions: 0, deletions: 0 });
  }

  let lastChangeAt = 0;
  for (const f of files) {
    if (f.status === "D") continue;
    try { lastChangeAt = Math.max(lastChangeAt, statSync(join(path, f.path)).mtimeMs); } catch { /* deleted/renamed mid-poll */ }
  }

  const data: SandboxActivity = {
    files,
    totalAdditions: files.reduce((s, f) => s + f.additions, 0),
    totalDeletions: files.reduce((s, f) => s + f.deletions, 0),
    lastChangeAt: new Date(lastChangeAt || Date.now()).toISOString(),
  };
  activityCache.set(path, { at: Date.now(), data });
  return data;
}

// Same base-commit comparison as sandboxActivity, but returns the raw unified
// diff text for the diff viewer instead of a per-file summary.
export async function sandboxWorkingDiff(workdir: string, ticketId: string, from?: string): Promise<string> {
  const base = from ?? await baseCommit(workdir, ticketId);
  const { out } = await git(sandboxPath(ticketId), "diff", "--no-renames", base);
  return out.slice(0, DIFF_CAP);
}

export async function sandboxHeadHash(workdir: string, ticketId: string): Promise<string> {
  const { out } = await git(workdir, "rev-parse", branchName(ticketId));
  return out.trim();
}

// HEAD commit time in epoch ms (one-second precision from git). null if unreadable.
export async function sandboxHeadCommitTime(workdir: string, ticketId: string): Promise<number | null> {
  const { code, out } = await git(workdir, "log", "-1", "--format=%ct", branchName(ticketId));
  const s = parseInt(out.trim(), 10);
  return code === 0 && Number.isFinite(s) ? s * 1000 : null;
}

export async function hasCommitsToPromote(workdir: string, ticketId: string): Promise<boolean> {
  const { out } = await git(workdir, "rev-list", "--count", `HEAD..${branchName(ticketId)}`);
  return parseInt(out.trim(), 10) > 0;
}

const PROMOTE_SUBJECT_MAX = 72;

function promoteMessages(ticketId: string, title: string): { subject: string; body: string } {
  const safe = redactSecrets(title).replace(/\s+/g, " ").trim();
  const prefix = isChatKey(ticketId) ? "chat: take over" : "forge: promote";
  let subject = `${prefix} ${safe}`;
  let truncated = false;
  if (subject.length > PROMOTE_SUBJECT_MAX) {
    subject = subject.slice(0, PROMOTE_SUBJECT_MAX - 3).trimEnd() + "...";
    truncated = true;
  }
  const id = isChatKey(ticketId) ? ticketId.slice(CHAT_PREFIX.length) : ticketId;
  const body = truncated ? `${id}\n\n${safe}` : id;
  return { subject, body };
}

export async function workdirDirtyFiles(workdir: string): Promise<string[]> {
  const out = await must(workdir, "status", "--porcelain", "--untracked-files=no");
  return out.split("\n").map((l) => l.replace(/\r$/, "")).filter((l) => l.trim()).map((l) => l.slice(3));
}

export async function promoteSandbox(workdir: string, ticketId: string, title: string, discardAfter = true, retryDelayMs = 2000): Promise<void> {
  if ((await workdirDirtyFiles(workdir)).length) {
    throw new ConflictError("workdir has uncommitted changes; commit or stash before promoting");
  }
  const markers = conflictMarkerFiles(await sandboxDiff(workdir, ticketId));
  if (markers.length) {
    throw new ConflictError(
      `promote blocked: ${branchName(ticketId)} adds unresolved merge conflict markers in ${markers.length} file(s): ${markers.join(", ")}. ` +
      `Rework the ticket or remove the markers before promoting.`,
    );
  }
  const { subject, body } = promoteMessages(ticketId, title);
  const mergeHead = async () => (await git(workdir, "rev-parse", "-q", "--verify", "MERGE_HEAD")).code === 0;
  // Outside a run there is no remembered answer yet: read it now, before the merge.
  rememberHooksUse(workdir, ticketId);
  const mergeArgs = [...hooksDisabledArgs(ticketId), "merge", "--no-ff", branchName(ticketId), "-m", subject, "-m", body];
  let merge = await git(workdir, ...mergeArgs);
  const locked = async () => {
    if (/index\.lock/.test(merge.out)) return !(await mergeHead());
    const lock = (await must(workdir, "rev-parse", "--git-path", "index.lock")).trim();
    if (!/Unable to write index/.test(merge.out) || !existsSync(resolve(workdir, lock))) return false;
    // Older versions of Git (2.39) do not name the lock and leave a merge begun that has changed nothing.
    await git(workdir, "merge", "--quit");
    return true;
  };
  for (let attempt = 1; merge.code !== 0 && (await locked()); attempt++) {
    if (attempt >= 5) throw new Error("repository busy: .git/index.lock held");
    await new Promise((r) => setTimeout(r, retryDelayMs));
    merge = await git(workdir, ...mergeArgs);
  }
  if (merge.code !== 0) {
    const conflicts = await git(workdir, "diff", "--name-only", "--diff-filter=U");
    if (await mergeHead()) await git(workdir, "merge", "--abort");
    const files = conflicts.out.split("\n").map((l) => l.replace(/\r$/, "").trim()).filter(Boolean);
    if (files.length) {
      throw Object.assign(new ConflictError(
        `promote blocked: ${branchName(ticketId)} conflicts with the base in ${files.length} file(s): ${files.join(", ")}. ` +
        `The sandbox and branch are left intact; rework the ticket and re-run, or resolve the conflict before promoting again.`,
      ), { files });
    }
    throw new Error(`promote merge failed: ${merge.out.trim().slice(0, 300)}`);
  }
  if (discardAfter) await cleanup(workdir, ticketId);
}

export async function squashSandbox(workdir: string, ticketId: string, message: string): Promise<void> {
  if ((await workdirDirtyFiles(workdir)).length) {
    throw new ConflictError("workdir has uncommitted changes; commit or stash before promoting");
  }
  const markers = conflictMarkerFiles(await sandboxDiff(workdir, ticketId));
  if (markers.length) {
    throw new ConflictError(
      `promote blocked: ${branchName(ticketId)} adds unresolved merge conflict markers in ${markers.length} file(s): ${markers.join(", ")}. ` +
      `Rework the ticket or remove the markers before promoting.`,
    );
  }
  rememberHooksUse(workdir, ticketId);
  const disabled = hooksDisabledArgs(ticketId);
  const merge = await git(workdir, ...disabled, "merge", "--squash", branchName(ticketId));
  if (merge.code !== 0) {
    const conflicts = await git(workdir, "diff", "--name-only", "--diff-filter=U");
    // Squash merge writes no MERGE_HEAD, so reset --merge clears the conflicted index/tree.
    await git(workdir, "reset", "--merge");
    const files = conflicts.out.split("\n").map((l) => l.replace(/\r$/, "").trim()).filter(Boolean);
    if (files.length) {
      throw Object.assign(new ConflictError(
        `squash blocked: ${branchName(ticketId)} conflicts with the base in ${files.length} file(s): ${files.join(", ")}. ` +
        `The sandbox and branch are left intact; resolve the conflict before trying again.`,
      ), { files });
    }
    throw new Error(`squash merge failed: ${redactSecrets(merge.out.trim())}`);
  }
  const commit = await git(workdir, ...disabled, ...(await forgeIdentity()), "commit", "-m", message);
  if (commit.code !== 0) {
    await git(workdir, "reset", "--merge");
    throw new Error(`squash commit failed: ${redactSecrets(commit.out.trim())}`);
  }
}

export async function keepSandboxBranch(workdir: string, ticketId: string): Promise<void> {
  await cleanup(workdir, ticketId, false);
}

export async function discardSandbox(workdir: string, ticketId: string): Promise<void> {
  await cleanup(workdir, ticketId, true);
}

async function cleanup(workdir: string, ticketId: string, dropBranch = true): Promise<void> {
  // MUST run before worktree remove: if a linked node_modules survives as a junction
  // and `worktree remove --force` (or any recursive delete) traverses into it, it
  // destroys the BASE repo's real node_modules. Unlinking first makes that impossible.
  unlinkDeps(ticketId);
  const path = sandboxPath(ticketId);
  await git(workdir, "worktree", "remove", "--force", path);
  // `git worktree remove` swallows its own failure and, with forge.frontendDeps, must
  // delete a real (gitignored) app/node_modules copy — on Windows that delete often
  // fails, leaving the whole worktree (and blocking branch -D). unlinkDeps already
  // removed every deps junction; re-verify none survived, then a recursive delete here
  // is safe because there is no reparse point left to traverse into the base repo.
  if (existsSync(path)) {
    for (const rel of linkedDirs(ticketId)) {
      if (isLink(join(path, rel))) throw new Error(`refusing recursive cleanup of ${ticketId}: ${rel} is still a junction`);
    }
    rmSync(path, { recursive: true, force: true });
  }
  rmSync(linksManifest(ticketId), { force: true });
  if (dropBranch) await git(workdir, "branch", "-D", branchName(ticketId));
  await git(workdir, "worktree", "prune");
  activityCache.delete(path);
  usageCache = null;
}

// --- Sweep-side git residue helpers (used by cleanupMergedSandboxes) ---

// Prune worktree registrations git can no longer back (sandbox dir deleted behind
// git's back). Counts what prune would remove (dry-run) for the sweep report, then
// removes them. Cheap; safe to run every sweep.
export async function pruneWorktreeRegistrations(workdir: string): Promise<number> {
  const { out } = await git(workdir, "worktree", "prune", "-v", "-n");
  const n = out.split("\n").filter((l) => /^Removing\b/.test(l.trim())).length;
  await git(workdir, "worktree", "prune");
  return n;
}

// forge/<ticketId> or vibeops/chat-<prefix> branch names in this workdir.
export async function listForgeBranches(workdir: string, kind: "ticket" | "chat" = "ticket"): Promise<string[]> {
  const refPrefix = kind === "chat" ? "refs/heads/vibeops/" : "refs/heads/forge/";
  const branchPrefix = kind === "chat" ? CHAT_BRANCH_PREFIX : "forge/";
  const { out } = await git(workdir, "for-each-ref", "--format=%(refname:short)", refPrefix);
  return out.split("\n").map((l) => l.replace(/\r$/, "").trim()).filter((b) => b.startsWith(branchPrefix));
}

// False also when git cannot answer, so nothing is reopened on a guess.
export async function branchTipUnmerged(workdir: string, branch: string): Promise<boolean> {
  const { code, out } = await git(workdir, "for-each-ref", "--contains", branch, "--format=%(refname:short)", "refs/heads");
  return code === 0 && out.split("\n").every((l) => !l.trim() || l.startsWith("forge/"));
}

// Delete a forge branch ONLY via the merged-safe path. `git branch -d` refuses
// (non-zero) when the branch has unmerged commits or is checked out in a worktree;
// either way the branch is left intact. NEVER -D here: force-deleting would drop
// unmerged work. Returns true iff the branch was deleted.
export async function deleteMergedBranch(workdir: string, branch: string): Promise<boolean> {
  const { code } = await git(workdir, "branch", "-d", branch);
  return code === 0;
}

export type DepsBaseline = { dir: string; entries: Map<string, number> }[];

// Top-level name->mtime snapshot of the base repo's shared deps dirs, taken
// OUTSIDE any sandbox before the work stage. A run that writes THROUGH the shared
// junction mutates these real dirs; comparing top-level entries after the run
// catches new/replaced top-level entries and lets us revert additions.
// ponytail: top-level only -- an in-place edit of an existing NESTED file bumps
// no top-level mtime and is not caught. Upgrade path: full recursive walk if a
// real postinstall is ever seen deep-writing the base.
export function snapshotDeps(workdir: string, dirs: string[] = DEPS_DIRS): DepsBaseline {
  const out: DepsBaseline = [];
  for (const rel of dirs) {
    const dir = resolve(join(workdir, rel));
    try {
      const entries = new Map<string, number>();
      for (const name of readdirSync(dir)) {
        try { entries.set(name, statSync(join(dir, name)).mtimeMs); } catch { /* vanished mid-scan */ }
      }
      out.push({ dir, entries });
    } catch { /* base has no such deps dir -- nothing to protect */ }
  }
  return out;
}

// Compare live base deps dirs against the baseline. ADDED top-level entries are
// deleted from the base (revert the leak) and reported; TOUCHED entries are
// reported but not restored (no byte snapshot). Empty array => clean.
// Tool caches that live inside node_modules by convention: Vite's config loader
// scratch (".vite-temp"), Vite dep pre-bundle + Vitest results (".vite"),
// Vitest (".vitest"), and the shared find-cache-dir root (".cache", used by
// babel-loader/eslint/terser etc). Through the shared junction those writes land
// in the base and tripped the sentinel on otherwise clean runs. Only these
// dot-named cache dirs are ignored; package dirs stay guarded.
// ponytail: a run that writes a cache can still dirty another concurrent run's
// view of these dirs -- harmless, they are caches. Upgrade path: per-sandbox
// cache dirs via the work stage env if a tool ever reads a stale shared cache.
const DEPS_LEAK_IGNORE = new Set([".vite-temp", ".vite", ".vitest", ".cache"]);

// ponytail: 5/5 thresholds are heuristics to distinguish a small accidental leak
// from a full npm ci/install; upgrade path is a real manifest or lockfile diff.
const DEPS_REVERT_MIN_BASELINE = 5;
const DEPS_REVERT_MAX_ADDED = 5;

export function emptyDepsDirs(workdir: string, dirs: string[] = DEPS_DIRS): string[] {
  return snapshotDeps(workdir, dirs).filter(b => b.entries.size === 0).map(b => relative(workdir, b.dir));
}

export function detectDepsLeak(baseline: DepsBaseline): string[] {
  const leaked: string[] = [];
  for (const { dir, entries } of baseline) {
    let now: string[];
    try { now = readdirSync(dir); } catch { continue; }
    const nowSet = new Set(now);
    const added = now.filter(n => !entries.has(n) && !DEPS_LEAK_IGNORE.has(n));
    const safe = entries.size >= DEPS_REVERT_MIN_BASELINE && added.length <= DEPS_REVERT_MAX_ADDED;
    for (const name of added) {
      const p = join(dir, name);
      if (safe) {
        try { rmSync(p, { recursive: true, force: true }); } catch { /* best-effort revert */ }
        leaked.push(`${p} (added; reverted)`);
      } else {
        leaked.push(`${p} (added; NOT reverted: baseline ${entries.size}, added ${added.length})`);
      }
    }
    for (const [name, mtime] of entries) {
      if (!nowSet.has(name)) continue;
      if (DEPS_LEAK_IGNORE.has(name)) continue;
      let cur: number;
      try { cur = statSync(join(dir, name)).mtimeMs; } catch { continue; }
      if (cur > mtime) leaked.push(`${join(dir, name)} (modified)`);
    }
  }
  return leaked;
}

// --- Range helpers for the mechanical gate ---

export async function sandboxBaseCommit(workdir: string, ticketId: string): Promise<string> {
  return (await must(workdir, "merge-base", "HEAD", branchName(ticketId))).trim();
}

// Full per-commit patch for base..branch (every commit, additions included) — a
// secret added in one commit and redacted in a later one still appears here.
// ponytail: DIFF_CAP may truncate a large range; if truncation ever hides a
// late-commit secret, raise the cap or stream per-commit.
export async function sandboxRangePatch(workdir: string, ticketId: string): Promise<string> {
  const { out } = await git(workdir, "log", "-p", "--no-color", "--no-renames",
    `${await sandboxBaseCommit(workdir, ticketId)}..${branchName(ticketId)}`);
  return out;
}

// Uncapped final tree diff (base..branch) so a secret only in older commits is
// not confused with one still in HEAD. Throws on git failure so callers never
// treat an unreadable diff as clean.
export async function sandboxFinalPatch(workdir: string, ticketId: string): Promise<string> {
  const { code, out, err } = await gitRaw(workdir, ["diff", "--no-color", "--no-renames", `HEAD...${branchName(ticketId)}`]);
  if (code !== 0) throw new Error(`git diff failed: ${err.trim()}`);
  return out.toString("utf-8");
}

// Fold the branch's commits onto the current merge-base as one commit with the
// exact same tree. Returns true iff the ref moved and tree + count verified.
export async function foldBranchCommits(workdir: string, ticketId: string, title: string): Promise<boolean> {
  const branch = branchName(ticketId);
  const ref = `refs/heads/${branch}`;
  let oldHead = "";
  let newCommit = "";
  let updated = false;
  try {
    const headRes = await git(workdir, "rev-parse", branch);
    if (headRes.code !== 0 || !headRes.out.trim()) return false;
    oldHead = headRes.out.trim();
    const base = await sandboxBaseCommit(workdir, ticketId);
    const treeRes = await git(workdir, "rev-parse", `${branch}^{tree}`);
    if (treeRes.code !== 0 || !treeRes.out.trim()) return false;
    const oldTree = treeRes.out.trim();
    const countRes = await git(workdir, "rev-list", "--count", `${base}..${branch}`);
    if (countRes.code !== 0 || !(parseInt(countRes.out.trim(), 10) > 1)) return false;

    const id = await forgeIdentity();
    const commitRes = await git(workdir, ...id, "commit-tree", oldTree, "-p", base, "-m", `forge: ${title}`);
    if (commitRes.code !== 0 || !commitRes.out.trim()) return false;
    newCommit = commitRes.out.trim();

    const upd = await git(workdir, "update-ref", ref, newCommit, oldHead);
    if (upd.code !== 0) return false;
    updated = true;

    const newTreeRes = await git(workdir, "rev-parse", `${branch}^{tree}`);
    const newCountRes = await git(workdir, "rev-list", "--count", `${base}..${branch}`);
    if (
      newTreeRes.code !== 0 || newTreeRes.out.trim() !== oldTree ||
      newCountRes.code !== 0 || parseInt(newCountRes.out.trim(), 10) !== 1
    ) {
      await git(workdir, "update-ref", ref, oldHead, newCommit);
      return false;
    }
    return true;
  } catch {
    if (updated) await git(workdir, "update-ref", ref, oldHead, newCommit).catch(() => {});
    return false;
  }
}

export async function sandboxDiffNameStatus(workdir: string, ticketId: string): Promise<{ status: "A" | "M" | "D"; path: string }[]> {
  const { out } = await git(workdir, "diff", "--no-renames", "--name-status", `HEAD...${branchName(ticketId)}`);
  return out.split("\n").map(stripCR).map(l => l.match(/^([AMD])\t(.+)$/)).filter(Boolean)
    .map(m => ({ status: m![1] as "A" | "M" | "D", path: m![2] }));
}

// Inside-sandbox checkout for the mutation probe. ref="<base>" reverts; ref="HEAD" restores.
export async function sandboxCheckout(ticketId: string, ref: string, paths: string[]): Promise<void> {
  if (paths.length) await must(sandboxPath(ticketId), "checkout", ref, "--", ...paths);
}

export async function sandboxDeletePaths(ticketId: string, paths: string[]): Promise<void> {
  for (const p of paths) rmSync(join(sandboxPath(ticketId), p), { force: true });
}

const EVIDENCE_RE = /\.(png|jpe?g|webp)$/i;
export const EVIDENCE_MAX_FILES = 12;
export const EVIDENCE_MAX_BYTES = 5 * 1024 * 1024;

// Copies <sandbox>/.forge/evidence/*.{png,jpg,jpeg,webp} (top level, regular files,
// capped) into <view>/.forge/evidence so a reviewer in the read-only view can Read them.
export function copyEvidence(sandbox: string, view: string): { paths: string[]; skipped: number } {
  const src = join(sandbox, ".forge", "evidence");
  if (!existsSync(src)) return { paths: [], skipped: 0 };
  let entries: import("node:fs").Dirent[] = [];
  try { entries = readdirSync(src, { withFileTypes: true }); } catch { return { paths: [], skipped: 0 }; }
  const matching = entries.filter((e) => e.isFile() && EVIDENCE_RE.test(e.name)).sort((a, b) => a.name.localeCompare(b.name));
  const kept: string[] = [];
  let skipped = 0;
  for (const e of matching) {
    const full = join(src, e.name);
    let size = 0;
    try { size = statSync(full).size; } catch { skipped++; continue; }
    if (size > EVIDENCE_MAX_BYTES || kept.length >= EVIDENCE_MAX_FILES) {
      skipped++;
      continue;
    }
    kept.push(e.name);
  }
  ignoreForgeDir(view);
  const dest = join(view, ".forge", "evidence");
  mkdirSync(dest, { recursive: true });
  for (const name of kept) {
    copyFileSync(join(src, name), join(dest, name));
  }
  return { paths: kept.map((n) => `.forge/evidence/${n}`), skipped };
}

// Lists <sandbox>/.forge/out recursively.
export function listExportOutputs(ticketId: string): string[] {
  const dir = join(sandboxPath(ticketId), ".forge", "out");
  if (!existsSync(dir)) return [];
  try {
    const entries = readdirSync(dir, { recursive: true, withFileTypes: true });
    return entries
      .filter((e) => e.isFile())
      .map((e) => {
        const full = join(e.parentPath ?? dir, e.name);
        return relative(dir, full).split("\\").join("/");
      })
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

export function inside(child: string, parent: string): boolean {
  const c = process.platform === "win32" ? child.toLowerCase() : child;
  const p = process.platform === "win32" ? parent.toLowerCase() : parent;
  const rel = relative(p, c);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function overlaps(a: string, b: string): boolean {
  return inside(a, b) || inside(b, a);
}

// ponytail: lexical check only; a symlinked target folder is not realpath-resolved. Upgrade: realpathSync the deepest existing ancestor.
export function validateExportPath(p: string, workdir: string): string {
  if (!isAbsolute(p)) throw new Error(`export path must be absolute: "${p}"`);
  const r = resolve(p);
  if (r === parse(r).root) throw new Error(`export path cannot be a filesystem root: "${p}"`);
  const forbiddenRoots: string[] = [
    resolve(workdir),
    sandboxRoot(),
    join(vibeopsHome(), ".vibeops"),
  ];
  if (process.platform === "win32") {
    forbiddenRoots.push(process.env.SystemRoot ?? "C:\\Windows");
    if (process.env.ProgramFiles) forbiddenRoots.push(process.env.ProgramFiles);
    if (process.env["ProgramFiles(x86)"]) forbiddenRoots.push(process.env["ProgramFiles(x86)"]);
    if (process.env.ProgramData) forbiddenRoots.push(process.env.ProgramData);
  } else {
    forbiddenRoots.push(
      "/bin", "/boot", "/dev", "/etc", "/lib", "/lib64",
      "/proc", "/sbin", "/sys", "/usr", "/var"
    );
  }
  for (const x of forbiddenRoots) {
    if (overlaps(r, resolve(x))) {
      throw new Error(`export path overlaps forbidden root: "${x}"`);
    }
  }
  return r;
}

export function exportOutputs(ticketId: string, dest: string): number {
  const src = join(sandboxPath(ticketId), ".forge", "out");
  if (!existsSync(src)) return 0;
  mkdirSync(dest, { recursive: true });
  cpSync(src, dest, {
    recursive: true,
    force: true,
    filter: (s) => {
      try { return !lstatSync(s).isSymbolicLink(); } catch { return false; }
    },
  });
  return listExportOutputs(ticketId).length;
}

const OPERATOR_EVIDENCE_RE = /\.(txt|md|json|png|jpe?g|webp|gif)$/i;
export const OPERATOR_EVIDENCE_MAX_FILES = 20;
export const OPERATOR_EVIDENCE_MAX_TOTAL = 25 * 1024 * 1024;
export const OPERATOR_EVIDENCE_DIR = ".forge/operator-evidence";

// Refuses relative, missing, repo, sandbox, ~/.vibeops and system paths (realpath first so a link cannot point there).
export function validateEvidencePath(p: string, workdir: string): string {
  if (!isAbsolute(p)) throw new Error("must be an absolute path");
  let real: string;
  try { real = realpathSync(p); } catch { throw new Error("not found"); }
  validateExportPath(real, workdir);
  if (overlaps(real, join(homedir(), ".vibeops"))) throw new Error("inside ~/.vibeops");
  return real;
}

// Copies EVIDENCE paths into dest (the run's attachments dir), each under "<n>-<basename>".
// Returns dest-relative forward-slash paths of copied files, refusals and the capped-out count.
export function stageOperatorEvidence(paths: string[], workdir: string, dest: string): { files: string[]; refused: string[]; skipped: number } {
  const files: string[] = []; const refused: string[] = []; let skipped = 0; let total = 0;
  paths.forEach((p, i) => {
    let real: string;
    try { real = validateEvidencePath(p, workdir); } catch (e) { refused.push(`${p}: ${(e as Error).message}`); return; }
    const prefix = `${i + 1}-${parse(real).base}`;
    const isDir = statSync(real).isDirectory();
    const found: { src: string; rel: string }[] = [];
    if (isDir) {
      const walk = (dir: string) => {
        let entries: import("node:fs").Dirent[];
        try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const e of entries) {
          const full = join(dir, e.name);
          if (isLink(full)) continue;
          if (e.isDirectory()) walk(full);
          else if (e.isFile()) {
            found.push({ src: full, rel: `${prefix}/${relative(real, full).split(sep).join("/")}` });
          }
        }
      };
      walk(real);
      found.sort((a, b) => a.rel.localeCompare(b.rel));
    } else {
      found.push({ src: real, rel: prefix });
    }
    for (const f of found) {
      if (!OPERATOR_EVIDENCE_RE.test(f.src)) { skipped++; continue; }
      const size = statSync(f.src).size;
      if (size > EVIDENCE_MAX_BYTES || files.length >= OPERATOR_EVIDENCE_MAX_FILES || total + size > OPERATOR_EVIDENCE_MAX_TOTAL) { skipped++; continue; }
      const to = join(dest, ...f.rel.split("/"));
      mkdirSync(dirname(to), { recursive: true });
      copyFileSync(f.src, to);
      files.push(f.rel); total += size;
    }
  });
  return { files, refused, skipped };
}

// Mirrors staged evidence into <tree>/.forge/operator-evidence (gitignored) so every lane, agy included, reads it by relative path.
export function mirrorOperatorEvidence(staged: string, tree: string, files: string[]): string[] {
  if (!files.length) return [];
  ignoreForgeDir(tree);
  cpSync(staged, join(tree, ".forge", "operator-evidence"), { recursive: true, force: true });
  return files.map((f) => `${OPERATOR_EVIDENCE_DIR}/${f}`);
}


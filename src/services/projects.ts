import { existsSync, statSync, readdirSync, readFileSync } from "node:fs";
import { join, basename, resolve } from "node:path";
import { spawn } from "node:child_process";
import { eq, and, or, asc, ne, inArray, isNotNull, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { projects, projectSettings, tickets, comments, embeddings, events, notes, syncLinks, syncCommentLinks, forgeRuns, aiUsageLogs, type Project, chatSchedules, chatSessions } from "../db/schema.js";
import { ConflictError, NotFoundError } from "./errors.js";
import { normalizeBinding } from "../sync/binding.js";
import { GIT_MISSING, gitErrorText } from "../runtime/git-check.js";
// clearProjectKnowledge is dynamically imported in deleteProject to break a
// cycle: knowledge.ts → vault-path.ts → projects.ts → knowledge.ts.

type Executor = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];

// Never-throw: a workspace folder can vanish (moved/deleted) after being set.
function isGit(repoPath: string): boolean {
  try {
    return existsSync(join(repoPath, ".git"));
  } catch {
    return false;
  }
}

// Never-throw, like isGit: a workspace whose folder was moved or deleted.
function folderGone(repoPath: string): boolean {
  try {
    return !existsSync(repoPath);
  } catch {
    return false;
  }
}

const NOISE_DIRS = new Set(["node_modules", "dist", "coverage", "target", "build", "out"]);
function isNoise(name: string): boolean {
  return name.startsWith(".") || NOISE_DIRS.has(name);
}

// Shared by updateProjectRepo, scanFolder, importProjects.
function assertSafePath(value: string): void {
  if (!/^([a-zA-Z]:[\\/]|\/)/.test(value)) throw new Error(`path must be an absolute path: ${value}`);
  if (value.split(/[\\/]/).includes("..")) {
    throw new Error(`path must not contain ".." segments: ${value}`);
  }
}

// ponytail: case-insensitive lowercase comparison — correct on Windows (this
// app's platform), a false-positive risk only for two differently-cased dirs
// on a case-sensitive filesystem. Upgrade to a real fs.realpath compare if
// that ever bites.
export function normalizePath(p: string): string {
  return p.replace(/[\\/]+/g, "/").replace(/\/$/, "").toLowerCase();
}

function kebab(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

// The git folder that all working copies of one repository share, read from the files (no git process).
// A folder inside a repository has no .git of its own: null, it is another project, not a copy.
export function repoKey(folder: string): string | null {
  try {
    const dotGit = join(folder, ".git");
    if (statSync(dotGit).isDirectory()) return normalizePath(dotGit);
    const m = readFileSync(dotGit, "utf8").match(/^gitdir:\s*(.+)$/m);
    if (!m) return null;
    const gitDir = resolve(folder, m[1].trim());
    const common = join(gitDir, "commondir");
    return normalizePath(existsSync(common) ? resolve(gitDir, readFileSync(common, "utf8").trim()) : gitDir);
  } catch {
    return null;
  }
}

// The project and every project of the same repository: its working copies. Shared knowledge reads these.
export function relatives(projectId: string) {
  return sql`(select id from projects where id = ${projectId}::uuid
    or (repo_key is not null and repo_key = (select repo_key from projects where id = ${projectId}::uuid)))`;
}

// Newest first: the last time a ticket or a chat of the project changed, or its creation. Ties by name.
export async function listProjects(): Promise<(Project & { isGit: boolean; folderMissing: boolean; lastUsed: string })[]> {
  const rows = await db.select().from(projects);
  const ticketUse = await db.select({ id: tickets.projectId, at: sql<Date>`max(${tickets.updatedAt})`.mapWith(tickets.updatedAt) }).from(tickets).groupBy(tickets.projectId);
  const chatUse = await db.select({ id: chatSessions.projectId, at: sql<Date>`max(${chatSessions.updatedAt})`.mapWith(chatSessions.updatedAt) }).from(chatSessions).where(isNotNull(chatSessions.projectId)).groupBy(chatSessions.projectId);
  const used = new Map<string | null, number>();
  for (const u of [...ticketUse, ...chatUse]) used.set(u.id, Math.max(used.get(u.id) ?? 0, u.at.getTime()));
  return rows
    .map((p) => ({ ...p, isGit: p.repoPath ? isGit(p.repoPath) : false, folderMissing: p.repoPath ? folderGone(p.repoPath) : false, lastUsed: new Date(Math.max(p.createdAt.getTime(), used.get(p.id) ?? 0)).toISOString() }))
    .sort((a, b) => Date.parse(b.lastUsed) - Date.parse(a.lastUsed) || a.name.localeCompare(b.name));
}

export async function createProject(input: { key: string; name: string }, executor: Executor = db): Promise<Project> {
  try {
    const [p] = await executor.insert(projects).values({ key: input.key, name: input.name }).returning();
    return p;
  } catch (e) {
    // drizzle-orm >=0.45 wraps driver errors in DrizzleQueryError; the pg code moves to .cause.
    const err = e as { code?: string; cause?: { code?: string } };
    if (String(err.code ?? err.cause?.code) === "23505") {
      throw new ConflictError(`project key already exists: ${input.key}`);
    }
    throw e;
  }
}

// Empty string clears the workspace back to null (falls back to config.workdir).
// Non-empty must be an absolute, existing directory.
export async function updateProjectRepo(id: string, repoPath: string, executor: Executor = db): Promise<Project & { isGit: boolean; folderMissing: boolean }> {
  let value: string | null = repoPath.trim();
  if (value === "") {
    value = null;
  } else {
    assertSafePath(value);
    if (!existsSync(value) || !statSync(value).isDirectory()) {
      throw new Error(`repoPath does not exist or is not a directory: ${value}`);
    }
  }
  const [p] = await executor.update(projects).set({ repoPath: value, repoKey: value ? repoKey(value) : null }).where(eq(projects.id, id)).returning();
  if (!p) throw new NotFoundError(`project not found: ${id}`);
  return { ...p, isGit: p.repoPath ? isGit(p.repoPath) : false, folderMissing: false };
}

// Once at start. A copy whose folder is gone keeps the key it had, so what it knew stays known.
export async function refreshRepoKeys(): Promise<void> {
  const rows = await db.select({ id: projects.id, repoPath: projects.repoPath, repoKey: projects.repoKey }).from(projects);
  for (const p of rows) {
    if (!p.repoPath || !isFolder(p.repoPath)) continue;
    const key = repoKey(p.repoPath);
    if (key !== p.repoKey) await db.update(projects).set({ repoKey: key }).where(eq(projects.id, p.id));
  }
}

const PROJECT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function projectExists(projectId: string): Promise<boolean> {
  if (!PROJECT_ID_RE.test(projectId)) return false;
  const [p] = await db.select({ id: projects.id }).from(projects).where(eq(projects.id, projectId));
  return !!p;
}

// Resolution for forge: the project's repoPath, or null when none is set (caller falls back to
// config.workdir). A folder that is set but missing is an error: the work must not land elsewhere.
export async function projectWorkdir(projectId: string): Promise<string | null> {
  const [p] = await db.select().from(projects).where(eq(projects.id, projectId));
  if (!p?.repoPath) return null;
  if (!isFolder(p.repoPath)) throw new ConflictError(`the folder of project "${p.name}" is missing: ${p.repoPath}`);
  return p.repoPath;
}

function isFolder(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

// Arg-vector git, never shell — mirrors forge/sandbox.ts's helper.
function gitInit(cwd: string): Promise<{ code: number; out: string }> {
  return new Promise((res) => {
    const child = spawn("git", ["init", "-b", "main"], { cwd, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let out = "";
    child.stdout?.on("data", (d) => { out += d.toString("utf-8"); });
    child.stderr?.on("data", (d) => { out += d.toString("utf-8"); });
    child.on("close", (code) => res({ code: code ?? 1, out }));
    child.on("error", (e) => res({ code: 1, out: gitErrorText(e, cwd) }));
  });
}

// Sandboxes require a git repo; this bootstraps one in an already-chosen workspace folder.
export async function gitInitProject(id: string): Promise<Project & { isGit: boolean; folderMissing: boolean }> {
  const [p] = await db.select().from(projects).where(eq(projects.id, id));
  if (!p) throw new NotFoundError(`project not found: ${id}`);
  if (!p.repoPath) throw new ConflictError("project has no repoPath set");
  if (isGit(p.repoPath)) throw new ConflictError("repoPath is already a git repository");
  const { code, out } = await gitInit(p.repoPath);
  if (code !== 0) throw new ConflictError(out === GIT_MISSING ? out : `git init failed: ${out.trim()}`);
  return { ...p, isGit: true, folderMissing: false };
}

export async function getProjectSettings(projectId: string): Promise<Record<string, string>> {
  const rows = await db.select().from(projectSettings).where(eq(projectSettings.projectId, projectId));
  const result: Record<string, string> = {};
  for (const r of rows) result[r.key] = r.value;
  return result;
}

const ALLOWED_SETTINGS = new Set(["github.repo", "gitlab.project", "jira.project", "asana.projectGid", "vault.path", "forge.skillAllowlist", "forge.impactList"]);

export async function setProjectSetting(projectId: string, key: string, value: string): Promise<void> {
  if (!ALLOWED_SETTINGS.has(key)) throw new Error(`invalid project setting key: ${key}`);
  const [p] = await db.select().from(projects).where(eq(projects.id, projectId));
  if (!p) throw new NotFoundError(`project not found: ${projectId}`);

  // vault.path and forge.skillAllowlist are stored raw: vault.path is a filesystem path
  // (normalizeBinding strips slashes/scheme/host), and forge.skillAllowlist is a JSON array.
  const normalized = key === "vault.path" || key === "forge.skillAllowlist" ? value.trim() : normalizeBinding(value);
  if (normalized === "") {
    await db.delete(projectSettings).where(and(eq(projectSettings.projectId, projectId), eq(projectSettings.key, key)));
  } else {
    await db.insert(projectSettings)
      .values({ projectId, key, value: normalized })
      .onConflictDoUpdate({ target: [projectSettings.projectId, projectSettings.key], set: { value: normalized } });
  }
}

export async function boundProjects(connectorKey: string): Promise<{ projectId: string; binding: string }[]> {
  const rows = await db.select().from(projectSettings).where(eq(projectSettings.key, connectorKey));
  return rows.map(r => ({ projectId: r.projectId, binding: r.value }));
}

export type ScanEntry = { name: string; path: string; isGit: boolean; alreadyProject: boolean };
export type ScanRootResult = { selfIsGit: true; name: string; alreadyProject: boolean; entries: ScanEntry[]; truncated?: boolean };
export type ScanTruncatedResult = { selfIsGit: false; entries: ScanEntry[]; truncated: true };
export type ScanResult = ScanEntry[] | ScanRootResult | ScanTruncatedResult;

// Read-only, one level deep, cap 200 (sets truncated: true when more exist).
// Never throws on a stray unreadable dir. Dot-dirs and common noise dirs
// (node_modules, dist, coverage, target, build, out) are excluded from the
// listing entirely. If dirPath is itself a git repo, subdirs are still returned
// but wrapped with selfIsGit metadata so the caller can offer a one-click
// "import this folder as one project".
export async function scanFolder(dirPath: string): Promise<ScanResult> {
  assertSafePath(dirPath);
  if (!existsSync(dirPath) || !statSync(dirPath).isDirectory()) {
    throw new Error(`path does not exist or is not a directory: ${dirPath}`);
  }

  const existing = await db.select({ repoPath: projects.repoPath }).from(projects);
  const boundPaths = new Set(
    existing.map((p) => p.repoPath).filter((p): p is string => !!p).map(normalizePath)
  );

  const found = readdirSync(dirPath, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !isNoise(e.name))
    .slice(0, 201);
  const truncated = found.length > 200;
  const dirEntries = found.slice(0, 200);

  const entries: ScanEntry[] = dirEntries.map((e) => {
    const full = join(dirPath, e.name);
    return {
      name: e.name,
      path: full,
      isGit: isGit(full),
      alreadyProject: boundPaths.has(normalizePath(full)),
    };
  });

  if (isGit(dirPath)) {
    return {
      selfIsGit: true,
      name: basename(dirPath),
      alreadyProject: boundPaths.has(normalizePath(dirPath)),
      entries,
      ...(truncated ? { truncated: true } : {}),
    };
  }
  if (truncated) return { selfIsGit: false, entries, truncated: true };
  return entries;
}

function nextKey(name: string, taken: Set<string>): string {
  const base = kebab(name) || "project";
  let key = base;
  for (let n = 2; taken.has(key); n++) key = `${base}-${n}`;
  return key;
}

// In one step: a wrong folder leaves no project behind. Without a key one is made from the name.
export async function addProject(input: { name: string; key?: string; repoPath?: string }): Promise<Project & { isGit: boolean }> {
  return db.transaction(async (tx) => {
    const key = input.key ?? nextKey(input.name, new Set((await tx.select({ key: projects.key }).from(projects)).map((p) => p.key)));
    const p = await createProject({ key, name: input.name }, tx);
    return input.repoPath ? updateProjectRepo(p.id, input.repoPath, tx) : { ...p, isGit: false };
  });
}

export type ImportItem = { name: string; path: string };

// Reuses createProject + updateProjectRepo (validation included). Fails fast
// on an unsafe path before creating anything, so a rejected item leaves no
// orphan row.
export async function importProjects(items: ImportItem[]): Promise<(Project & { isGit: boolean })[]> {
  const existing = await db.select({ key: projects.key, repoPath: projects.repoPath }).from(projects);
  const existingKeys = new Set(existing.map((p) => p.key));
  const boundPaths = new Set(
    existing.map((p) => p.repoPath).filter((p): p is string => !!p).map(normalizePath)
  );

  // Validate the whole batch BEFORE any insert — a bad path mid-batch must
  // not leave earlier items persisted behind a 400.
  for (const item of items) assertSafePath(item.path);

  const created: (Project & { isGit: boolean })[] = [];
  for (const item of items) {
    if (boundPaths.has(normalizePath(item.path))) continue;

    const key = nextKey(item.name, existingKeys);
    existingKeys.add(key);

    const withRepo = await db.transaction(async (tx) => {
      const project = await createProject({ key, name: item.name }, tx);
      return updateProjectRepo(project.id, item.path, tx);
    });
    boundPaths.add(normalizePath(item.path));
    created.push(withRepo);
  }
  return created;
}

// Deletes the project row and every DB row that belongs to it, in ONE transaction.
// FILESYSTEM IS NEVER TOUCHED: repoPath, the project vault dir, and any sandbox
// under ~/.vibeops/sandbox are left exactly as they are. The active-run guard is
// enforced in the route before this is called.
export async function deleteProject(projectId: string): Promise<void> {
  const [p] = await db.select().from(projects).where(eq(projects.id, projectId));
  if (!p) throw new NotFoundError(`project not found: ${projectId}`);

  await db.transaction(async (tx) => {
    // What a working copy learned belongs to the repository: its notes go to the oldest other project of the same one.
    const [heir] = p.repoKey
      ? await tx.select({ id: projects.id }).from(projects)
        .where(and(eq(projects.repoKey, p.repoKey), ne(projects.id, projectId))).orderBy(asc(projects.createdAt)).limit(1)
      : [];
    if (heir) {
      const moved = await tx.update(notes).set({ refId: heir.id })
        .where(and(eq(notes.scope, "project"), eq(notes.refId, projectId))).returning({ id: notes.id });
      if (moved.length) {
        await tx.update(embeddings).set({ projectId: heir.id })
          .where(and(eq(embeddings.sourceKind, "note"), inArray(embeddings.sourceRef, moved.map((n) => n.id))));
      }
    }

    const ticketRows = await tx.select({ id: tickets.id }).from(tickets).where(eq(tickets.projectId, projectId));
    const ticketIds = ticketRows.map((t) => t.id);

    const noteRows = await tx.select({ id: notes.id }).from(notes).where(
      or(
        and(eq(notes.scope, "project"), eq(notes.refId, projectId)),
        ticketIds.length ? and(eq(notes.scope, "ticket"), inArray(notes.refId, ticketIds)) : undefined,
      ),
    );
    const noteIds = noteRows.map((n) => n.id);

    if (ticketIds.length) {
      const commentRows = await tx.select({ id: comments.id }).from(comments).where(inArray(comments.ticketId, ticketIds));
      const commentIds = commentRows.map((c) => c.id);
      if (commentIds.length) {
        await tx.delete(syncCommentLinks).where(inArray(syncCommentLinks.commentId, commentIds));
      }
      await tx.delete(comments).where(inArray(comments.ticketId, ticketIds));
    }

    // events reference both tickets and notes; delete for either.
    const eventFilters = [
      ticketIds.length ? inArray(events.ticketId, ticketIds) : undefined,
      noteIds.length ? inArray(events.noteId, noteIds) : undefined,
    ].filter(Boolean);
    if (eventFilters.length) {
      await tx.delete(events).where(eventFilters.length === 1 ? eventFilters[0]! : or(...eventFilters));
    }

    if (ticketIds.length) {
      await tx.delete(syncLinks).where(inArray(syncLinks.ticketId, ticketIds));
      await tx.delete(forgeRuns).where(inArray(forgeRuns.ticketId, ticketIds));
      await tx.delete(aiUsageLogs).where(inArray(aiUsageLogs.ticketId, ticketIds));
    }

    // embeddings: cleared via the shared predicate, WHILE notes + tickets still
    // exist (its subquery reads them). Must precede the notes/tickets deletes.
    // Dynamic import breaks the cycle documented at the top of this file.
    const { clearProjectKnowledge, moveChatDoc } = await import("./knowledge.js");
    // The chats are kept: their documents leave the project before its knowledge is cleared.
    for (const chat of await tx.select({ id: chatSessions.id }).from(chatSessions).where(eq(chatSessions.projectId, projectId))) {
      await moveChatDoc(`${projectId}:${chat.id}`, chat.id, tx);
    }
    await clearProjectKnowledge(projectId, tx);

    if (noteIds.length) await tx.delete(notes).where(inArray(notes.id, noteIds));
    await tx.delete(tickets).where(eq(tickets.projectId, projectId));
    await tx.delete(chatSchedules).where(eq(chatSchedules.projectId, projectId));
    // The chats stay, without a project; the SDK session belonged to the project's folder.
    await tx.update(chatSessions).set({ projectId: null, sdkSessionId: null }).where(eq(chatSessions.projectId, projectId));
    await tx.delete(projectSettings).where(eq(projectSettings.projectId, projectId));
    await tx.delete(projects).where(eq(projects.id, projectId));
  });
}

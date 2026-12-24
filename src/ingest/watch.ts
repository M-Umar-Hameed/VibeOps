import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { and, eq, inArray } from "drizzle-orm";
import { db } from "../db/client.js";
import { embeddings } from "../db/schema.js";
import { upsertVaultFile, deleteVaultFile, fileHash, fileHashBytes, WRITE_BATCH } from "../services/knowledge.js";
import { sweepUnindexedNotes } from "../services/notes.js";
import { sql } from "drizzle-orm";
import { getEmbedder, type Embedder } from "../knowledge/embedder.js";
import { convertPdf } from "./pdf.js";
import { decodeText } from "./sessions/tail.js";
import { getSetting } from "../services/settings.js";
import { listProjects } from "../services/projects.js";
import { defaultProjectVaultPath, resolveProjectVaultPath, vaultFolderProject, vaultProjectMap } from "./vault-path.js";
import { errorReason } from "../services/errors.js";

let pdfConverter: (path: string) => Promise<string> = convertPdf;
export function setPdfConverter(fn: (path: string) => Promise<string>) { pdfConverter = fn; }

function walkDocs(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const s = statSync(p);
    if (s.isDirectory()) out.push(...walkDocs(p));
    else if (name.endsWith(".md") || name.toLowerCase().endsWith(".pdf")) out.push(p);
  }
  return out;
}

export async function reindexFile(absPath: string, embedder: Embedder, ref: string = absPath): Promise<boolean> {
  const isPdf = absPath.toLowerCase().endsWith(".pdf");
  const hash = isPdf ? fileHashBytes(readFileSync(absPath)) : fileHash(decodeText(readFileSync(absPath)));
  const [existing] = await db.select({ h: embeddings.contentHash }).from(embeddings)
    .where(and(eq(embeddings.sourceKind, "vault"), eq(embeddings.sourceRef, ref), eq(embeddings.chunkIndex, 0))).limit(1);
  if (existing && existing.h === hash) return false;
  const text = isPdf ? await pdfConverter(absPath) : decodeText(readFileSync(absPath));
  // Legacy global refs (ref === absPath) take their project from the folder map; project-vault
  // refs keep their uuid scope. ponytail: root is the configured vault path, so a startWatcher(customPath)
  // override that differs from it gets no folder mapping; one map read + project lookup per file.
  const projectId = ref === absPath
    ? vaultFolderProject(await vaultProjectMap(), await resolveVaultPath(), absPath)
    : undefined;
  await upsertVaultFile(ref, text, embedder, hash, projectId);
  return true;
}

// Re-scope legacy vault rows to the current folder map. Writes project_id in place; takes no
// embedder, so nothing is re-embedded. Project-vault refs ("<uuid>:...") are left alone.
export async function applyVaultProjectMap(): Promise<number> {
  const root = await resolveVaultPath();
  const map = await vaultProjectMap();
  const rows = await db.selectDistinct({ ref: embeddings.sourceRef, pid: embeddings.projectId })
    .from(embeddings).where(eq(embeddings.sourceKind, "vault"));
  const moves = new Map<string | null, Set<string>>();
  for (const { ref, pid } of rows) {
    if (/^[0-9a-fA-F-]{36}:/.test(ref)) continue;
    // Files outside the configured root (old vault path) are not this map's to re-scope.
    const rel = relative(root, ref);
    if (rel.startsWith("..") || isAbsolute(rel)) continue;
    const target = vaultFolderProject(map, root, ref);
    if (target === pid) continue;
    if (!moves.has(target)) moves.set(target, new Set());
    moves.get(target)!.add(ref);
  }
  let changed = 0;
  for (const [target, refSet] of moves) {
    const list = [...refSet];
    changed += list.length;
    for (let i = 0; i < list.length; i += WRITE_BATCH) {
      await db.update(embeddings).set({ projectId: target })
        .where(and(eq(embeddings.sourceKind, "vault"), inArray(embeddings.sourceRef, list.slice(i, i + WRITE_BATCH))));
    }
  }
  return changed;
}

export async function indexVaultOnce(
  dir: string, embedder: Embedder, refFor: (absPath: string) => string = (p) => p,
): Promise<{ indexed: number; skipped: number }> {
  let indexed = 0, skipped = 0;
  for (const path of walkDocs(dir)) {
    try {
      if (await reindexFile(path, embedder, refFor(path))) indexed++; else skipped++;
    }
    catch (e) { console.error(`ingest failed for ${path}:`, errorReason(e)); }
  }
  return { indexed, skipped };
}

export async function handleUnlink(ref: string): Promise<void> {
  await deleteVaultFile(ref);
}

// Of two writes of one document at once the later one is refused, and its text would be missing
// until the file changes again. So each document waits for its last job.
const lastJob = new Map<string, Promise<void>>();
function inTurn(ref: string, job: () => Promise<void>): void {
  lastJob.set(ref, (lastJob.get(ref) ?? Promise.resolve()).then(job).catch(() => {}));
}

let watcher: import("chokidar").FSWatcher | null = null;
let starting = false;
let lastSync: Date | null = null;
let lastError: string | null = null;
let vaultPath: string | null = null;
let indexedCount = 0;

export function defaultVaultPath(homeDir = homedir()): string {
  return join(homeDir, ".vibeops", "vault");
}

// Resolution chain: explicit path (caller) > configured setting > default vault.
export async function resolveVaultPath(homeDir?: string): Promise<string> {
  return (await getSetting("obsidian.vault_path")) || defaultVaultPath(homeDir);
}

export async function getVaultStatus() {
  const [res] = await db.select({ count: sql<number>`cast(count(distinct source_ref) as int)` })
    .from(embeddings).where(eq(embeddings.sourceKind, "vault"));
  indexedCount = res?.count || 0;
  return {
    vaultPath: vaultPath ?? (await resolveVaultPath()),
    isRunning: watcher !== null,
    error: lastError,
    lastSync,
    indexedCount,
  };
}

export async function startWatcher(customPath?: string) {
  if (watcher || starting) return;
  starting = true;
  try {
    const dir = customPath ?? await resolveVaultPath();
    // The default vault may not exist yet outside embedded bootstrap (external-PG
    // mode); create it. Never create explicitly configured paths — typos should
    // surface as errors, not empty vaults.
    if (dir === defaultVaultPath()) mkdirSync(dir, { recursive: true });
    vaultPath = dir;
    lastError = null;
    const embedder = getEmbedder();
    try {
      await indexVaultOnce(dir, embedder);
      lastSync = new Date();
    } catch (e) {
      lastError = errorReason(e);
    }
    await sweepUnindexedNotes(embedder);

    const { default: chokidar } = await import("chokidar");
    watcher = chokidar.watch(dir, { ignoreInitial: true });
    const debounce = new Map<string, NodeJS.Timeout>();
    const reindex = (path: string) => {
      clearTimeout(debounce.get(path));
      debounce.set(path, setTimeout(() => inTurn(path, async () => {
        try { await reindexFile(path, embedder); lastSync = new Date(); lastError = null; }
        catch (e) { lastError = errorReason(e); console.error(`ingest failed for ${path}:`, errorReason(e)); }
      }), 300));
    };
    watcher.on("add", reindex).on("change", reindex).on("unlink", (p) => inTurn(p, () => handleUnlink(p)));
  } finally {
    starting = false;
  }
}

export async function stopWatcher() {
  if (watcher) {
    await watcher.close();
    watcher = null;
  }
}

const STARTER_README =
  "# VibeOps Vault\n\nDrop markdown files here — VibeOps indexes them into knowledge search automatically.\n" +
  "Open this folder as an Obsidian vault if you use Obsidian; any editor works.\n";

const projectWatchers = new Map<string, import("chokidar").FSWatcher>();
const watchedPath = new Map<string, string>();
const lastSyncByProject = new Map<string, Date>();
const lastErrorByProject = new Map<string, string | null>();

function vaultRef(projectId: string, root: string, absPath: string): string {
  return `${projectId}:${relative(root, absPath).split(sep).join("/")}`;
}

// Test/introspection helper: which project vaults are currently watched.
export function watchedProjectPaths(): Map<string, string> {
  return new Map(watchedPath);
}

async function startProjectVault(projectId: string, dir: string, embedder: Embedder): Promise<void> {
  // Same as the default global vault: create default dirs on demand with a
  // starter note; never create an explicitly overridden path (typos should
  // surface as errors, not empty vaults).
  if (dir === defaultProjectVaultPath(projectId)) {
    mkdirSync(dir, { recursive: true });
    const starter = join(dir, "README.md");
    if (!existsSync(starter)) writeFileSync(starter, STARTER_README);
  }
  const refOf = (absPath: string) => vaultRef(projectId, dir, absPath);
  lastErrorByProject.set(projectId, null);
  try {
    await indexVaultOnce(dir, embedder, refOf);
    lastSyncByProject.set(projectId, new Date());
  } catch (e) {
    lastErrorByProject.set(projectId, errorReason(e));
  }
  const { default: chokidar } = await import("chokidar");
  const w = chokidar.watch(dir, { ignoreInitial: true });
  const debounce = new Map<string, NodeJS.Timeout>();
  const reindex = (absPath: string) => {
    clearTimeout(debounce.get(absPath));
    debounce.set(absPath, setTimeout(() => inTurn(refOf(absPath), async () => {
      try { await reindexFile(absPath, embedder, refOf(absPath)); lastSyncByProject.set(projectId, new Date()); lastErrorByProject.set(projectId, null); }
      catch (e) { lastErrorByProject.set(projectId, errorReason(e)); console.error(`ingest failed for ${absPath}:`, errorReason(e)); }
    }), 300));
  };
  w.on("add", reindex).on("change", reindex).on("unlink", (p) => inTurn(refOf(p), () => handleUnlink(refOf(p))));
  projectWatchers.set(projectId, w);
  watchedPath.set(projectId, dir);
}

let rescanChain: Promise<void> = Promise.resolve();
// Serialized so a boot rescan and a settings-triggered rescan never double-watch.
// Optional projectIds filter: when provided, only those projects are rescanned
// (used by tests to avoid full-DB scan; production passes no filter).
export function rescanProjectVaults(embedder: Embedder = getEmbedder(), projectIds?: string[]): Promise<void> {
  rescanChain = rescanChain
    .then(() => doRescanProjectVaults(embedder, projectIds))
    .catch((e) => { console.warn(`project vault rescan failed: ${errorReason(e)}`); });
  return rescanChain;
}

async function doRescanProjectVaults(embedder: Embedder, projectIds?: string[]): Promise<void> {
  const allProjects = await listProjects();
  const projects = projectIds ? allProjects.filter((p) => projectIds.includes(p.id)) : allProjects;
  const desired = new Map<string, string>();
  for (const p of projects) {
    desired.set(p.id, await resolveProjectVaultPath(p.id));
  }
  // Stop watchers for removed projects or changed override paths.
  // When filtering, only consider filtered project IDs for stop logic.
  for (const [pid, w] of projectWatchers) {
    if (projectIds && !projectIds.includes(pid)) continue; // not in filter scope
    if (!desired.has(pid) || watchedPath.get(pid) !== desired.get(pid)) {
      await w.close();
      projectWatchers.delete(pid);
      watchedPath.delete(pid);
    }
  }
  // Start watchers for new or re-pointed projects.
  for (const [pid, dir] of desired) {
    if (projectWatchers.has(pid)) continue;
    await startProjectVault(pid, dir, embedder);
  }
}

export async function stopProjectVaults(): Promise<void> {
  for (const [, w] of projectWatchers) await w.close();
  projectWatchers.clear();
  watchedPath.clear();
  lastSyncByProject.clear();
  lastErrorByProject.clear();
}

export async function getProjectVaultStatus(projectId: string) {
  const [res] = await db.select({ count: sql<number>`cast(count(distinct source_ref) as int)` })
    .from(embeddings)
    .where(and(eq(embeddings.sourceKind, "vault"), sql`source_ref LIKE ${projectId + ":%"}`));
  return {
    projectId,
    vaultPath: watchedPath.get(projectId) ?? (await resolveProjectVaultPath(projectId)),
    isRunning: projectWatchers.has(projectId),
    indexedCount: res?.count || 0,
    lastSync: lastSyncByProject.get(projectId) ?? null,
    error: lastErrorByProject.get(projectId) ?? null,
  };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.env.VAULT_PATH && await startWatcher(process.env.VAULT_PATH);
}


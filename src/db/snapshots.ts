import { readdirSync, rmSync, statfsSync, statSync } from "node:fs";
import { cp, readdir, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

// Rolling known-good copies of the embedded data dir. Siblings named
// `<data>.good-<ts>`, with AFTER_CRASH when made after an unclean end; keep the last N clean ones, prune older. Replaces the retired
// failure-time `.broken-<ts>` copy (which grew unbounded).
export const KEEP_SNAPSHOTS = 2;
export const AFTER_CRASH = "-after-crash";
const SPARE_BYTES = 1024 ** 3;

function prefix(dataDir: string): string {
  return `${basename(dataDir)}.good-`;
}

// In-progress copies. Not prefixed `.good-`, so latest/prune never see them.
function tmpPrefix(dataDir: string): string {
  return `${basename(dataDir)}.goodtmp-`;
}

export async function removeTempSnapshots(dataDir: string): Promise<void> {
  const dir = dirname(dataDir);
  const pref = tmpPrefix(dataDir);
  for (const f of (await readdir(dir)).filter((f) => f.startsWith(pref)))
    await rm(join(dir, f), { recursive: true, force: true });
}

function freeOnVolume(dir: string): number {
  const s = statfsSync(dir);
  return s.bavail * s.bsize;
}

async function folderBytes(dir: string): Promise<number> {
  let sum = 0;
  // A file the running database removes meanwhile counts as nothing.
  for (const f of await readdir(dir, { recursive: true })) {
    const s = await stat(join(dir, f)).catch(() => null);
    if (s?.isFile()) sum += s.size;
  }
  return sum;
}

async function makeRoom(dataDir: string, freeBytes: (dir: string) => number): Promise<void> {
  const need = (await folderBytes(dataDir)) + SPARE_BYTES;
  const dir = dirname(dataDir);
  if (freeBytes(dir) >= need) return;
  const snaps = listSnapshots(dataDir);
  const last = snaps.filter((f) => !f.endsWith(AFTER_CRASH)).at(-1) ?? snaps.at(-1);
  for (const f of snaps) if (f !== last) rmSync(join(dir, f), { recursive: true, force: true });
  const missing = need - freeBytes(dir);
  if (missing > 0) {
    throw new Error(`not enough free space for a copy of the database: ${Math.ceil(missing / 1024 ** 2)} MB more is needed on the disk of ${dir}`);
  }
}

// Copies into a temp sibling, renames to `<data>.good-<ts>` only when complete,
// then prunes. `hold` pauses writers for the copy and returns the release.
export async function snapshotGood(
  dataDir: string,
  ts: string,
  keep = KEEP_SNAPSHOTS,
  deps: { cp?: typeof cp; hold?: () => Promise<() => void>; freeBytes?: (dir: string) => number } = {},
): Promise<string> {
  const path = `${dataDir}.good-${ts}`;
  const tmp = join(dirname(dataDir), `${tmpPrefix(dataDir)}${ts}`);
  await removeTempSnapshots(dataDir);
  await makeRoom(dataDir, deps.freeBytes ?? freeOnVolume);
  const release = deps.hold ? await deps.hold() : () => {};
  try {
    await (deps.cp ?? cp)(dataDir, tmp, { recursive: true });
  } catch (e) {
    await rm(tmp, { recursive: true, force: true });
    throw e;
  } finally {
    release();
  }
  await rename(tmp, path);
  pruneSnapshots(dataDir, keep);
  return path;
}

// Oldest first.
function listSnapshots(dataDir: string): string[] {
  const pref = prefix(dataDir);
  return readdirSync(dirname(dataDir)).filter((f) => f.startsWith(pref)).sort();
}

// Keeps the newest `keep` clean copies, and the newest crash copy only when it is newer than all of
// them. So a crash never removes the last copy from a clean end.
export function pruneSnapshots(dataDir: string, keep: number): void {
  const snaps = listSnapshots(dataDir);
  const kept = new Set(snaps.filter((f) => !f.endsWith(AFTER_CRASH)).slice(-keep));
  const newest = snaps.at(-1);
  if (newest?.endsWith(AFTER_CRASH)) kept.add(newest);
  for (const f of snaps) if (!kept.has(f)) rmSync(join(dirname(dataDir), f), { recursive: true, force: true });
}

// Newest `<data>.good-*` sibling, or null. Timestamps are lexicographically
// sortable (ISO with `:`/`.` -> `-`), so string sort == chronological.
export function latestGoodSnapshot(dataDir: string): string | null {
  try {
    const newest = listSnapshots(dataDir).at(-1);
    return newest ? join(dirname(dataDir), newest) : null;
  } catch {
    return null;
  }
}

export const SNAPSHOT_MAX_AGE_MS = 24 * 60 * 60 * 1000; // 24h

// Boot-snapshot decision. Skip ONLY when the previous shutdown was clean AND the
// newest snapshot is younger than SNAPSHOT_MAX_AGE_MS. Every other case takes a
// snapshot: unclean shutdown, no snapshot yet, or a stale one.
export function shouldSnapshot(
  dataDir: string,
  prevShutdownClean: boolean,
  now: number,
): { take: boolean; reason: string } {
  if (!prevShutdownClean) return { take: true, reason: "unclean shutdown" };
  const latest = latestGoodSnapshot(dataDir);
  if (!latest) return { take: true, reason: "no snapshot yet" };
  const ageS = Math.round((now - statSync(latest).mtimeMs) / 1000);
  if (now - statSync(latest).mtimeMs >= SNAPSHOT_MAX_AGE_MS)
    return { take: true, reason: `snapshot stale (${ageS}s old)` };
  return { take: false, reason: `clean shutdown, snapshot ${ageS}s old` };
}

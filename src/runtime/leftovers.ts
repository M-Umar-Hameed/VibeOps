import { readFileSync, statSync, unlinkSync, lstatSync, readdirSync } from "node:fs";
import { readdir, rm, lstat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pidAlive } from "../db/lifecycle.js";
import { dropLink, isLink } from "../forge/sandbox.js";
import { inUseTestHome } from "./test-home.js";
import { systemTempDir } from "./temp-dir.js";

// Exactly the names VibeOps makes itself; anything else in the temporary folder is not ours.
const HOME_NAME = [
  /^vibeops-worker-home-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
  /^vibeops-check-home-[0-9a-zA-Z]{6}$/,
  /^vibeops-test-home-[0-9a-zA-Z]{6}$/,
];
const DAY_MS = 24 * 60 * 60_000;
const SWEEP_LIMIT = 200;
const AGAIN_MS = 10 * 60_000;
const MARKS_DAYS = 7;
const PAUSE_EVERY = 200;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// Bytes of the files under dir, never entering a link (onLink gets each one instead). Yields after every 200 files so the server keeps answering.
export async function treeBytes(dir: string, pauseMs = 5, onLink?: (path: string) => void): Promise<number> {
  let total = 0;
  let seen = 0;
  const walk = async (d: string): Promise<void> => {
    const entries = await readdir(d, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      const full = join(d, e.name);
      if (e.isSymbolicLink() || (e.isDirectory() && isLink(full))) { onLink?.(full); continue; }
      if (e.isDirectory()) { await walk(full); continue; }
      try { total += (await lstat(full)).size; } catch { /* vanished mid-walk */ }
      if (++seen % PAUSE_EVERY === 0) await sleep(pauseMs);
    }
  };
  await walk(dir);
  return total;
}

function newestTime(home: string): number {
  let newest = 0;
  for (const p of [home, join(home, ".vibeops"), join(home, "data"), join(home, "data", "postmaster.pid")]) {
    try { newest = Math.max(newest, statSync(p).mtimeMs); } catch { /* not there */ }
  }
  return newest;
}

function livingDatabase(home: string): boolean {
  try {
    const pid = Number.parseInt(readFileSync(join(home, "data", "postmaster.pid"), "utf8").split(/\r?\n/)[0], 10);
    return Number.isInteger(pid) && pid > 0 && pidAlive(pid);
  } catch { return false; }
}

function unlinkLink(p: string): void {
  try { unlinkSync(p); } catch { try { dropLink(p); } catch { /* left; the recursive delete does not follow it */ } }
}

export type SweepOpts = { dir?: string; now?: number; limit?: number; pauseMs?: number; inUse?: (path: string) => boolean };

// The current temporary folder and, when storage.tempDir moved it, the folder of the system.
function tempFolders(): string[] {
  return [...new Set([tmpdir(), systemTempDir()])];
}

function homesIn(dir: string): string[] {
  try { return readdirSync(dir).filter((n) => HOME_NAME.some((re) => re.test(n))); } catch { return []; }
}

export async function sweepLeftovers(o: SweepOpts = {}): Promise<{ removed: number; bytes: number }> {
  const now = o.now ?? Date.now();
  const limit = o.limit ?? SWEEP_LIMIT;
  const pauseMs = o.pauseMs ?? 50;
  const inUse = o.inUse ?? inUseTestHome;
  let removed = 0;
  let bytes = 0;
  let tried = 0;
  for (const dir of o.dir ? [o.dir] : tempFolders()) {
    for (const name of homesIn(dir)) {
      if (tried >= limit) break;
      const path = join(dir, name);
      try {
        if (!lstatSync(path).isDirectory() || inUse(path) || now - newestTime(path) < DAY_MS || livingDatabase(path)) continue;
        tried++;
        const size = await treeBytes(path, pauseMs, unlinkLink);
        await rm(path, { recursive: true, force: true });
        removed++;
        bytes += size;
        await sleep(pauseMs);
      } catch (e) {
        console.warn(`leftovers: ${name} not removed: ${(e as Error).message}`);
      }
    }
  }
  console.log(`leftovers: removed ${removed} folders, ${(bytes / 1048576).toFixed(1)} MB`);
  return { removed, bytes };
}

// The pictures of browser_marks (src/browser/marks-run.ts) show what a page looked like in a chat; nobody opens them after a week.
export async function sweepMarks(dir = join(tmpdir(), "vibeops-marks"), now = Date.now()): Promise<number> {
  let removed = 0;
  for (const e of await readdir(dir, { recursive: true, withFileTypes: true }).catch(() => [])) {
    if (!e.isFile() || !/^marks-[0-9a-f-]{36}\.png$/.test(e.name)) continue;
    const file = join(e.parentPath, e.name);
    if (now - (await lstat(file)).mtimeMs < MARKS_DAYS * DAY_MS) continue;
    await rm(file, { force: true });
    removed++;
  }
  return removed;
}

// A minute after the start (not while the server starts), then once a day; a long backlog goes on every ten minutes.
export function startLeftoverSweep(): void {
  const run = () => void (async () => {
    await sweepMarks();
    if ((await sweepLeftovers()).removed >= SWEEP_LIMIT) setTimeout(run, AGAIN_MS).unref();
  })().catch((e) => console.warn(`leftovers: sweep failed: ${(e as Error).message}`));
  setTimeout(run, 60_000).unref();
  setInterval(run, DAY_MS).unref();
}

// Size of what the sweep would look at, for the storage table: every folder with an exact name, whatever its age.
export async function leftoversSize(dir?: string, pauseMs = 5): Promise<number> {
  let total = 0;
  for (const d of dir ? [dir] : tempFolders()) {
    for (const name of homesIn(d)) total += await treeBytes(join(d, name), pauseMs);
  }
  return total;
}

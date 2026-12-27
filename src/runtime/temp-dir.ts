import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { diskSpaceReader } from "../forge/sandbox.js";

const KEYS = ["TEMP", "TMP", "TMPDIR"] as const;
const MIN_FREE_BYTES = 2 * 1024 ** 3;

// The temporary folder and the three variables as the server got them; an empty setting puts them back.
let system: { dir: string; env: Record<string, string | undefined> } | null = null;
function remember() {
  system ??= { dir: tmpdir(), env: Object.fromEntries(KEYS.map((k) => [k, process.env[k]])) };
  return system;
}

// Step by step: the recursive call of Node never comes back from a place like /proc on Linux, and the whole server stands still with it.
function makeFolder(dir: string): void {
  if (existsSync(dir)) return;
  const above = dirname(dir);
  if (above === dir) throw new Error(`${dir} does not exist`);
  makeFolder(above);
  mkdirSync(dir);
}

export function checkTempDir(value: string): string | null {
  if (!isAbsolute(value)) return "the folder must be a full path";
  try { makeFolder(value); } catch (e) { return `the folder cannot be made: ${(e as Error).message}`; }
  const probe = join(value, `.vibeops-probe-${randomUUID()}`);
  try { writeFileSync(probe, "x"); rmSync(probe); } catch (e) { return `the folder cannot be written: ${(e as Error).message}`; }
  try { if (diskSpaceReader.read(value).freeBytes < MIN_FREE_BYTES) return "less than 2 GB free on that drive"; } catch (e) { return `the free space of that drive cannot be read: ${(e as Error).message}`; }
  return null;
}

export function applyTempDir(value: string | null): string | null {
  const saved = remember();
  const reason = value ? checkTempDir(value) : null;
  const usable = value && !reason ? value : null;
  for (const k of KEYS) {
    const next = usable ?? saved.env[k];
    if (next == null) delete process.env[k];
    else process.env[k] = next;
  }
  return reason;
}

export function systemTempDir(): string {
  return remember().dir;
}

// The current temporary folder and, when storage.tempDir moved it, the folder of the system: older files lie there.
export function tempFolders(): string[] {
  return [...new Set([tmpdir(), systemTempDir()])];
}

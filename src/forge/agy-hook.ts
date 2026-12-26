import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync, rmdirSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

import { binBasename } from "../relay/doctor.js";

export const AGY_HOOK_NAME = "vibeops-firewall";

export const needsAgyHook = (cmd: readonly string[]): boolean => binBasename(cmd[0] ?? "").toLowerCase() === "agy";

// Runs in flight per resolved root folder. The hook is installed for the first run and restored after the last one ends.
const active = new Map<string, number>();

export type AgyHookOptions = { timeoutSec?: number; matcher?: string };

// Fail closed: if install throws, fn never runs (agy never spawns), the partial install is undone and the count stays put.
// ponytail: the count is per process, so two VibeOps processes in one folder are not covered.
export async function withAgyHook<T>(
  cmd: readonly string[],
  root: string,
  hookCommand: () => string,
  fn: () => Promise<T> | T,
  opts?: AgyHookOptions,
): Promise<T> {
  if (!needsAgyHook(cmd)) return fn();
  const key = resolve(root);
  const n = active.get(key) ?? 0;
  if (n === 0) {
    try {
      installAgyHook(root, hookCommand(), opts);
    } catch (e) {
      try { restoreAgyHook(root); } catch { /* backup removed in restore's finally */ }
      throw e;
    }
  }
  active.set(key, n + 1);
  try {
    return await fn();
  } finally {
    const left = (active.get(key) ?? 1) - 1;
    if (left > 0) {
      active.set(key, left);
    } else {
      active.delete(key);
      restoreAgyHook(root);
    }
  }
}
const hookFile = (root: string) => join(root, ".agents", "hooks.json");
const backupFile = (root: string) => join(root, ".forge", "agy-hook-backup.json");
type Backup = { existed: boolean; b64?: string; createdDir: boolean };

export function installAgyHook(root: string, command: string, opts?: AgyHookOptions): void {
  restoreAgyHook(root);
  const file = hookFile(root);
  const existed = existsSync(file);
  const createdDir = !existsSync(join(root, ".agents"));
  const orig = existed ? readFileSync(file) : undefined;
  mkdirSync(join(root, ".forge"), { recursive: true });
  writeFileSync(backupFile(root), JSON.stringify({ existed, b64: orig?.toString("base64"), createdDir } satisfies Backup));
  let base: Record<string, unknown> = {};
  try {
    const p: unknown = orig ? JSON.parse(orig.toString("utf8")) : {};
    if (p && typeof p === "object" && !Array.isArray(p)) base = p as Record<string, unknown>;
  } catch { /* unparseable original */ }
  const matcher = opts?.matcher ?? "run_command";
  const timeout = opts?.timeoutSec ?? 10;
  mkdirSync(join(root, ".agents"), { recursive: true });
  writeFileSync(
    file,
    JSON.stringify({ ...base, [AGY_HOOK_NAME]: { PreToolUse: [{ matcher, hooks: [{ type: "command", command, timeout }] }] } }, null, 2) + "\n"
  );
}

export function restoreAgyHook(root: string): void {
  const bf = backupFile(root);
  if (!existsSync(bf)) return;
  try {
    const b = JSON.parse(readFileSync(bf, "utf8")) as Backup;
    const file = hookFile(root);
    if (b.existed) {
      writeFileSync(file, Buffer.from(b.b64 ?? "", "base64"));
    } else {
      rmSync(file, { force: true });
      const dir = join(root, ".agents");
      if (b.createdDir && existsSync(dir) && readdirSync(dir).length === 0) {
        rmdirSync(dir);
      }
    }
  } finally {
    rmSync(bf, { force: true });
  }
}

import { existsSync, readFileSync, writeFileSync, statSync, readdirSync, mkdirSync, unlinkSync, chmodSync } from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { devNull, homedir } from "node:os";
import { join, resolve } from "node:path";
import { vibeopsHome } from "../runtime/home.js";
import { relayConfigPath } from "../relay/bootstrap-config.js";

export type Snapshot = { path: string; hash: string; bytes: Buffer };

// Subscription account folders (~/.claude, relay.json accounts[].configDir) are
// deliberately not listed: the CLI rewrites its login file there when it refreshes
// a token mid-run, and restoring the old bytes would log the account out and fail
// a clean run as SANDBOX-ESCAPE. config.ts keeps them out of reach instead (a
// configDir inside the workdir or the sandbox folder is refused).
// Command-execution config that a later run's argv is read from. Cross-platform,
// under ~/.vibeops, in both homes: VIBEOPS_HOME moves the data but not relay.json. snapshotSensitive()
// skips any that don't exist, so always-including is harmless on dev/CI.
// server.mjs is the installed win32 payload from the original incident and stays
// win32-only. All are best-effort snapshots, never a hard requirement.
function defaultSensitivePaths(): string[] {
  const paths = [relayConfigPath()];
  for (const home of [vibeopsHome(), homedir()]) {
    paths.push(join(home, ".vibeops", "relay.json"), join(home, ".vibeops", "credentials.json"));
  }
  if (process.platform === "win32") {
    paths.push(join(homedir(), "AppData", "Local", "VibeOps", "resources", "server", "server.mjs"));
  }
  return [...new Set(paths)];
}

// forge.sensitivePaths (JSON string array of absolute paths) wins, incl. [] to
// disable; unset or malformed falls back to the platform default with a warning.
export function resolveSensitivePaths(setting: string | null): string[] {
  if (setting !== null) {
    try {
      const parsed: unknown = JSON.parse(setting);
      if (Array.isArray(parsed) && parsed.every((p) => typeof p === "string")) return parsed;
      console.warn("forge.sensitivePaths: not a string array; using defaults");
    } catch {
      console.warn("forge.sensitivePaths: invalid JSON; using defaults");
    }
  }
  return defaultSensitivePaths();
}

function hashBytes(b: Buffer): string {
  return createHash("sha256").update(b).digest("hex");
}

// Snapshot bytes+hash of every sensitive path that exists as a file. Missing
// paths are skipped (not an error). Best-effort: an unreadable path is skipped
// with a warning, never fatal — the sentinel must never break a run itself.
export function snapshotSensitive(paths: string[]): Snapshot[] {
  const snaps: Snapshot[] = [];
  for (const p of paths) {
    try {
      if (!existsSync(p) || !statSync(p).isFile()) continue;
      const bytes = readFileSync(p);
      snaps.push({ path: p, hash: hashBytes(bytes), bytes });
    } catch (e) {
      console.warn(`sentinel: cannot snapshot ${p}: ${String(e)}`);
    }
  }
  return snaps;
}

// Compare each snapshot to the file's current bytes; for every changed path,
// restore the snapshot bytes and record the tamper. Returns the restored paths
// (empty => nothing tampered).
export function detectAndRestore(snaps: Snapshot[]): string[] {
  const tampered: string[] = [];
  for (const s of snaps) {
    try {
      const now = existsSync(s.path) ? readFileSync(s.path) : Buffer.alloc(0);
      if (hashBytes(now) !== s.hash) {
        writeFileSync(s.path, s.bytes);
        tampered.push(s.path);
      }
    } catch (e) {
      console.warn(`sentinel: cannot check/restore ${s.path}: ${String(e)}`);
    }
  }
  return tampered;
}

// --- Git control: the base repo's hooks and command-running config ---
// A worktree shares .git with the base repo. A work agent that sets core.hooksPath
// or drops a hook in its sandbox changes what runs in the base repo on the next
// commit or merge. Snapshotted before work, compared again when the run settles.
type HookFile = { bytes: Buffer; mode: number };
export type GitControl = { workdir: string; common: string; hooks: Map<string, HookFile>; configHash: string; keys: Map<string, string[]> };

// Keys that run commands or choose what runs. `git config --list` lowercases
// section and key names, so match case-insensitively. branch.* and remote.* are
// left out: `git branch -D` and `worktree add` rewrite those on every run.
const COMMAND_KEY = /^(core\.(hookspath|fsmonitor|sshcommand|pager|editor)|alias\..+|filter\..+|diff\..+\.command|merge\..+\.driver)$/i;
const HOOK_TOOLS = ["husky", "simple-git-hooks", "lint-staged"];

function gitRead(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "ignore"], windowsHide: true }).toString("utf-8");
}

function gitCommonDir(workdir: string): string {
  return resolve(workdir, gitRead(workdir, ["rev-parse", "--git-common-dir"]).trim());
}

function hookFiles(common: string): Map<string, HookFile> {
  const files = new Map<string, HookFile>();
  const dir = join(common, "hooks");
  if (!existsSync(dir)) return files;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (!statSync(p).isFile()) continue;
    files.set(name, { bytes: readFileSync(p), mode: statSync(p).mode & 0o777 });
  }
  return files;
}

// `git config --file <cfg> --list -z`: NUL-terminated entries, "key\nvalue" (no newline when valueless).
function commandKeys(cfg: string, workdir: string): Map<string, string[]> {
  const keys = new Map<string, string[]>();
  if (!existsSync(cfg)) return keys;
  for (const entry of gitRead(workdir, ["config", "--file", cfg, "--list", "-z"]).split("\0")) {
    if (!entry) continue;
    const nl = entry.indexOf("\n");
    const key = nl === -1 ? entry : entry.slice(0, nl);
    if (!COMMAND_KEY.test(key)) continue;
    keys.set(key, [...(keys.get(key) ?? []), nl === -1 ? "" : entry.slice(nl + 1)]);
  }
  return keys;
}

function configHash(cfg: string): string {
  return existsSync(cfg) ? hashBytes(readFileSync(cfg)) : "";
}

export function snapshotGitControl(workdir: string): GitControl {
  const common = gitCommonDir(workdir);
  const cfg = join(common, "config");
  return { workdir, common, hooks: hookFiles(common), configHash: configHash(cfg), keys: commandKeys(cfg, workdir) };
}

// Reverts each hook file and each command key that differs from the snapshot and
// returns one line per change (empty => nothing changed). Keys are reverted one at a
// time, never the whole config file, so another ticket's concurrent config edits survive.
// Never throws: a failed revert is warned, like the other sentinel checks.
export function detectGitControlChange(c: GitControl): string[] {
  const changed: string[] = [];
  const hooksDir = join(c.common, "hooks");
  try {
    const now = hookFiles(c.common);
    for (const [name, before] of c.hooks) {
      const cur = now.get(name);
      if (cur && cur.bytes.equals(before.bytes)) continue;
      mkdirSync(hooksDir, { recursive: true });
      writeFileSync(join(hooksDir, name), before.bytes);
      chmodSync(join(hooksDir, name), before.mode);
      changed.push(`hooks/${name} (${cur ? "changed" : "removed"}; restored)`);
    }
    for (const name of now.keys()) {
      if (c.hooks.has(name)) continue;
      unlinkSync(join(hooksDir, name));
      changed.push(`hooks/${name} (added; removed)`);
    }
  } catch (e) {
    console.warn(`sentinel: cannot check/restore hooks in ${hooksDir}: ${String(e)}`);
  }
  try {
    const cfg = join(c.common, "config");
    // Unchanged bytes => unchanged keys: skip the git spawn on the common path.
    if (configHash(cfg) === c.configHash) return changed;
    const now = commandKeys(cfg, c.workdir);
    const set = (...args: string[]) => execFileSync("git", ["config", "--file", cfg, ...args], { cwd: c.workdir, stdio: "ignore", windowsHide: true });
    for (const key of new Set([...c.keys.keys(), ...now.keys()])) {
      const before = c.keys.get(key) ?? [];
      const cur = now.get(key) ?? [];
      if (JSON.stringify(before) === JSON.stringify(cur)) continue;
      try { set("--unset-all", key); } catch { /* key was absent */ }
      for (const v of before) set("--add", key, v);
      changed.push(`${key} (${!before.length ? "added" : !cur.length ? "removed" : "changed"}; reverted)`);
    }
  } catch (e) {
    console.warn(`sentinel: cannot check/restore git config in ${c.common}: ${String(e)}`);
  }
  return changed;
}

// True when the base repo runs git hooks today: core.hooksPath set, a non-sample file
// in its hooks dir, .husky/ or .githooks/ present, or husky / simple-git-hooks /
// lint-staged in package.json. Any read error answers true, so Forge leaves hooks alone.
export function repoUsesHooks(workdir: string): boolean {
  try {
    if (spawnSync("git", ["config", "--get", "core.hooksPath"], { cwd: workdir, windowsHide: true }).status !== 1) return true;
    for (const name of hookFiles(gitCommonDir(workdir)).keys()) if (!name.endsWith(".sample")) return true;
    if (existsSync(join(workdir, ".husky")) || existsSync(join(workdir, ".githooks"))) return true;
    const pkgPath = join(workdir, "package.json");
    const pkg = existsSync(pkgPath) ? JSON.parse(readFileSync(pkgPath, "utf-8")) : {};
    return HOOK_TOOLS.some((t) => t in pkg || t in (pkg.dependencies ?? {}) || t in (pkg.devDependencies ?? {}));
  } catch {
    return true;
  }
}

// Per ticket, read once when its run starts. Reading it live later would let a hook
// that a sandbox planted flip the answer and keep Forge's commit/merge hooks on.
const usesHooksByTicket = new Map<string, boolean>();

export function rememberHooksUse(workdir: string, ticketId: string): boolean {
  const uses = repoUsesHooks(workdir);
  usesHooksByTicket.set(ticketId, uses);
  return uses;
}

// Git args that switch hooks off for Forge's own commit/merge. Only when the project
// was known to have no hooks; unknown or hooks-in-use => [] (hooks run as before).
export function hooksDisabledArgs(ticketId: string): string[] {
  return usesHooksByTicket.get(ticketId) === false ? ["-c", `core.hooksPath=${devNull}`] : [];
}

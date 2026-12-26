import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { newTestHome } from "../runtime/test-home.js";
import { isAbsolute, join, normalize } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { killTree, dropTestHome } from "../relay/invoke.js";
import { noLogins } from "../relay/accounts.js";
import { matchAny } from "./policy.js";
import { SECRET_ENV_NAME } from "./redact.js";

export type CheckResult = { command: string; code: number; tail: string; timedOut: boolean };
export type ScopedCheck = { cmd: string; paths: string[] };
export type CheckEntry = string | ScopedCheck;

export const CHECK_TIMEOUT_MS = 5 * 60_000;
const CHECK_TIMEOUT_MIN_MS = 60_000;
const CHECK_TIMEOUT_MAX_MS = 3_600_000;
// forge.checkTimeoutMs.<projectId>, then forge.checkTimeoutMs; first positive integer wins, clamped.
export function resolveCheckTimeoutMs(...settings: (string | null)[]): number {
  for (const s of settings) {
    const n = s === null ? NaN : Number(s.trim());
    if (Number.isInteger(n) && n > 0) return Math.min(CHECK_TIMEOUT_MAX_MS, Math.max(CHECK_TIMEOUT_MIN_MS, n));
  }
  return CHECK_TIMEOUT_MS;
}
const TAIL_LINES = 100;
const MAX_CHECKS = 10;
const OUTPUT_CAP = 200_000;
const EXIT_DRAIN_MS = 2_000;

function isCheckEntry(c: unknown): c is CheckEntry {
  if (typeof c === "string") return true;
  if (typeof c !== "object" || c === null) return false;
  const o = c as { cmd?: unknown; paths?: unknown };
  return typeof o.cmd === "string" && Array.isArray(o.paths) && o.paths.length > 0 && o.paths.every((p) => typeof p === "string");
}

// forge.checks.<projectId>, then forge.checks (JSON arrays of shell commands or {cmd, paths}) win;
// unset or invalid falls through to detection: package.json with a typecheck
// script in the sandbox -> ["npm run typecheck"], else []. Detected once per run, never persisted.
export function resolveChecks(setting: string | null, sandbox: string, fallback: string | null = null, detect = true): CheckEntry[] {
  for (const s of [setting, fallback]) {
    if (s === null) continue;
    try {
      const parsed: unknown = JSON.parse(s);
      if (Array.isArray(parsed) && parsed.every(isCheckEntry)) {
        return parsed.slice(0, MAX_CHECKS);
      }
    } catch { /* invalid JSON -> next */ }
  }
  if (!detect) return [];
  try {
    const pkg = JSON.parse(readFileSync(join(sandbox, "package.json"), "utf-8"));
    if (pkg?.scripts?.typecheck) return ["npm run typecheck"];
  } catch { /* no package.json */ }
  return [];
}

// Plain strings always run. A scoped entry is skipped only when the changed list is known,
// non-empty and no path matches its globs; null (diff unavailable) runs everything.
export function selectChecks(entries: CheckEntry[], changed: string[] | null): { run: string[]; skipped: ScopedCheck[] } {
  const run: string[] = [];
  const skipped: ScopedCheck[] = [];
  for (const e of entries) {
    if (typeof e === "string") run.push(e);
    else if (changed && changed.length && !changed.some((p) => matchAny(p, e.paths))) skipped.push(e);
    else run.push(e.cmd);
  }
  return { run, skipped };
}

export function tailLines(text: string, n = TAIL_LINES): string {
  return text.trimEnd().split(/\r?\n/).slice(-n).join("\n");
}

function runOne(
  command: string, cwd: string, timeoutMs: number,
  onSpawn?: (c: ChildProcess) => void,
): Promise<CheckResult> {
  const home = newTestHome("check"); // a name only: the check makes the folder if it writes there
  return new Promise<CheckResult>((resolve) => {
    // shell:true — commands are operator-authored strings like "npm run typecheck".
    // A check runs project tests; it must never reach the server's own home or database.
    // Server secrets (*_PASSWORD/_TOKEN/_SECRET/_KEY) never reach checks; a check command that needs one sets it itself.
    const serverEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== "DATABASE_URL" && !SECRET_ENV_NAME.test(k)));
    const env = { ...serverEnv, ...noLogins(home), VIBEOPS_HOME: home, VIBEOPS_TEST_EMBEDDED: process.env.VIBEOPS_TEST_EMBEDDED ?? "1" };
    const child = spawn(command, { cwd, env, shell: true, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    onSpawn?.(child);
    let out = "";
    let timedOut = false;
    let settled = false;
    let exitTimer: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(() => { timedOut = true; void killTree(child); }, timeoutMs);
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    const cap = (d: string) => { out += d; if (out.length > OUTPUT_CAP) out = out.slice(-OUTPUT_CAP); };
    child.stdout?.on("data", cap);
    child.stderr?.on("data", cap);
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (exitTimer) clearTimeout(exitTimer);
      if (timedOut) out += `\n[forge: check timed out after ${timeoutMs / 1000}s]`;
      resolve({ command, code: timedOut ? (code || 124) : code, tail: tailLines(out), timedOut });
    };
    child.on("close", (code) => finish(code ?? 1));
    child.on("error", (e) => { out += String(e); finish(1); });
    // shell:true means the real command is a GRANDCHILD that inherits these pipes.
    // "close" waits for stdio EOF, so if it outlives the shell — which is exactly
    // what a killed hanging check looks like on POSIX — close never fires and this
    // promise never settles. Same defect, same fix as relay/invoke.ts: settle a
    // short drain after the process itself exits; close still wins the normal race.
    child.on("exit", (code) => {
      exitTimer = setTimeout(() => finish(code ?? 1), EXIT_DRAIN_MS);
      exitTimer.unref();
    });
  }).finally(() => dropTestHome(home));
}

// Sequential by design (non-goal: parallel checks).
export async function runChecks(
  commands: string[], cwd: string, timeoutMs = CHECK_TIMEOUT_MS,
  onSpawn?: (c: ChildProcess) => void,
): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  for (const command of commands) results.push(await runOne(command, cwd, timeoutMs, onSpawn));
  return results;
}

export function formatChecks(results: CheckResult[]): string {
  return results.map((r) => `$ ${r.command}\nexit ${r.code}\n${r.tail}`).join("\n\n");
}

function splitCheckSections(output: string): string[][] {
  const lines = output.split(/\r?\n/);
  const sections: string[][] = [];
  let current: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith("$ ") && i + 1 < lines.length && /^exit -?\d+$/.test(lines[i + 1])) {
      if (current.length > 0 && current[current.length - 1] === "") current.pop();
      if (current.length) sections.push(current);
      current = [lines[i], lines[i + 1]];
      i++;
      continue;
    }
    current.push(lines[i]);
  }
  if (current.length) sections.push(current);
  return sections;
}

export function filterCheckOutputToChanged(output: string, changed: readonly string[] | null): string {
  if (!changed || changed.length === 0 || !output) return output;
  const paths = changed.map((p) => p.replace(/\\/g, "/").replace(/^\.\//, "")).filter(Boolean);
  if (paths.length === 0) return output;

  return splitCheckSections(output)
    .map((lines) => {
      const hasHeader = lines.length >= 2 && lines[0].startsWith("$ ") && /^exit -?\d+$/.test(lines[1]);
      const header = hasHeader ? lines.slice(0, 2) : [];
      const body = hasHeader ? lines.slice(2) : lines;
      const kept: string[] = [];
      let matched = false;
      let contextLeft = 0;
      for (const line of body) {
        const norm = line.replace(/\\/g, "/");
        if (paths.some((p) => norm.includes(p))) {
          matched = true;
          kept.push(line);
          contextLeft = 2;
        } else if (contextLeft > 0) {
          kept.push(line);
          contextLeft--;
        }
      }
      return (matched ? [...header, ...kept] : lines).join("\n");
    })
    .join("\n\n");
}

const ENV_PATTERNS = [
  /is not recognized as an internal or external command/i,
  /(^|[\s:])command not found\b/im,
  /Cannot find package '[^']+' imported from/,
];

// Only as an error line: a failing assertion can quote the same text.
// The second form is node's TAP, which splits the error into error and name keys.
const DB_CRASH = /^\s*(?:(?:Caused by|Serialized Error|Error): )?RuntimeError: Aborted\(|^\s*error: 'Aborted\(.*\r?\n\s*code: .*\r?\n\s*name: 'RuntimeError'/m;

export function isDatabaseCrash(r: CheckResult): boolean {
  return r.code !== 0 && !r.timedOut && DB_CRASH.test(stripVTControlCharacters(r.tail));
}

export function isEnvironmentFailure(r: CheckResult): boolean {
  if (r.code === 0 || r.timedOut) return false;
  if (isDatabaseCrash(r)) return true;
  if (ENV_PATTERNS.some((re) => re.test(r.tail))) return true;
  return r.tail.split(/\r?\n/).some((line) => {
    if (/\bTS\d{3,5}\b/.test(line)) return false;
    const spec = line.match(/Cannot find module '([^']+)'/)?.[1];
    return spec !== undefined && isDependencySpecifier(spec);
  });
}

// A missing package or a path inside node_modules is the sandbox's deps; a missing
// relative or absolute source path is the worker's own broken import.
function isDependencySpecifier(spec: string): boolean {
  if (/[\\/]node_modules[\\/]/.test(spec)) return true;
  return !(spec.startsWith(".") || spec.startsWith("/") || spec.startsWith("\\") || /^[A-Za-z]:/.test(spec) || spec.startsWith("file:"));
}

export function environmentFailure(results: CheckResult[]): CheckResult | undefined {
  return results.find(isEnvironmentFailure);
}

export function reviewerSaysEnvironment(raw: string): string | undefined {
  let last: string | undefined;
  for (const m of raw.matchAll(/^\s*ENVIRONMENT:\s*(.+?)\s*$/gim)) {
    if (m[1]) last = m[1].trim();
  }
  return last;
}

export function resolveRequiredTools(setting: string | null, workdir: string, checkCmds: string[]): string[] {
  if (setting !== null) {
    try {
      const parsed: unknown = JSON.parse(setting);
      if (Array.isArray(parsed)) {
        const tools = parsed.map((d) => typeof d === "string" ? normalize(d).replace(/[\\/]+$/, "") : "");
        if (tools.every((d) => d && d !== "." && !d.includes(":") && !isAbsolute(d) && !d.split(/[\\/]/).includes(".."))) {
          return tools;
        }
      }
    } catch { /* fall through */ }
  }
  if (checkCmds.length > 0) {
    try {
      const pkg = JSON.parse(readFileSync(join(workdir, "package.json"), "utf-8"));
      if (pkg?.dependencies?.typescript || pkg?.devDependencies?.typescript) {
        return ["node_modules/typescript/bin/tsc"];
      }
    } catch { /* no package.json */ }
  }
  return [];
}

export function missingRequiredTools(workdir: string, tools: string[]): string[] {
  return tools.filter((t) => !existsSync(join(workdir, t)));
}

import { execFileSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, posix, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { CHECK_TIMEOUT_MS, isDatabaseCrash, isEnvironmentFailure, runChecks, type CheckResult } from "./checks.js";
import { isTestPath } from "./gate.js";
import { sandboxBaseCommit, sandboxCheckout, sandboxDeletePaths, sandboxDiffNameStatus, sandboxPath } from "./sandbox.js";

export type AcceptanceSpec =
  | { kind: "test"; path: string; name: string } // name "": every test of the file
  | { kind: "none"; reason: string }
  | { kind: "missing" }
  | { kind: "invalid"; why: string };

const ACCEPTANCE_LINE = /^\s*(?:[-*]\s+)?\*{0,2}ACCEPTANCE-TEST\*{0,2}:\*{0,2}\s*(.+)$/;
const PATH_RE = /^[\w@.\/-]+$/;
const NAME_RE = /^[\w .,:()\/-]{1,200}$/;
const REPORT_REL = ".forge/tmp/acceptance.json";
const NODE_REPORT_REL = ".forge/tmp/acceptance.tap";
const FAILURE_DETAIL_CAP = 3000;
const ANSI_RE = /\u001b\[[0-9;]*m/g;

export class AcceptanceReportMissing extends Error {
  constructor(readonly tail = "") {
    super("acceptance report file missing");
  }
}

export function parseAcceptanceTest(plan: string): AcceptanceSpec {
  let raw: string | undefined;
  for (const line of plan.split(/\r?\n/)) {
    const m = line.match(ACCEPTANCE_LINE);
    if (m) raw = m[1];
  }
  if (raw === undefined) return { kind: "missing" };

  const cleaned = raw.trim().replace(/^`+|`+$/g, "").replace(/\*+$/, "").trim();
  if (!cleaned) return { kind: "invalid", why: "empty value" };

  if (/^none\b/i.test(cleaned)) {
    const m = cleaned.match(/^none\s*\(([^)]+)\)\s*$/i);
    const reason = m?.[1]?.trim();
    if (!reason) return { kind: "invalid", why: "none requires a non-empty reason in parentheses" };
    return { kind: "none", reason };
  }

  const sep = cleaned.indexOf("::");
  if (sep === -1 && !RUNNABLE_TEST_RE.test(cleaned)) return { kind: "invalid", why: "expected <path>::<test name>, a test file or none (<reason>)" };

  const path = (sep === -1 ? cleaned : cleaned.slice(0, sep)).trim().replace(/^`+|`+$/g, "").replace(/^\.\//, "");
  const name = sep === -1 ? "" : cleaned.slice(sep + 2).trim().replace(/^`+|`+$/g, "");

  if (!path) return { kind: "invalid", why: "empty test path" };
  if (path.startsWith("/") || path.split("/").includes("..")) {
    return { kind: "invalid", why: `disallowed test path: ${path}` };
  }
  if (!PATH_RE.test(path)) {
    return { kind: "invalid", why: `invalid characters in test path: ${path}` };
  }
  if (sep !== -1 && !NAME_RE.test(name)) {
    return { kind: "invalid", why: `invalid characters or length in test name: ${name}` };
  }

  return { kind: "test", path, name };
}

export const acceptanceLabel = (s: { path: string; name: string }): string => (s.name ? `${s.path}::${s.name}` : s.path);

// Planners write remarks behind the title ("... (add this to block (a))"). The title that stands in the file counts.
export function titleInFile(root: string, spec: { path: string; name: string }): string {
  let source: string;
  try { source = readFileSync(join(root, spec.path), "utf8"); } catch { return spec.name; }
  if (source.includes(spec.name)) return spec.name;
  const bare = spec.name.replace(/(\s*\((?:[^()]|\([^()]*\))*\))+$/, "");
  return bare && source.includes(bare) ? bare : spec.name;
}

// A single valid ACCEPTANCE-TEST line written by the ticket author wins over the plan's line.
export function withTicketAcceptance(plan: string, ticketBody: string): string {
  const own = ticketBody.split(/\r?\n/).filter((l) => ACCEPTANCE_LINE.test(l));
  if (own.length !== 1) return plan;
  const kind = parseAcceptanceTest(own[0]).kind;
  if (kind !== "test" && kind !== "none") return plan;
  const line = own[0].trim();
  const lines = plan.split(/\r?\n/);
  let last = -1;
  lines.forEach((l, i) => { if (ACCEPTANCE_LINE.test(l)) last = i; });
  if (last === -1) return [...lines, line].join("\n");
  return lines.flatMap((l, i) => (i === last ? [line] : ACCEPTANCE_LINE.test(l) ? [] : [l])).join("\n");
}

export type AcceptanceRunner = "vitest" | "node";

export function resolveAcceptanceRunner(raw: string | null | undefined): AcceptanceRunner | undefined {
  const v = raw?.trim().toLowerCase();
  return v === "node" || v === "vitest" ? v : undefined;
}

function escapeName(name: string): string {
  return name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function acceptanceTarget(root: string, testPath: string): { cwd: string; path: string } {
  const norm = testPath.replace(/\\/g, "/").replace(/^\.\//, "");
  const parts = norm.split("/");
  if (norm.startsWith("/") || parts.includes("..")) return { cwd: root, path: testPath };
  for (let i = parts.length - 1; i >= 1; i--) {
    const dir = parts.slice(0, i).join("/");
    if (existsSync(join(root, dir, "package.json"))) {
      return { cwd: join(root, dir), path: parts.slice(i).join("/") };
    }
  }
  return { cwd: root, path: testPath };
}

export function acceptanceCommand(s: { path: string; name: string }, report = REPORT_REL): string {
  return `npx vitest run "${s.path}"${s.name && ` -t "${escapeName(s.name)}"`} --reporter=default --reporter=json --outputFile=${report}`;
}

export function acceptanceCommandNode(s: { path: string; name: string }, report = NODE_REPORT_REL): string {
  return `node --test${s.name && ` --test-name-pattern="${escapeName(s.name)}"`} --test-reporter=tap --test-reporter-destination=${report} "${s.path}"`;
}

export function passedFromReport(json: string): boolean {
  try {
    const data = JSON.parse(json) as { numPassedTests?: unknown; numFailedTests?: unknown };
    return (
      typeof data.numPassedTests === "number" &&
      data.numPassedTests >= 1 &&
      data.numFailedTests === 0
    );
  } catch {
    return false;
  }
}

// node --test also reports a file-level "ok <file>" line when the name pattern matches
// nothing, so a pass needs an ok line that carries the test name itself. For a whole file any test counts, but not the line of the file.
export function passedFromTap(tap: string, name: string, path = ""): boolean {
  const file = path.split("/").pop() ?? "";
  const fail = tap.match(/^# fail (\d+)\s*$/m);
  if (fail === null || Number(fail[1]) !== 0) return false;
  return tap
    .split(/\r?\n/)
    .some((line) => /^\s*ok \d+ - /.test(line) && (name ? line.includes(name) : !file || !line.trimEnd().endsWith(file)) && !/# (SKIP|TODO)/.test(line));
}

export function failureDetailFromReport(json: string, cap = FAILURE_DETAIL_CAP): string {
  let data: unknown;
  try {
    data = JSON.parse(json);
  } catch {
    return "";
  }
  if (!data || typeof data !== "object") return "";

  const results = (data as { testResults?: unknown }).testResults;
  if (!Array.isArray(results)) return "";

  const pieces: string[] = [];
  for (const entry of results) {
    if (!entry || typeof entry !== "object") continue;
    const { message, assertionResults } = entry as {
      message?: unknown;
      assertionResults?: unknown;
    };
    if (typeof message === "string" && message.trim()) {
      pieces.push(message.replace(ANSI_RE, ""));
    }
    if (!Array.isArray(assertionResults)) continue;
    for (const a of assertionResults) {
      if (!a || typeof a !== "object") continue;
      const { status, fullName, title, failureMessages } = a as {
        status?: unknown;
        fullName?: unknown;
        title?: unknown;
        failureMessages?: unknown;
      };
      if (status !== "failed") continue;
      const name =
        typeof fullName === "string" && fullName
          ? fullName
          : typeof title === "string" && title
            ? title
            : "(unnamed test)";
      const msgs = Array.isArray(failureMessages)
        ? failureMessages.filter((m): m is string => typeof m === "string")
        : [];
      pieces.push(`${name}\n${msgs.join("\n")}`.replace(ANSI_RE, ""));
    }
  }

  return formatDetail(pieces, cap);
}

function formatDetail(pieces: string[], cap: number): string {
  if (pieces.length === 0) return "";
  const text = `[forge: acceptance failure detail]\n${pieces.join("\n")}`;
  if (text.length > cap) {
    return `${text.slice(0, cap)}\n[forge: failure detail truncated]`;
  }
  return text;
}

export function failureDetailFromTap(tap: string, cap = FAILURE_DETAIL_CAP): string {
  const pieces: string[] = [];
  let capturing = false;
  for (const line of tap.split(/\r?\n/)) {
    if (/^\s*not ok\b/.test(line)) {
      capturing = true;
    } else if (!capturing || !/^\s+\S/.test(line) || /^\s*ok\b/.test(line)) {
      capturing = false;
      continue;
    }
    pieces.push(line.replace(ANSI_RE, ""));
  }
  return formatDetail(pieces, cap);
}

// True when the report shows a test that ran and failed, not a file that never loaded.
function testFailedIn(report: string, name: string, node: boolean): boolean {
  if (node) return report.split(/\r?\n/).some((l) => /^\s*not ok \d+ - /.test(l) && l.includes(name));
  try {
    return Number((JSON.parse(report) as { numFailedTests?: unknown }).numFailedTests) >= 1;
  } catch {
    return false;
  }
}

export async function runAcceptanceTest(
  cwd: string,
  spec: { path: string; name: string },
  onSpawn?: (child: ChildProcess) => void,
  runner: AcceptanceRunner = "vitest",
  timeoutMs = CHECK_TIMEOUT_MS,
): Promise<CheckResult & { testFailed?: boolean }> {
  const node = runner === "node";
  mkdirSync(join(cwd, ".forge", "tmp"), { recursive: true });
  const reportPath = join(cwd, node ? NODE_REPORT_REL : REPORT_REL);
  rmSync(reportPath, { force: true });

  const target = acceptanceTarget(cwd, spec.path);
  const runSpec = target.cwd === cwd ? spec : { ...spec, path: target.path };
  const reportArg = target.cwd === cwd ? undefined : `"${reportPath.replace(/\\/g, "/")}"`;
  const [r] = await runChecks(
    [node ? acceptanceCommandNode(runSpec, reportArg) : acceptanceCommand(runSpec, reportArg)],
    target.cwd,
    timeoutMs,
    onSpawn,
  );
  if (r.timedOut) return r;
  if (isEnvironmentFailure(r) && r.code !== 1) return r;
  if (r.code !== 0 && r.code !== 1) {
    throw new Error(`runner exited with code ${r.code}`);
  }

  let report: string;
  try {
    report = readFileSync(reportPath, "utf8");
  } catch {
    throw new AcceptanceReportMissing(r.tail);
  }

  if (r.code !== 0) {
    const detail = node ? failureDetailFromTap(report) : failureDetailFromReport(report);
    const testFailed = testFailedIn(report, spec.name, node);
    return { ...r, testFailed, tail: detail ? `${r.tail}\n${detail}`.trimStart() : r.tail };
  }
  if (node ? passedFromTap(report, spec.name, spec.path) : passedFromReport(report)) return r;

  return {
    ...r,
    code: 1,
    tail: `${r.tail}\n[forge: acceptance test matched no passing test: ${spec.name ? `no test that ran in ${spec.path} has exactly the title "${spec.name}"` : `no test ran in ${spec.path}`}]`.trimStart(),
  };
}

export type FailingTest = { path: string; title: string; fullName: string; message: string };

const MAX_EXTRA_FILES = 12;
const RUNNABLE_TEST_RE = /\.(test|spec)\.[cm]?[jt]sx?$/;

const VITE_CONFIG_RE = /^vite(st)?\.config\.[cm]?[jt]s$/;

// Folder ("" for the root) whose vitest runs the file: in a workspace a package without an entry or a config of its own belongs to the one above.
function packageOf(root: string, path: string, forced?: AcceptanceRunner): string {
  for (let dir = posix.dirname(path); dir !== "." && dir !== "/"; dir = posix.dirname(dir)) {
    if (testRunner(root, dir, forced) !== null) return dir;
  }
  return "";
}

const NODE_TEST_SCRIPT_RE = /\bnode\b[^&|;]*\s--test\b/;

// The test program of one folder ("" for the root): `forced` where a package.json stands, else vitest, else Node's own runner named in a script.
export function testRunner(root: string, dir: string, forced?: AcceptanceRunner): AcceptanceRunner | null {
  if (forced && (dir === "" || existsSync(join(root, dir, "package.json")))) return forced;
  if (runsVitest(root, dir)) return "vitest";
  try {
    const pkg = JSON.parse(readFileSync(join(root, dir, "package.json"), "utf8")) as { scripts?: Record<string, unknown> };
    if (Object.values(pkg.scripts ?? {}).some((s) => typeof s === "string" && NODE_TEST_SCRIPT_RE.test(s))) return "node";
  } catch { /* no readable package.json */ }
  return null;
}

function runsVitest(root: string, dir: string): boolean {
  try {
    const at = join(root, dir);
    if (readdirSync(at).some((f) => VITE_CONFIG_RE.test(f) && readFileSync(join(at, f), "utf8").includes("vitest"))) return true;
    const pkg = JSON.parse(readFileSync(join(at, "package.json"), "utf8")) as { dependencies?: object; devDependencies?: object };
    return [pkg.dependencies, pkg.devDependencies].some((deps) => deps !== undefined && "vitest" in deps);
  } catch {
    return false;
  }
}

// Folders ("" for the root) whose vitest runs the tests of the changed files, deleted ones too; `first`, where the acceptance test ran, stands first.
export function packageDirs(root: string, diff: { status: string; path: string }[], first?: string, forced?: AcceptanceRunner): string[] {
  const dirs = new Set([...(first === undefined ? [] : [first]), ...diff.map((d) => packageOf(root, d.path, forced))]);
  return [...dirs].filter((d) => d === first || testRunner(root, d, forced) !== null);
}

// Added or changed vitest files in the acceptance folder `dir` ("" for the root), relative to that folder; files of a package below `dir` run there, not here.
export function extraTestPaths(root: string, diff: { status: string; path: string }[], acceptancePath: string, dir: string): string[] {
  const prefix = dir ? `${dir}/` : "";
  return diff
    .filter((d) => d.status !== "D" && RUNNABLE_TEST_RE.test(d.path) && d.path.startsWith(prefix) && d.path !== acceptancePath && PATH_RE.test(d.path) && packageOf(root, d.path).length <= dir.length)
    .map((d) => d.path.slice(prefix.length))
    .slice(0, MAX_EXTRA_FILES);
}

export const RELATED_TIMEOUT_MS = 5 * 60_000;
// The folders share that time: 90 seconds are kept for each folder that follows, or an equal part when less is left. Slow
// server tests in the first folder left nothing for the tests of the app, and a broken one was seen only after the merge.
export const relatedShare = (leftMs: number, after: number): number => Math.max(leftMs / (after + 1), leftMs - after * 90_000);
export const RELATED_MAX = 20;
export const RELATED_GROUP = 4;
const IMPORT_RE = /(?:\bfrom\s*|\bimport\s*\(\s*|\bvi\.mock\s*\(\s*|\brequire\s*\(\s*)["'`](\.{1,2}\/[^"'`]+)["'`]/g;
const SOURCE_EXT_RE = /\.[cm]?[jt]sx?$/;

// Old test files of the folder `dir` that use a changed non-test file: by a relative import, or by naming its path in the text. Most uses first, then by name; relative to `dir`.
export async function relatedTestPaths(
  root: string, diff: { status: string; path: string }[], acceptancePath: string, dir: string,
): Promise<{ paths: string[]; left: number }> {
  let listed: string;
  try {
    // Not the git helper: its output cap would cut a long file list silently.
    listed = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, windowsHide: true });
  } catch {
    return { paths: [], left: 0 };
  }
  const prefix = dir ? `${dir}/` : "";
  const touched = new Set(diff.map((d) => d.path));
  const changed = diff.filter((d) => d.status !== "D" && !RUNNABLE_TEST_RE.test(d.path)).map((d) => d.path);
  const key = (p: string) => p.replace(SOURCE_EXT_RE, "");
  const scored: { path: string; score: number }[] = [];
  for (const file of listed.split("\0")) {
    if (!file.startsWith(prefix) || file === acceptancePath || touched.has(file) || !RUNNABLE_TEST_RE.test(file) || !PATH_RE.test(file)) continue;
    let text: string;
    try { text = readFileSync(join(root, file), "utf8"); } catch { continue; }
    const imports = new Set([...text.matchAll(IMPORT_RE)].map((m) => key(posix.join(posix.dirname(file), m[1]))));
    const score = changed.filter((c) => text.includes(c) || imports.has(key(c)) || imports.has(key(c).replace(/\/index$/, ""))).length;
    if (score && packageOf(root, file).length <= dir.length) scored.push({ path: file, score });
  }
  scored.sort((a, b) => b.score - a.score || (a.path < b.path ? -1 : 1));
  return {
    paths: scored.slice(0, RELATED_MAX).map((s) => s.path.slice(prefix.length)),
    left: Math.max(0, scored.length - RELATED_MAX),
  };
}

// A red test that is plainly the worker's own: its file is new, or its title stands in the file now and did not before.
// A title put together at run time ("works for ${kind}") stands in neither: the old file on the old code tells.
export function writtenByWorker(title: string, was: string | undefined, now: string): boolean {
  return was === undefined || (!was.includes(title) && now.includes(title));
}

// Reporter of Node's test runner: one JSON line for each test that ran, not for suites and not for a test that only failed through its subtests.
const NODE_REPORTER = `export default async function* (source) {
  for await (const { type, data } of source) {
    if ((type !== "test:pass" && type !== "test:fail") || data.details?.type === "suite") continue;
    const error = data.details?.error;
    if (error?.failureType === "subtestsFailed") continue;
    const cause = error?.cause ?? error;
    yield JSON.stringify({ ok: type === "test:pass", skipped: !!(data.skip || data.todo), name: data.name, file: data.file, message: cause ? String(cause.stack ?? cause) : "" }) + "\\n";
  }
}
`;

type NodeTestLine = { ok?: boolean; skipped?: boolean; name?: string; file?: string; message?: string };

function readNodeReport(cwd: string, text: string): { failed: FailingTest[]; passed: number } {
  const failed: FailingTest[] = [];
  let passed = 0;
  for (const line of text.split(/\r?\n/)) {
    let t: NodeTestLine;
    try { t = JSON.parse(line) as NodeTestLine; } catch { continue; }
    if (t.skipped) continue;
    const name = String(t.name ?? "");
    const file = String(t.file ?? "");
    if (t.ok) {
      if (!file || !name.endsWith(basename(file))) passed++;
    } else {
      failed.push({ path: relative(cwd, file).replace(/\\/g, "/"), title: name, fullName: name, message: String(t.message ?? "").replace(ANSI_RE, "").slice(0, FAILURE_DETAIL_CAP) });
    }
  }
  return { failed, passed };
}

// Runs whole test files, one after the other: tests that share one database fail side by side. `why` is set when the run gave no usable result (timeout, crash, environment).
export async function failingTests(
  cwd: string,
  paths: string[],
  onSpawn?: (child: ChildProcess) => void,
  timeoutMs = CHECK_TIMEOUT_MS,
  runner: AcceptanceRunner = "vitest",
): Promise<{ failed: FailingTest[]; passed: number; why?: string }> {
  paths = paths.filter((p) => existsSync(join(cwd, p)));
  if (paths.length === 0) throw new AcceptanceReportMissing("no test file to run");
  const dir = mkdtempSync(join(tmpdir(), "forge-report-"));
  try {
    const node = runner === "node";
    const report = join(dir, node ? "report.jsonl" : "report.json");
    const quoted = paths.map((p) => `"${p}"`).join(" ");
    let command = `npx vitest run ${quoted} --no-file-parallelism --reporter=json --outputFile="${report.replace(/\\/g, "/")}"`;
    if (node) {
      const reporter = join(dir, "report.mjs");
      writeFileSync(reporter, NODE_REPORTER);
      command = `node --test --test-concurrency=1 --test-reporter="${pathToFileURL(reporter).href}" --test-reporter-destination="${report.replace(/\\/g, "/")}" ${quoted}`;
    }
    const [r] = await runChecks([command], cwd, timeoutMs, onSpawn);
    const none = { failed: [], passed: 0 };
    if (r.timedOut) return { ...none, why: "timed out" };
    if (isDatabaseCrash(r)) return { ...none, why: "database crash" };
    if (r.code !== 0 && r.code !== 1) return { ...none, why: `runner exited with code ${r.code}` };
    let data: { numPassedTests?: unknown; testResults?: unknown };
    try {
      const text = readFileSync(report, "utf8");
      if (node) return readNodeReport(cwd, text);
      data = JSON.parse(text);
    } catch {
      throw new AcceptanceReportMissing(r.tail);
    }
    const failed: FailingTest[] = [];
    for (const file of Array.isArray(data.testResults) ? data.testResults : []) {
      const { name, status, message, assertionResults } = file as { name?: string; status?: string; message?: string; assertionResults?: unknown };
      const path = relative(cwd, String(name ?? "")).replace(/\\/g, "/");
      const asserts = (Array.isArray(assertionResults) ? assertionResults : []) as { status?: string; title?: string; fullName?: string; failureMessages?: unknown }[];
      const bad = asserts.filter((a) => a.status === "failed");
      for (const a of bad) {
        const msgs = Array.isArray(a.failureMessages) ? a.failureMessages.filter((m): m is string => typeof m === "string") : [];
        failed.push({ path, title: a.title ?? "", fullName: a.fullName ?? a.title ?? "", message: msgs.join("\n").replace(ANSI_RE, "").slice(0, FAILURE_DETAIL_CAP) });
      }
      if (status === "failed" && bad.length === 0) {
        failed.push({ path, title: path, fullName: path, message: String(message ?? "").replace(ANSI_RE, "").slice(0, FAILURE_DETAIL_CAP) });
      }
    }
    return { failed, passed: typeof data.numPassedTests === "number" ? data.numPassedTests : 0 };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export type AcceptanceOutcome =
  | { ok: true; text: string }
  | { ok: false; reason: string; text: string; cause?: "acceptance_test" | "acceptance_timeout" | "environment"; base?: "green" | "red" };

type Attempt = CheckResult | AcceptanceReportMissing;

type EnvironmentCheck = (r: CheckResult) => boolean;

function matches(a: Attempt, check: EnvironmentCheck): boolean {
  return check(a instanceof AcceptanceReportMissing ? { command: "", code: 1, tail: a.tail, timedOut: false } : a);
}

async function attemptTwice(run: () => Promise<CheckResult>, check: EnvironmentCheck): Promise<Attempt> {
  const attempt = (): Promise<Attempt> => run().catch((e: unknown) => {
    if (e instanceof AcceptanceReportMissing) return e;
    throw e;
  });
  const first = await attempt();
  return matches(first, check) ? attempt() : first;
}

// On the old code a test may wait for something that never comes; longer than this it counts as red.
// ponytail: one number for all; take a multiple of the branch run when a slow suite needs more.
export const BASE_TIMEOUT_MS = 2 * 60_000;

export async function checkAcceptance(
  spec: { path: string; name: string },
  runTest: (where: "base" | "branch") => Promise<CheckResult>,
): Promise<AcceptanceOutcome> {
  const environment = (where: string, tail: string): AcceptanceOutcome => ({
    ok: false,
    cause: "environment",
    reason: `environment failure: the acceptance test could not run on ${where}`,
    text: `ACCEPTANCE-TEST: ${acceptanceLabel(spec)}\n${tail}`,
  });
  // On base a missing module or command is the expected red; only a crash is not.
  const first = await attemptTwice(() => runTest("base"), isDatabaseCrash);
  if (matches(first, isDatabaseCrash)) return environment("the base source", first.tail);
  const base: CheckResult = first instanceof AcceptanceReportMissing
    ? { command: "", code: 1, tail: "[forge: no report on base run; treated as red]", timedOut: false }
    : first;
  if (!base.timedOut && base.code !== 0 && base.code !== 1 && !isEnvironmentFailure(base)) {
    throw new Error(`base runner exited with code ${base.code}`);
  }
  // A failed test may print "command not found" itself; only a database crash excuses it.
  const broken = (r: CheckResult & { testFailed?: boolean }) => r.testFailed ? isDatabaseCrash(r) : isEnvironmentFailure(r);
  const branch = await attemptTwice(() => runTest("branch"), broken);
  if (matches(branch, broken)) return environment("the work branch", branch.tail);
  if (branch instanceof AcceptanceReportMissing) throw branch;
  if (!branch.timedOut && branch.code !== 0 && branch.code !== 1) {
    throw new Error(`branch runner exited with code ${branch.code}`);
  }

  const lines = [
    `ACCEPTANCE-TEST: ${acceptanceLabel(spec)}`,
    `base: ${base.timedOut ? "timed out" : `exit ${base.code}`} (red expected)`,
    `branch: ${branch.timedOut ? "timed out" : `exit ${branch.code}`} (green expected)`,
  ];
  const green = !base.timedOut && base.code === 0;
  if (green && base.tail) lines.push(`base tail:\n${base.tail}`);
  if (branch.code !== 0 && branch.tail) lines.push(`branch tail:\n${branch.tail}`);
  const text = lines.join("\n");

  if (green) {
    return {
      ok: false,
      reason: `acceptance test passes on the base commit, so it does not prove the change: ${acceptanceLabel(spec)}`,
      text,
      base: "green",
    };
  }
  if (branch.timedOut) {
    return {
      ok: false,
      cause: "acceptance_timeout",
      reason: "acceptance test timed out on the work branch",
      text,
    };
  }
  if (branch.code !== 0) {
    return {
      ok: false,
      reason: `acceptance test fails on the work branch: ${acceptanceLabel(spec)}`,
      text,
      base: "red",
    };
  }
  return { ok: true, text };
}

const RESTORE_LIST_REL = ".forge/tmp/base-source.json";

// A server that died during the base run leaves base source in the sandbox.
export async function healBaseSource(ticketId: string): Promise<void> {
  let paths: string[];
  let list: string;
  try {
    list = join(sandboxPath(ticketId), RESTORE_LIST_REL);
    paths = JSON.parse(readFileSync(list, "utf8")) as string[];
    if (!Array.isArray(paths)) return;
  } catch {
    return;
  }
  await sandboxCheckout(ticketId, "HEAD", paths);
  rmSync(list, { force: true });
}

// The files of a change that go back for the run on the old code: all but the tests and what lies beside them. When the whole
// change lies there (a helper of the tests, say), those files are the code, and only the test files themselves stay.
export function codeOfChange<T extends { path: string }>(diff: T[]): T[] {
  const code = diff.filter((d) => !isTestPath(d.path));
  return code.length ? code : diff.filter((d) => !RUNNABLE_TEST_RE.test(d.path));
}

// `oldTests`: changed test files go back too, to ask how the tests stood before the change.
export async function withBaseSource<T>(workdir: string, ticketId: string, fn: () => Promise<T>, oldTests = false): Promise<T> {
  const diff = await sandboxDiffNameStatus(workdir, ticketId);
  const code = new Set(codeOfChange(diff));
  const modified = diff.filter((d) => d.status === "M" && (oldTests || code.has(d))).map((d) => d.path);
  const added = diff.filter((d) => d.status === "A" && code.has(d)).map((d) => d.path);
  // ponytail: D (deleted) source files are not reverted; upgrade path: restore them from base too.

  const toRestore = [...modified, ...added];
  if (toRestore.length > 0) {
    mkdirSync(join(sandboxPath(ticketId), ".forge", "tmp"), { recursive: true });
    writeFileSync(join(sandboxPath(ticketId), RESTORE_LIST_REL), JSON.stringify(toRestore));
  }

  try {
    if (modified.length > 0) {
      const base = await sandboxBaseCommit(workdir, ticketId);
      await sandboxCheckout(ticketId, base, modified);
    }
    if (added.length > 0) {
      await sandboxDeletePaths(ticketId, added);
    }
    return await fn();
  } finally {
    if (toRestore.length > 0) await healBaseSource(ticketId);
  }
}

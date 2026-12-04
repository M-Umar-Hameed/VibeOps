import type { ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { CHECK_TIMEOUT_MS, runChecks, type CheckResult } from "./checks.js";
import { isTestPath } from "./gate.js";
import { sandboxBaseCommit, sandboxCheckout, sandboxDeletePaths, sandboxDiffNameStatus } from "./sandbox.js";

export type AcceptanceSpec =
  | { kind: "test"; path: string; name: string }
  | { kind: "none"; reason: string }
  | { kind: "missing" }
  | { kind: "invalid"; why: string };

const ACCEPTANCE_LINE = /^\s*\*{0,2}ACCEPTANCE-TEST\*{0,2}:\*{0,2}\s*(.+)$/;
const PATH_RE = /^[\w@.\/-]+$/;
const NAME_RE = /^[\w .,:()\/-]{1,200}$/;
const REPORT_REL = ".forge/tmp/acceptance.json";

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
  if (sep === -1) return { kind: "invalid", why: "expected <path>::<test name> or none (<reason>)" };

  const path = cleaned.slice(0, sep).trim().replace(/^`+|`+$/g, "").replace(/^\.\//, "");
  const name = cleaned.slice(sep + 2).trim().replace(/^`+|`+$/g, "");

  if (!path) return { kind: "invalid", why: "empty test path" };
  if (path.startsWith("/") || path.split("/").includes("..")) {
    return { kind: "invalid", why: `disallowed test path: ${path}` };
  }
  if (!PATH_RE.test(path)) {
    return { kind: "invalid", why: `invalid characters in test path: ${path}` };
  }
  if (!NAME_RE.test(name)) {
    return { kind: "invalid", why: `invalid characters or length in test name: ${name}` };
  }

  return { kind: "test", path, name };
}

export function acceptanceCommand(s: { path: string; name: string }): string {
  return `node scripts/test-lane.mjs "${s.path}" -t "${s.name}" --reporter=json --outputFile=${REPORT_REL}`;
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

export function failedFromReport(json: string): boolean {
  try {
    const data = JSON.parse(json) as { numFailedTests?: unknown };
    return typeof data.numFailedTests === "number" && data.numFailedTests >= 1;
  } catch {
    return false;
  }
}

export async function runAcceptanceTest(
  cwd: string,
  spec: { path: string; name: string },
  onSpawn?: (child: ChildProcess) => void,
): Promise<CheckResult> {
  mkdirSync(join(cwd, ".forge", "tmp"), { recursive: true });
  const reportPath = join(cwd, REPORT_REL);
  rmSync(reportPath, { force: true });

  const [r] = await runChecks([acceptanceCommand(spec)], cwd, CHECK_TIMEOUT_MS, onSpawn);
  if (r.code !== 0) {
    let genuineFailure = false;
    try {
      genuineFailure = failedFromReport(readFileSync(reportPath, "utf8"));
    } catch {
      genuineFailure = false;
    }
    if (genuineFailure) return r;
    return {
      ...r,
      tail: `${r.tail}\n[forge: acceptance test did not record a test failure]`.trimStart(),
    };
  }

  let passed = false;
  try {
    passed = passedFromReport(readFileSync(reportPath, "utf8"));
  } catch {
    passed = false;
  }
  if (passed) return r;

  return {
    ...r,
    code: 1,
    tail: `${r.tail}\n[forge: acceptance test matched no passing test]`.trimStart(),
  };
}

export async function checkAcceptance(
  spec: { path: string; name: string },
  runTest: (where: "base" | "branch") => Promise<CheckResult>,
): Promise<{ ok: true; text: string } | { ok: false; reason: string; text: string }> {
  const base = await runTest("base");
  const branch = await runTest("branch");

  const lines = [
    `ACCEPTANCE-TEST: ${spec.path}::${spec.name}`,
    `base: exit ${base.code} (red expected)`,
    `branch: exit ${branch.code} (green expected)`,
  ];
  if (base.code === 0 && base.tail) lines.push(`base tail:\n${base.tail}`);
  if (branch.code !== 0 && branch.tail) lines.push(`branch tail:\n${branch.tail}`);
  const text = lines.join("\n");

  if (base.code === 0) {
    return {
      ok: false,
      reason: `acceptance test passes on the base commit, so it does not prove the change: ${spec.path}::${spec.name}`,
      text,
    };
  }
  if (base.tail.includes("[forge: acceptance test did not record a test failure]")) {
    return {
      ok: false,
      reason: `acceptance test failed to run on the base commit (not a genuine test failure): ${spec.path}::${spec.name}`,
      text,
    };
  }
  if (branch.code !== 0) {
    return {
      ok: false,
      reason: `acceptance test fails on the work branch: ${spec.path}::${spec.name}`,
      text,
    };
  }
  return { ok: true, text };
}

export async function withBaseSource<T>(workdir: string, ticketId: string, fn: () => Promise<T>): Promise<T> {
  const diff = await sandboxDiffNameStatus(workdir, ticketId);
  const modified = diff.filter((d) => d.status === "M" && !isTestPath(d.path)).map((d) => d.path);
  const added = diff.filter((d) => d.status === "A" && !isTestPath(d.path)).map((d) => d.path);
  // ponytail: D (deleted) source files are not reverted; upgrade path: restore them from base too.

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
    const toRestore = [...modified, ...added];
    if (toRestore.length > 0) {
      await sandboxCheckout(ticketId, "HEAD", toRestore);
    }
  }
}

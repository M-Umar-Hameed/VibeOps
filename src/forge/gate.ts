// Mechanical review gate — deterministic checks that run before the review model.
// Block findings force VERDICT: FAIL regardless of the model's output.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { findSecrets, redactSecrets } from "./redact.js";
import { matchAny, parseAllowFiles, parseGateOverrides } from "./policy.js";
import { runChecks } from "./checks.js";
import { getTicket } from "../services/history.js";
import {
  sandboxPath, sandboxRangePatch, sandboxFinalPatch, sandboxDiffNameStatus, sandboxBaseCommit,
  sandboxCheckout, sandboxDeletePaths, sandboxDiffNames, foldBranchCommits,
} from "./sandbox.js";

// --- Types ---

export type GateFinding = {
  check: "secret" | "file-set" | "mutation" | "ac-map" | "citation" | "skipped-test" | "conflict" | "duplicate-test" | "protected";
  severity: "block" | "warn";
  detail: string;
  file?: string;
  line?: number;
};
export type GateResult = { findings: GateFinding[]; report: string; citations: string };
export type AskedFile = { path: string; reason: string };

// --- Pure helpers ---

const TEST_RE = /\.(test|spec)\.[cm]?[jt]sx?$/;
export function isTestPath(p: string): boolean {
  return TEST_RE.test(p) || /(^|\/)tests?\//.test(p);
}

// Declared set = full paths + basenames appearing as tokens in the plan text.
// ponytail: This regex is intentionally loose — it matches any word.ext token (e.g. "e.g"
// registers as a path). This makes the file-set check more permissive than it appears,
// which is the safe direction for a check that can force FAIL. Do not mistake this for
// a strict allowlist; expect some false negatives (unexpected files passing through).
export function extractDeclaredPaths(planText: string): Set<string> {
  const set = new Set<string>();
  for (const m of planText.matchAll(/[\w./-]*[\w-]\.[a-z]{1,5}\b/gi)) {
    const t = m[0].replace(/^\.?\//, "");
    set.add(t);
    set.add(t.split("/").pop()!);
  }
  // Planned names without an extension (CREDITS, .gitignore, Dockerfile) never match the regex.
  for (const p of plannedFiles(planText)) {
    set.add(p);
    set.add(p.split("/").pop()!);
  }
  return set;
}

export function declaredFullPaths(planText: string): string[] {
  return [...extractDeclaredPaths(planText)].filter((p) => p.includes("/")).sort();
}

// Strict manifest: the plan's LAST "Files:" line (composePlanPrompt asks for it).
// Unlike extractDeclaredPaths, this lists only files the worker must change.
export function plannedFiles(planText: string): string[] {
  const m = planText.split(/\r?\n/)
    .map((l) => l.match(/^\s*\*{0,2}Files\*{0,2}:\*{0,2}(.*)$/))
    .filter((x): x is RegExpMatchArray => !!x)
    .pop();
  if (!m) return [];
  return m[1].replace(/\*+\s*$/, "").split(",")
    .map((p) => p.trim().replace(/^`+|`+$/g, "").trim().replace(/^\.\//, ""))
    .filter((p) => p && p.toLowerCase() !== "none");
}

export function missingPlannedFiles(planned: string[], changed: string[]): string[] {
  const have = new Set(changed);
  return planned.filter((p) => !have.has(p));
}

export function overlappingDeclared(
  mine: readonly string[],
  others: readonly { ticketId: string; title: string; declared: readonly string[] }[],
): { ticketId: string; title: string; files: string[] }[] {
  const set = new Set(mine);
  return others
    .map((o) => ({ ticketId: o.ticketId, title: o.title, files: o.declared.filter((p) => set.has(p)).sort() }))
    .filter((o) => o.files.length > 0);
}

// drizzle-kit generates the SQL, snapshot and journal as one unit whenever the
// plan changes the schema. Plans name these in prose ("drizzle/ (generated)")
// which the literal path extractor cannot see, and the trio has now produced
// three identical false-positive blocks. If the plan declared the schema file,
// the generated companions are in scope by construction.
function isDrizzleCompanion(p: string, declared: Set<string>): boolean {
  const declaresSchema = [...declared].some((d) => d.endsWith("schema.ts") || d.startsWith("drizzle"));
  return declaresSchema && (/^drizzle\/meta\//.test(p) || /^drizzle\/[^/]+\.sql$/.test(p));
}

export function unexpectedFiles(changed: string[], declared: Set<string>, allowGlobs: string[]): string[] {
  return changed.filter(p =>
    !declared.has(p) && !declared.has(p.split("/").pop()!) && !matchAny(p, allowGlobs)
    && !isDrizzleCompanion(p, declared),
  );
}

export function filesOutsidePlan(changed: string[], planText: string, ticketBody: string): string[] {
  return unexpectedFiles(changed, extractDeclaredPaths(planText), parseAllowFiles(ticketBody));
}

// "Acceptance criteria" bullet/line block from the ticket body.
export function extractAcceptanceCriteria(body: string): string[] {
  const lines = body.split(/\r?\n/);
  let inAC = false;
  const criteria: string[] = [];
  for (const line of lines) {
    if (/acceptance\s+criteria/i.test(line)) { inAC = true; continue; }
    if (inAC) {
      // Stop at next section header (##, all-caps line, or blank line after content)
      if (/^##/.test(line) || (criteria.length && !line.trim())) break;
      const clean = line.replace(/^[\s\-*\d.]+/, "").trim();
      if (clean) criteria.push(clean);
    }
  }
  return criteria;
}

// AC keywords appear in at least one changed-test file's text => matched.
export function unmatchedCriteria(criteria: string[], testTexts: string[]): string[] {
  const joined = testTexts.join(" ").toLowerCase();
  return criteria.filter(ac => {
    const tokens = ac.toLowerCase().split(/\W+/).filter(w => w.length >= 4);
    return !tokens.some(t => joined.includes(t));
  });
}

const DOC_RE = /\.(md|mdx|markdown|txt)$/i;
export function isDocPath(p: string): boolean {
  return DOC_RE.test(p);
}

// Per-file added-line text from a `git log -p` range patch. Keyed by the
// `+++ b/<path>` header; collects '+' lines (not '+++'), leading '+' stripped.
export function addedLinesByFile(patch: string): Map<string, string> {
  const acc = new Map<string, string[]>();
  let cur: string | null = null;
  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --git")) { cur = null; continue; }
    const pp = line.match(/^\+\+\+ b\/(.+)$/);
    if (pp) { cur = pp[1].replace(/\r$/, ""); if (!acc.has(cur)) acc.set(cur, []); continue; }
    if (cur && line.startsWith("+") && !line.startsWith("+++")) {
      acc.get(cur)!.push(line.slice(1).replace(/\r$/, ""));
    }
  }
  const out = new Map<string, string>();
  for (const [k, v] of acc) out.set(k, v.join("\n"));
  return out;
}

export type AddedLine = { file: string; line: number; text: string };

// Added lines with their new-file line numbers from a unified diff.
export function addedLineList(patch: string): AddedLine[] {
  const out: AddedLine[] = [];
  let file: string | null = null;
  let lineNo = 0;
  for (const raw of patch.split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (line.startsWith("diff --git")) { file = null; lineNo = 0; continue; }
    if (line.startsWith("+++ ")) {
      const m = line.match(/^\+\+\+ b\/(.+)$/);
      file = m ? m[1] : null;
      lineNo = 0;
      continue;
    }
    const hunk = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) { lineNo = parseInt(hunk[1], 10); continue; }
    if (file === null || lineNo === 0) continue;
    if (line.startsWith("+") && !line.startsWith("+++")) {
      out.push({ file, line: lineNo++, text: line.slice(1) });
    } else if (line.startsWith(" ")) {
      lineNo++;
    }
  }
  return out;
}

const SKIPPED_OR_ONLY_TEST_RE = /\b(?:it|test|describe)\.skip\s*\(|\bx(?:it|describe)\s*\(|\.only\s*\(/;

export function skippedTestLines(lines: AddedLine[]): AddedLine[] {
  return lines.filter((l) => isTestPath(l.file) && SKIPPED_OR_ONLY_TEST_RE.test(l.text));
}

export type CitationRef = { raw: string; path: string; start: number; end: number };

// `path.ext:line` or `path.ext:line-line`. Requires a file extension so prose
// like "step 3:12" never matches. Bare paths with no line are NOT citations
// (handled by the reviewer obligation, not mechanically).
export function extractCitations(text: string): CitationRef[] {
  const out: CitationRef[] = [];
  for (const m of text.matchAll(/(?<![\w/])([\w./-]*[\w-]\.[a-z]{1,6}):(\d+)(?:-(\d+))?/gi)) {
    const path = m[1].replace(/^\.?\//, "");
    const start = parseInt(m[2], 10);
    const end = m[3] ? parseInt(m[3], 10) : start;
    out.push({ raw: m[0], path, start, end });
  }
  return out;
}

export type CitationCheck =
  | { ref: CitationRef; status: "missing" }
  | { ref: CitationRef; status: "out-of-range"; lineCount: number }
  | { ref: CitationRef; status: "ok"; quoted: string };

// Resolve against the worktree. Path-traversal (`..`) => missing (trust boundary).
export function resolveCitation(sandbox: string, ref: CitationRef): CitationCheck {
  if (ref.path.split("/").includes("..")) return { ref, status: "missing" };
  let content: string;
  try {
    content = readFileSync(join(sandbox, ref.path), "utf-8");
  } catch {
    return { ref, status: "missing" };
  }
  const lines = content.split(/\r?\n/);
  if (ref.start < 1 || ref.end < ref.start || ref.end > lines.length) {
    return { ref, status: "out-of-range", lineCount: lines.length };
  }
  return { ref, status: "ok", quoted: lines.slice(ref.start - 1, ref.end).join("\n") };
}

// Candidate when small guard + new test(s). null => probe N/A (not a finding).
export function mutationCandidate(
  nameStatus: { status: "A" | "M" | "D"; path: string }[],
  maxSource: number,
): { testFiles: string[]; sourceFiles: { status: "A" | "M" | "D"; path: string }[] } | null {
  const tests = nameStatus.filter(f => f.status === "A" && isTestPath(f.path));
  const source = nameStatus.filter(f => (f.status === "A" || f.status === "M") && !isTestPath(f.path));
  if (tests.length < 1) return null;
  if (source.length < 1 || source.length > maxSource) return null;
  return { testFiles: tests.map(t => t.path), sourceFiles: source };
}

// --- Mutation command resolution ---

export function resolveMutationCmd(setting: string | null, sandbox: string): (file: string) => string | null {
  if (setting && setting.includes("{file}")) {
    return (file: string) => setting.replace("{file}", file);
  }
  // Detect vitest
  try {
    const pkg = JSON.parse(readFileSync(join(sandbox, "package.json"), "utf-8"));
    const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
    if (deps.vitest || pkg.scripts?.test?.includes("vitest")) {
      return (file: string) => `npx vitest run ${file}`;
    }
  } catch { /* no package.json */ }
  return () => null;
}

// The worker's "NEEDS-FILE: <path>: <reason>" lines; the first line per path wins.
export function parseNeedsFiles(report: string): AskedFile[] {
  const byPath = new Map<string, string>();
  for (const m of report.matchAll(/^\s*NEEDS-FILE:\s*(\S+):\s*(.+?)\s*$/gm)) {
    if (!byPath.has(m[1])) byPath.set(m[1], m[2]);
  }
  return [...byPath].map(([path, reason]) => ({ path, reason }));
}

// --- Orchestrator ---

const REPORT_CAP = 8_000;
const SECRET_FOLD_NOTE = "forge: a secret stood only in older commits of this branch; the commits are folded into one";
const SECRET_HINT = "Put a made-up key in a test together from two parts; a real key belongs in the environment.";

function patchAdditions(patch: string): string {
  return patch.split("\n")
    .filter(l => l.startsWith("+") && !l.startsWith("+++"))
    .join("\n");
}

export async function runGate(deps: {
  workdir: string;
  ticketId: string;
  ticketTitle?: string;
  planText: string;
  ticketBody: string;
  maxSourceFiles: number;
  mutationCmd: (file: string) => string | null;
  rangePatch?: string;
  changedPaths?: string[];
  askedFiles?: AskedFile[];
}): Promise<GateResult> {
  const findings: GateFinding[] = [];
  const { workdir, ticketId, planText, ticketBody, maxSourceFiles, mutationCmd } = deps;
  const sandbox = sandboxPath(ticketId);

  // The review path already computes both once and passes them in; fall back to
  // computing lazily and memoizing so each git call fires at most once here.
  let rangePatchCache = deps.rangePatch;
  const getRangePatch = async () => (rangePatchCache ??= await sandboxRangePatch(workdir, ticketId));
  let changedPathsCache = deps.changedPaths;
  const getChangedPaths = async () => (changedPathsCache ??= await sandboxDiffNames(workdir, ticketId));

  // If secrets exist only in older commits of this branch (not in the final tree),
  // fold the branch onto its merge-base before scanning history.
  let foldNote = "";
  try {
    const rangePatch = await getRangePatch();
    if (findSecrets(patchAdditions(rangePatch)).length) {
      const finalPatch = await sandboxFinalPatch(workdir, ticketId);
      if (!findSecrets(patchAdditions(finalPatch)).length) {
        let title = deps.ticketTitle;
        if (title === undefined) {
          try { title = (await getTicket(ticketId)).title; } catch { /* lookup failure skips fold */ }
        }
        if (title && await foldBranchCommits(workdir, ticketId, title)) {
          rangePatchCache = await sandboxRangePatch(workdir, ticketId);
          foldNote = SECRET_FOLD_NOTE;
        }
      }
    }
  } catch { /* best-effort; check 1 blocks if the secret remains */ }

  // 1. Secret scan — scan '+' addition lines from the full range patch
  try {
    const patch = await getRangePatch();
    const secrets = findSecrets(patchAdditions(patch));
    if (secrets.length) {
      findings.push({
        check: "secret",
        severity: "block",
        detail: `Secret(s) detected in branch history (base..HEAD): ${secrets.join(", ")}. ${SECRET_HINT}`,
      });
    }
  } catch (e) {
    findings.push({ check: "secret", severity: "warn", detail: `Secret scan error: ${(e as Error).message}` });
  }

  // 2. File-set check
  try {
    const changed = await getChangedPaths();
    const unexpected = filesOutsidePlan(changed, planText, ticketBody);
    // A file the worker asked for with a reason is for the reviewer to decide: a warning, not a block.
    const asked = new Map((deps.askedFiles ?? []).map((a) => [a.path, a.reason]));
    const blocked = unexpected.filter((p) => !asked.has(p));
    if (blocked.length) {
      findings.push({
        check: "file-set",
        severity: "block",
        detail: `File(s) outside the plan-declared set: ${blocked.join(", ")}. To clear this block, either list each file in the plan's "Files:" line, or add an "ALLOW-FILES: <glob>" line to the ticket body (admin only).`,
      });
    }
    for (const p of unexpected) {
      if (asked.has(p)) findings.push({ check: "file-set", severity: "warn", detail: `File outside the plan, the worker says it is needed: ${p}: ${asked.get(p)}` });
    }
  } catch (e) {
    findings.push({ check: "file-set", severity: "warn", detail: `File-set check error: ${(e as Error).message}` });
  }

  // 3. Mutation probe
  try {
    const ns = await sandboxDiffNameStatus(workdir, ticketId);
    const cand = mutationCandidate(ns, maxSourceFiles);
    if (cand) {
      const base = await sandboxBaseCommit(workdir, ticketId);
      const srcPaths = cand.sourceFiles.map(f => f.path);
      const modified = cand.sourceFiles.filter(f => f.status === "M").map(f => f.path);
      const added = cand.sourceFiles.filter(f => f.status === "A").map(f => f.path);
      try {
        // Revert guard: checkout base for M, delete A
        if (modified.length) await sandboxCheckout(ticketId, base, modified);
        if (added.length) await sandboxDeletePaths(ticketId, added);

        for (const testFile of cand.testFiles) {
          const cmd = mutationCmd(testFile);
          if (!cmd) {
            findings.push({ check: "mutation", severity: "warn", detail: `No test runner configured for ${testFile}` });
            continue;
          }
          const [result] = await runChecks([cmd], sandbox);
          if (result.code === 0) {
            findings.push({
              check: "mutation",
              severity: "block",
              detail: `Dead test: ${testFile} passes with the guard reverted (exit 0)`,
            });
          }
        }
      } finally {
        // Restore: checkout HEAD for all modified/added paths
        try {
          await sandboxCheckout(ticketId, "HEAD", srcPaths);
        } catch (restoreErr) {
          findings.push({
            check: "mutation",
            severity: "warn",
            detail: `Mutation restore failed: ${(restoreErr as Error).message}. Sandbox working tree may be dirty; the committed state and promote are unaffected.`,
          });
        }
      }
    }
  } catch (e) {
    findings.push({ check: "mutation", severity: "warn", detail: `Mutation probe error: ${(e as Error).message}` });
  }

  // 4. AC-map (warn only)
  try {
    const criteria = extractAcceptanceCriteria(ticketBody);
    if (criteria.length) {
      const changed = await getChangedPaths();
      const testFiles = changed.filter(isTestPath);
      const testTexts: string[] = [];
      for (const tf of testFiles) {
        try { testTexts.push(readFileSync(join(sandbox, tf), "utf-8")); } catch { /* file may be deleted */ }
      }
      const unmatched = unmatchedCriteria(criteria, testTexts);
      if (unmatched.length) {
        findings.push({
          check: "ac-map",
          severity: "warn",
          detail: `Acceptance criteria possibly not asserted: ${unmatched.map(c => `"${c.slice(0, 60)}"`).join("; ")}`,
        });
      }
    }
  } catch (e) {
    findings.push({ check: "ac-map", severity: "warn", detail: `AC-map check error: ${(e as Error).message}` });
  }

  // 5. Doc citation check — dangling/out-of-range => block; in-range => quote
  // the cited text for the reviewer to compare against the doc's claim.
  const citationEvidence: string[] = [];
  try {
    const patch = await getRangePatch();
    const byFile = addedLinesByFile(patch);
    const seen = new Set<string>();
    for (const [path, added] of byFile) {
      if (!isDocPath(path)) continue;
      for (const ref of extractCitations(added)) {
        if (seen.has(ref.raw)) continue;
        seen.add(ref.raw);
        const c = resolveCitation(sandbox, ref);
        if (c.status === "missing") {
          findings.push({ check: "citation", severity: "block",
            detail: `Dangling citation ${c.ref.raw} — file not found in the worktree` });
        } else if (c.status === "out-of-range") {
          findings.push({ check: "citation", severity: "block",
            detail: `Out-of-range citation ${c.ref.raw} — ${c.ref.path} has ${c.lineCount} lines` });
        } else {
          citationEvidence.push(`${c.ref.raw}:\n${c.quoted}`);
        }
      }
    }
  } catch (e) {
    findings.push({ check: "citation", severity: "warn", detail: `Citation check error: ${(e as Error).message}` });
  }

  // Human override (GATE-OVERRIDE: in the ticket body) downgrades a block to a
  // warning on every run. Sticky by construction: the directive lives on the
  // ticket, so a rework cannot re-block on a finding the operator already cleared.
  const overrides = parseGateOverrides(ticketBody);
  const overridden: GateFinding[] = [];
  for (const f of findings) {
    if (f.severity === "block" && (overrides.has("all") || overrides.has(f.check))) {
      f.severity = "warn";
      overridden.push(f);
    }
  }

  // Build report
  const blocks = findings.filter(f => f.severity === "block");
  const warns = findings.filter(f => f.severity === "warn");
  let report = foldNote ? `${foldNote}\n\n` : "";
  for (const f of blocks) {
    report += `AUTOMATIC BLOCK — promotion is blocked regardless of the review verdict.\n[${f.check}] ${f.detail}\n\n`;
  }
  for (const f of warns) {
    const note = overridden.includes(f) ? " — GATE-OVERRIDE in the ticket body; a human cleared this" : "";
    report += `WARNING (advisory)${note}\n[${f.check}] ${f.detail}\n\n`;
  }
  report = redactSecrets(report.trim()).slice(0, REPORT_CAP);

  const citations = redactSecrets(citationEvidence.join("\n\n")).slice(0, REPORT_CAP);
  return { findings, report, citations };
}

import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { isLocalAgent, loadRelayConfig, resolveCmd, type RelayAgent, type RelayConfig } from "../relay/config.js";
import { applyEffort } from "../relay/effort.js";
import { killTree } from "../relay/invoke.js";
import { composeReviewPrompt } from "../relay/prompts.js";
import { withStageTools } from "../relay/stage-tools.js";
import { parseModelRef } from "../chat/roster.js";
import { listActors } from "../services/actors.js";
import { listProjects, normalizePath } from "../services/projects.js";
import { getSetting } from "../services/settings.js";
import { formatChecks, resolveChecks, resolveCheckTimeoutMs, runChecks, selectChecks, type CheckResult } from "./checks.js";
import { addedLineList, skippedTestLines } from "./gate.js";
import { evaluateProtectedPaths, resolveProtectedPaths } from "./policy.js";
import { findSecrets, redactSecrets } from "./redact.js";
import { mergeReviewVerdicts, notReviewedNote, planReviewChunks } from "./review-chunks.js";
import { DIFF_PROMPT_CAP, elideGeneratedDiffs, reviewChunksIn } from "./review-stage.js";
import { getAgent, modelOf, parsePair } from "./run-agents.js";
import {
  conflictMarkerFiles,
  currentBranch,
  DEPS_DIRS,
  dirtyCommit,
  duplicateAddedTestTitles,
  git,
  gitRaw,
  viewDepsDirs,
  withReadOnlyView,
} from "./sandbox.js";

const NIL_ACTOR_ID = "00000000-0000-0000-0000-000000000000";

export type ReviewSeverity = "critical" | "major" | "minor" | "warning";
export type ReviewFinding = {
  file: string;
  line: number;
  severity: ReviewSeverity;
  check?: string;
  text: string;
};
export type ReviewOptions = {
  path?: string;
  base?: string;
  task?: string;
  model?: string;
  noModel?: boolean;
  signal?: AbortSignal;
  onPhase?: (phase: string) => void;
  onNote?: (note: string) => void; // what the reader must know before the report is there
  config?: RelayConfig;
};
export type ReviewReport = {
  verdict: "PASS" | "FAIL" | null;
  exit: 0 | 1 | 2;
  base?: string;
  head?: string;
  findings: ReviewFinding[];
  review?: string; // the reviewer's own words
  checks: CheckResult[];
  model: string | null;
  notes: string[];
  error?: string;
};

class ReviewAborted extends Error {
  constructor() { super("review aborted"); }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new ReviewAborted();
}

function withAbortKill<T>(signal: AbortSignal | undefined, fn: (onSpawn: (c: ChildProcess) => void) => Promise<T>): Promise<T> {
  if (!signal) return fn(() => {});
  const active = new Set<ChildProcess>();
  const onAbort = () => { for (const c of active) void killTree(c); };
  signal.addEventListener("abort", onAbort, { once: true });
  return fn((c) => {
    active.add(c);
    if (signal.aborted) void killTree(c);
  }).finally(() => {
    signal.removeEventListener("abort", onAbort);
  });
}

async function resolveBase(
  top: string,
  explicit: string | undefined,
  curBranch: string | null,
  headCommit: string,
  hasUncommitted: boolean,
): Promise<{ base: string } | { error: string }> {
  if (explicit) {
    const check = await git(top, "rev-parse", "--verify", explicit);
    if (check.code !== 0) return { error: `base "${explicit}" was not found in this repository` };
    return { base: explicit };
  }
  if (curBranch) {
    const cfg = await git(top, "config", "--get", `branch.${curBranch}.vibeopsbase`);
    const v = cfg.out.trim();
    if (cfg.code === 0 && v) return { base: v };
  }
  const refs = await git(top, "for-each-ref", "--format=%(refname:short)", "refs/heads/");
  if (refs.code === 0) {
    const candidates: { name: string; count: number }[] = [];
    for (const raw of refs.out.split(/\r?\n/)) {
      const name = raw.trim();
      if (!name || name === curBranch) continue;
      const tip = await git(top, "rev-parse", name);
      if (tip.code !== 0 || tip.out.trim() === headCommit) continue;
      const cnt = await git(top, "rev-list", "--count", `${name}..HEAD`);
      if (cnt.code !== 0) continue;
      const count = parseInt(cnt.out.trim(), 10);
      if (Number.isInteger(count)) candidates.push({ name, count });
    }
    if (candidates.length) {
      const rank = (n: string) => (n === "main" ? 0 : n === "master" ? 1 : 2);
      candidates.sort((a, b) => a.count - b.count || rank(a.name) - rank(b.name) || a.name.localeCompare(b.name));
      return { base: candidates[0].name };
    }
  }
  if (hasUncommitted) return { base: "HEAD" };
  return { error: "nothing to review: no base branch found and nothing uncommitted" };
}

// Points of the review that name a place or a weight. The rest is explanation, often praise: it stays in the reviewer's words.
export function reviewFindings(raw: string, pass: boolean): ReviewFinding[] {
  const out: ReviewFinding[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (/^\s*VERDICT:/i.test(line)) continue;
    const m = line.match(/^\s*(?:[-*]|\d+[.)])\s+(.+)$/);
    if (!m) continue;
    const body = m[1].trim();
    if (!body || /^VERDICT:/i.test(body)) continue;
    const loc = body.match(/(?<![\w/])([\w./-]*[\w-]\.[a-z]{1,6}):(\d+)/i);
    const file = loc ? loc[1].replace(/^\.?\//, "") : "-";
    const lineNo = loc ? parseInt(loc[2], 10) : 0;
    const sev = body.match(/\b(critical|major|minor)\b/i)?.[1].toLowerCase() as "critical" | "major" | "minor" | undefined;
    if (!loc && !sev) continue;
    out.push({ file, line: lineNo, severity: sev ?? (pass ? "minor" : "major"), text: redactSecrets(body) });
  }
  return out;
}

function gateFindings(diff: string, changedPaths: string[], protectedGlobs: string[]): ReviewFinding[] {
  const findings: ReviewFinding[] = [];
  const added = addedLineList(diff);

  for (const l of added) {
    const secrets = findSecrets(l.text);
    if (secrets.length) {
      findings.push({
        file: l.file,
        line: l.line,
        severity: "critical",
        check: "secret",
        text: `secret detected: ${secrets.join(", ")}`,
      });
    }
  }
  for (const l of skippedTestLines(added)) {
    findings.push({
      file: l.file,
      line: l.line,
      severity: "major",
      check: "skipped-test",
      text: `skipped or focused test: ${redactSecrets(l.text.trim())}`,
    });
  }
  for (const f of conflictMarkerFiles(diff)) {
    findings.push({
      file: f,
      line: 0,
      severity: "critical",
      check: "conflict",
      text: "unresolved merge conflict markers",
    });
  }
  for (const d of duplicateAddedTestTitles(diff)) {
    const m = d.match(/^(.*): "([\s\S]*)"$/);
    findings.push({
      file: m ? m[1] : "-",
      line: 0,
      severity: "critical",
      check: "duplicate-test",
      text: m ? `duplicate added test title: ${redactSecrets(m[2])}` : `duplicate added test title: ${redactSecrets(d)}`,
    });
  }
  for (const p of evaluateProtectedPaths(changedPaths, protectedGlobs, [])) {
    findings.push({
      file: p,
      line: 0,
      severity: "warning",
      check: "protected",
      text: "protected path modified",
    });
  }
  return findings;
}

function formatGateForPrompt(findings: ReviewFinding[]): string | undefined {
  const nonProtected = findings.filter((f) => f.check !== "protected");
  if (!nonProtected.length) return undefined;
  return redactSecrets(nonProtected.map((f) => `[${f.check}] ${f.file}:${f.line} (${f.severity}) ${f.text}`).join("\n"));
}

function failReport(error: string, partial: Partial<ReviewReport> = {}): ReviewReport {
  return {
    verdict: null,
    exit: 2,
    findings: [],
    checks: [],
    model: null,
    notes: [],
    ...partial,
    error: redactSecrets(error),
  };
}

async function gitCommonDir(folder: string): Promise<string | null> {
  const res = await git(folder, "rev-parse", "--git-common-dir");
  if (res.code !== 0) return null;
  const raw = res.out.trim();
  if (!raw) return null;
  try {
    return normalizePath(realpathSync(resolve(folder, raw)));
  } catch {
    return null;
  }
}

export async function projectOfFolder(top: string) {
  const resolved = resolve(top);
  const normTop = normalizePath(resolved);
  const projects = await listProjects();
  const exact = projects.find((p) => p.repoPath && normalizePath(resolve(p.repoPath)) === normTop);
  if (exact) return exact;

  const targetCommon = await gitCommonDir(resolved);
  if (!targetCommon) return undefined;
  for (const p of projects) {
    if (!p.repoPath) continue;
    const projCommon = await gitCommonDir(resolve(p.repoPath));
    if (projCommon && projCommon === targetCommon) return p;
  }
  return undefined;
}

export async function runReview(o: ReviewOptions): Promise<ReviewReport> {
  const findings: ReviewFinding[] = [];
  let checks: CheckResult[] = [];
  const notes: string[] = [];
  let base: string | undefined;
  let head: string | undefined;
  let modelName: string | null = null;

  try {
    throwIfAborted(o.signal);
    const target = resolve(o.path ?? process.cwd());
    const topRes = await git(target, "rev-parse", "--show-toplevel");
    if (topRes.code !== 0) {
      return failReport(`${target} is not a git project: run git init there or pass --path to a git folder`);
    }
    const top = resolve(topRes.out.trim());

    const headRes = await git(top, "rev-parse", "HEAD");
    if (headRes.code !== 0) return failReport(`${top} has no commits yet`);
    const headCommit = headRes.out.trim();

    o.onPhase?.("snapshot");
    const curBranch = await currentBranch(top);
    const dirty = await dirtyCommit(top);
    if (dirty?.skipped.length) notes.push(`skipped from snapshot: ${dirty.skipped.join(", ")}`);
    head = dirty?.commit ?? headCommit;
    const hasUncommitted = dirty?.commit !== null && dirty !== null;

    const baseRes = await resolveBase(top, o.base, curBranch, headCommit, hasUncommitted);
    if ("error" in baseRes) return failReport(baseRes.error, { head, notes });
    base = baseRes.base;

    throwIfAborted(o.signal);
    const [diffRes, statRes, namesRes] = await Promise.all([
      // Not the git helper: its cap would hide the end of a long change from the reviewer and from the search for secrets.
      gitRaw(top, ["diff", "--no-color", "--no-renames", `${base}...${head}`]),
      git(top, "diff", "--stat", "--no-color", "--no-renames", `${base}...${head}`),
      git(top, "diff", "--name-only", "--no-color", "--no-renames", `${base}...${head}`),
    ]);
    if (diffRes.code !== 0) return failReport(`git diff failed: ${diffRes.err.trim()}`, { base, head, notes });
    const diff = diffRes.out.toString("utf-8");
    const stat = statRes.out;
    const changedPaths = namesRes.out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

    o.onPhase?.("gate");
    const protectedGlobs = resolveProtectedPaths(await getSetting("forge.protectedPaths"));
    const gate = gateFindings(diff, changedPaths, protectedGlobs);
    findings.push(...gate);
    const hasCritical = gate.some((f) => f.severity === "critical");
    const hasBlockingGate = gate.some((f) => f.severity === "critical" || f.severity === "major");
    const protectedPaths = gate.filter((f) => f.check === "protected").map((f) => f.file);

    const project = await projectOfFolder(top);
    const rawChecks = project ? await getSetting(`forge.checks.${project.id}`) : null;
    const checkEntries = project && rawChecks !== null ? resolveChecks(rawChecks, top, null, false) : [];
    const { run: checkCmds } = selectChecks(checkEntries, changedPaths.length ? changedPaths : null);

    let wantModel = !o.noModel;
    if (wantModel && hasCritical) {
      wantModel = false;
      notes.push("model review skipped: critical gate finding present");
    }

    let agent: RelayAgent | undefined;
    if (wantModel) {
      let config: RelayConfig;
      try {
        config = o.config ?? loadRelayConfig(process.env.VIBEOPS_RELAY_CONFIG);
      } catch (e) {
        return failReport((e as Error).message, { base, head, findings, notes });
      }
      let lane: string;
      let model: string | undefined;
      if (o.model) {
        const ref = parseModelRef(o.model);
        if (!ref.agent) return failReport(`invalid --model "${o.model}": expected lane::model`, { base, head, findings, notes });
        lane = ref.agent;
        model = ref.model || undefined;
      } else {
        const def = ((await getSetting("forge.defaultModel.review")) ?? "").trim();
        if (!def) return failReport("no review lane: pass --model or set forge.defaultModel.review", { base, head, findings, notes });
        const pair = parsePair(def);
        lane = pair.agent;
        model = pair.model;
      }
      try {
        const rawAgent = getAgent(config, lane, "review");
        const baseCmd = (rawAgent.type === "sdk" || rawAgent.type === "http") ? (rawAgent.cmd ?? []) : resolveCmd(rawAgent, model);
        const applied = applyEffort(rawAgent, lane, model, baseCmd);
        agent = {
          ...rawAgent,
          cmd: applied.cmd,
          write: false,
          stage: "review",
          ...(project ? { projectId: project.id } : {}),
        };
        modelName = model ? `${lane}:${model}` : lane;
      } catch (e) {
        return failReport((e as Error).message, { base, head, findings, notes });
      }
    }

    let review: string | undefined;
    let modelPass = true;
    if (checkCmds.length || agent) {
      throwIfAborted(o.signal);
      const deps = project ? await viewDepsDirs(project.id) : DEPS_DIRS;
      const checkTimeoutMs = project
        ? resolveCheckTimeoutMs(await getSetting(`forge.checkTimeoutMs.${project.id}`), await getSetting("forge.checkTimeoutMs"))
        : resolveCheckTimeoutMs(await getSetting("forge.checkTimeoutMs"));
      const key = randomUUID();
      const actor = (await listActors()).find((a) => a.role === "admin" && !a.revoked);
      const actorId = actor?.id ?? NIL_ACTOR_ID;

      const { result: viewOut, strayPaths } = await withReadOnlyView(top, key, "review", head, async (view) => {
        if (checkCmds.length) {
          o.onPhase?.("checks");
          checks = await withAbortKill(o.signal, (onSpawn) => runChecks(checkCmds, view, checkTimeoutMs, onSpawn));
          throwIfAborted(o.signal);
        }
        if (!agent || !modelName) return null;

        const before = await git(view, "status", "--porcelain");
        const beforeLines = before.code === 0
          ? new Set(before.out.split("\n").map((l) => l.replace(/\r$/, "")).filter(Boolean))
          : null;

        o.onPhase?.("review");
        const { chunks, notReviewed } = planReviewChunks(elideGeneratedDiffs(diff), stat, DIFF_PROMPT_CAP);
        if (notReviewed.length) {
          const note = notReviewedNote(notReviewed);
          notes.push(note);
          o.onNote?.(note);
        }
        const checksText = checks.length ? redactSecrets(formatChecks(checks)) : undefined;
        const checksFailed = checks.some((r) => r.code !== 0 || r.timedOut);
        const gateText = formatGateForPrompt(gate);
        const protectedText = protectedPaths.length
          ? `PROTECTED-PATH WARNING: the change modifies protected paths:\n${protectedPaths.map((p) => `  - ${p}`).join("\n")}`
          : undefined;
        const agentToRun = agent;
        const compositeName = modelName;

        const results = await withStageTools(agentToRun, project?.id, (revAgent, on) =>
          withAbortKill(o.signal, (onSpawn) => reviewChunksIn(view, {
            chunks,
            promptFor: (payload) => composeReviewPrompt({
              ticket: { title: "Review of a change", body: o.task ?? null },
              diff: payload,
              checks: checksText,
              checksFailed,
              gate: gateText,
              protectedViolation: protectedText,
              stageTools: on,
            }),
            agent: revAgent,
            agentName: compositeName,
            actorId,
            onSpawn,
            onPart: o.onPhase,
            // A local model answers one question at a time; a hosted one takes three.
            atOnce: (agentToRun.local ?? isLocalAgent(compositeName)) ? 1 : 3,
            stopped: () => Boolean(o.signal?.aborted),
          })),
          modelOf(compositeName) ?? agentToRun.models?.[0]?.name,
        );
        throwIfAborted(o.signal);
        const after = await git(view, "status", "--porcelain");
        const modelStrays = after.code !== 0
          ? ["(git status failed in the read-only copy)"]
          : after.out.split("\n").map((l) => l.replace(/\r$/, "")).filter((l) => l && !beforeLines?.has(l)).map((l) => l.slice(3).trim());
        return { chunks, notReviewed, results, modelStrays };
      }, deps);

      if (viewOut) {
        const viewStraySet = new Set(strayPaths);
        const newStrays = viewOut.modelStrays.filter((p) => p === "(git status failed in the read-only copy)" || viewStraySet.has(p));
        if (newStrays.length) {
          return failReport(`reviewer changed files in its read-only copy: ${newStrays.join(", ")}`, { base, head, findings, checks, model: modelName, notes });
        }
        const bad = viewOut.results.find((r) => !r.ok || !r.output.trim());
        if (!viewOut.results.length || bad) {
          return failReport(`reviewer failed: ${bad?.output.trim() || "empty output"}`, { base, head, findings, checks, model: modelName, notes });
        }
        const merged = mergeReviewVerdicts(viewOut.chunks, viewOut.results.map((r) => r.output), viewOut.notReviewed);
        findings.push(...reviewFindings(merged.raw, merged.pass));
        review = redactSecrets(merged.raw.replace(/^\s*VERDICT:.*$/gim, "").trim());
        modelPass = merged.pass;
      }
    }

    const checksFailed = checks.some((r) => r.code !== 0 || r.timedOut);
    const pass = !hasBlockingGate && !checksFailed && modelPass;
    return {
      verdict: pass ? "PASS" : "FAIL",
      exit: pass ? 0 : 1,
      base,
      head,
      findings,
      ...(review ? { review } : {}),
      checks,
      model: modelName,
      notes,
    };
  } catch (e) {
    if (e instanceof ReviewAborted) {
      return failReport("review aborted", { base, head, findings, checks, model: modelName, notes });
    }
    return failReport((e as Error).message, { base, head, findings, checks, model: modelName, notes });
  }
}

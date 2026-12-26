import { spawn } from "node:child_process";
import * as store from "./store.js";
import { assertCopyPublishable, chatTurnSummary, checkpoint, copyInfo } from "./workspace.js";
import { projectWorkdir } from "../services/projects.js";
import { deleteSetting, getSetting, setSetting } from "../services/settings.js";
import { ConflictError, ValidationError } from "../services/errors.js";
import { chatKey, git, must, sandboxBaseBranch, sandboxExists, sandboxPath } from "../forge/sandbox.js";
import { redactSecrets } from "../forge/redact.js";
import { fenceUntrusted } from "../relay/prompts.js";

const OUTPUT_CAP = 200_000;
const STATE_CACHE_MS = 60_000;
const PR_VIEW_FIELDS = "number,url,state,statusCheckRollup,headRefOid";
const REVIEW_THREADS_QUERY =
  "query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:100){nodes{isResolved path line comments(first:20){nodes{author{login} body}}}}}}}";

export type PrRecord = {
  branch: string;
  remote: string;
  remoteUrl: string;
  base: string;
  number?: number;
  url?: string;
  pushedSha: string;
};

export type PublishSupport =
  | { ok: true; remote: string; remoteUrl: string }
  | { ok: false; reason: string };

export type PrProposal = {
  title: string;
  body: string;
  base: string;
  branch: string;
  remote: string;
  remoteUrl: string;
  sentence: string;
};

export type PrState = {
  number?: number;
  url?: string;
  state: string | null;
  checks: { passed: number; failed: number; total: number };
  openComments?: number;
  newerCommits: boolean;
  remoteUrl: string;
  error?: string;
};

function runGhDefault(args: string[], cwd: string): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const child = spawn("gh", args, { cwd, shell: false, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let out = "";
    const cap = (d: string) => { if (out.length < OUTPUT_CAP) out += d; };
    child.stdout?.setEncoding("utf-8");
    child.stderr?.setEncoding("utf-8");
    child.stdout?.on("data", cap);
    child.stderr?.on("data", cap);
    child.on("close", (code) => resolve({ code: code ?? 1, out: out.slice(0, OUTPUT_CAP) }));
    child.on("error", (e) => {
      const code = (e as NodeJS.ErrnoException).code;
      resolve({
        code: code === "ENOENT" ? 127 : 1,
        out: code === "ENOENT" ? "gh is not installed" : String(e),
      });
    });
  });
}

export const ghRunner = { run: runGhDefault };

const prKey = (sessionId: string) => `chat.pr.${sessionId}`;
const stateCache = new Map<string, { at: number; data: Omit<PrState, "newerCommits"> }>();

export function resetPrStateCache(sessionId?: string): void {
  if (sessionId) stateCache.delete(sessionId);
  else stateCache.clear();
}

export async function deletePrRecord(sessionId: string): Promise<void> {
  stateCache.delete(sessionId);
  await deleteSetting(prKey(sessionId));
}

async function loadPrRecord(sessionId: string): Promise<PrRecord | null> {
  const raw = await getSetting(prKey(sessionId));
  if (!raw) return null;
  try {
    return JSON.parse(raw) as PrRecord;
  } catch {
    return null;
  }
}

async function sessionWorkdir(sessionId: string): Promise<string> {
  const session = await store.getSession(sessionId);
  if (!session) throw new ConflictError("session not found");
  if (!session.projectId) throw new ConflictError("this chat has no project; pick a project first");
  const workdir = await projectWorkdir(session.projectId);
  if (!workdir) throw new ConflictError("the project has no folder");
  return workdir;
}

async function activeCwd(sessionId: string): Promise<{ cwd: string; isCopy: boolean; workdir: string | null }> {
  const key = chatKey(sessionId);
  const workdir = await sessionWorkdir(sessionId).catch(() => null);
  if (sandboxExists(key)) {
    return { cwd: sandboxPath(key), isCopy: true, workdir };
  }
  if (!workdir) throw new ConflictError("the project has no folder");
  return { cwd: workdir, isCopy: false, workdir };
}

export async function publishSupport(sessionId: string): Promise<PublishSupport> {
  const workdir = await sessionWorkdir(sessionId);
  const remotesRes = await git(workdir, "remote");
  if (remotesRes.code !== 0) {
    return { ok: false, reason: redactSecrets(remotesRes.out.trim() || "could not list git remotes") };
  }
  const remotes = remotesRes.out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!remotes.length) {
    return { ok: false, reason: "the project has no remote" };
  }
  const remote = remotes.includes("origin") ? "origin" : remotes[0];
  const urlRes = await git(workdir, "remote", "get-url", remote);
  if (urlRes.code !== 0) {
    return { ok: false, reason: redactSecrets(urlRes.out.trim() || "could not read remote address") };
  }
  const remoteUrl = redactSecrets(urlRes.out.trim());
  const ver = await ghRunner.run(["--version"], workdir);
  if (ver.code !== 0) {
    return {
      ok: false,
      reason: ver.code === 127 ? "gh is not installed" : redactSecrets(ver.out.trim() || "gh is not installed"),
    };
  }
  const auth = await ghRunner.run(["auth", "status"], workdir);
  if (auth.code !== 0) {
    return { ok: false, reason: "gh is not signed in" };
  }
  return { ok: true, remote, remoteUrl };
}

export async function proposePr(sessionId: string): Promise<PrProposal> {
  const info = await copyInfo(sessionId);
  const support = await publishSupport(sessionId);
  if (!support.ok) throw new ConflictError(support.reason);
  const { subject, body } = await chatTurnSummary(sessionId);
  const base = (await sandboxBaseBranch(info.workdir, chatKey(sessionId))) || info.base;
  const branch = info.branch;
  return {
    title: subject,
    body,
    base,
    branch,
    remote: support.remote,
    remoteUrl: support.remoteUrl,
    sentence: `Pushes branch ${branch} to ${support.remoteUrl} and opens a pull request.`,
  };
}

export async function openPr(
  sessionId: string,
  input: { title: string; body?: string; base: string },
): Promise<PrRecord> {
  const title = typeof input.title === "string" ? input.title.trim() : "";
  const base = typeof input.base === "string" ? input.base.trim() : "";
  const body = typeof input.body === "string" ? input.body : "";
  if (!title) throw new ValidationError("pull request title is required");
  if (!base) throw new ValidationError("base branch is required");
  const info = await copyInfo(sessionId);
  const support = await publishSupport(sessionId);
  if (!support.ok) throw new ConflictError(support.reason);
  await assertCopyPublishable(sessionId);
  await checkpoint(sessionId, "before pull request");
  const headSha = (await must(info.path, "rev-parse", "HEAD")).trim();
  const push = await git(info.path, "push", support.remote, `${info.branch}:${info.branch}`);
  if (push.code !== 0) {
    throw new Error(`git push failed: ${redactSecrets(push.out.trim())}`);
  }
  const create = await ghRunner.run(
    ["pr", "create", "--title", title, "--body", body, "--base", base, "--head", info.branch],
    info.path,
  );
  if (create.code !== 0) {
    throw new Error(`gh pr create failed: ${redactSecrets(create.out.trim())}`);
  }
  const urlMatch = create.out.match(/https?:\/\/\S+/);
  const url = urlMatch ? redactSecrets(urlMatch[0]) : undefined;
  const numMatch = url?.match(/\/pull\/(\d+)/) ?? create.out.match(/\b#(\d+)\b/);
  const number = numMatch ? Number(numMatch[1]) : undefined;
  const record: PrRecord = {
    branch: info.branch,
    remote: support.remote,
    remoteUrl: support.remoteUrl,
    base,
    ...(number !== undefined ? { number } : {}),
    ...(url !== undefined ? { url } : {}),
    pushedSha: headSha,
  };
  await setSetting(prKey(sessionId), JSON.stringify(record));
  stateCache.delete(sessionId);
  return record;
}

export async function pushAgain(sessionId: string): Promise<PrState | null> {
  const record = await loadPrRecord(sessionId);
  if (!record) throw new ConflictError("this chat has no pull request");
  const { cwd, isCopy } = await activeCwd(sessionId);
  const push = await git(cwd, "push", record.remote, `${record.branch}:${record.branch}`);
  if (push.code !== 0) {
    throw new Error(`git push failed: ${redactSecrets(push.out.trim())}`);
  }
  const rev = await git(cwd, "rev-parse", isCopy ? "HEAD" : record.branch);
  const pushedSha = rev.code === 0 ? rev.out.trim() : record.pushedSha;
  await setSetting(prKey(sessionId), JSON.stringify({ ...record, pushedSha }));
  stateCache.delete(sessionId);
  return prState(sessionId);
}

type CheckItem = {
  name?: string;
  context?: string;
  conclusion?: string | null;
  status?: string | null;
  state?: string | null;
  detailsUrl?: string | null;
  targetUrl?: string | null;
  databaseId?: number | string | null;
  runId?: number | string | null;
};

type ReviewComment = { author?: { login?: string } | null; body?: string | null };
type ReviewThread = {
  isResolved?: boolean;
  path?: string | null;
  line?: number | null;
  comments?: ReviewComment[] | { nodes?: ReviewComment[] } | null;
};

function parseRepoFromPrUrl(url: string | undefined): { owner: string; name: string } | null {
  if (!url) return null;
  try {
    const parts = new URL(url).pathname.split("/").filter(Boolean);
    const pullIdx = parts.indexOf("pull");
    if (pullIdx >= 2) return { owner: parts[pullIdx - 2], name: parts[pullIdx - 1] };
  } catch {
    // ignore invalid URL
  }
  return null;
}

async function fetchReviewThreads(
  cwd: string,
  prUrl: string | undefined,
  prNumber: number | undefined,
): Promise<ReviewThread[] | null> {
  const repo = parseRepoFromPrUrl(prUrl);
  if (!repo || prNumber === undefined) return null;
  const res = await ghRunner.run(
    [
      "api", "graphql",
      "-f", `query=${REVIEW_THREADS_QUERY}`,
      "-F", `owner=${repo.owner}`,
      "-F", `name=${repo.name}`,
      "-F", `number=${prNumber}`,
    ],
    cwd,
  );
  if (res.code !== 0) return null;
  try {
    const json = JSON.parse(res.out) as {
      data?: { repository?: { pullRequest?: { reviewThreads?: { nodes?: ReviewThread[] } } } };
    };
    const nodes = json?.data?.repository?.pullRequest?.reviewThreads?.nodes;
    return Array.isArray(nodes) ? nodes : null;
  } catch {
    return null;
  }
}

function unwrapComments(raw: ReviewThread["comments"]): ReviewComment[] {
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === "object" && Array.isArray(raw.nodes)) return raw.nodes;
  return [];
}

function isPassedCheck(c: CheckItem): boolean {
  const conclusion = (c.conclusion ?? "").toUpperCase();
  const state = (c.state ?? "").toUpperCase();
  return conclusion === "SUCCESS" || conclusion === "NEUTRAL" || conclusion === "SKIPPED" || state === "SUCCESS";
}

function isFailedCheck(c: CheckItem): boolean {
  const conclusion = (c.conclusion ?? "").toUpperCase();
  const state = (c.state ?? "").toUpperCase();
  return (
    conclusion === "FAILURE" ||
    conclusion === "TIMED_OUT" ||
    conclusion === "CANCELLED" ||
    conclusion === "ACTION_REQUIRED" ||
    conclusion === "STARTUP_FAILURE" ||
    state === "FAILURE" ||
    state === "ERROR"
  );
}

function extractRunId(c: CheckItem): string | null {
  if (c.runId !== undefined && c.runId !== null && String(c.runId).match(/^\d+$/)) return String(c.runId);
  const url = c.detailsUrl ?? c.targetUrl ?? "";
  const m = url.match(/\/actions\/runs\/(\d+)/);
  return m ? m[1] : null;
}

export async function prState(sessionId: string): Promise<PrState | null> {
  const record = await loadPrRecord(sessionId);
  if (!record) return null;
  const { cwd, isCopy } = await activeCwd(sessionId);
  const rev = await git(cwd, "rev-parse", isCopy ? "HEAD" : record.branch);
  const currentSha = rev.code === 0 ? rev.out.trim() : "";
  const newerCommits = !!currentSha && currentSha !== record.pushedSha;

  const cached = stateCache.get(sessionId);
  if (cached && Date.now() - cached.at < STATE_CACHE_MS) {
    return { ...cached.data, newerCommits };
  }

  const ref = String(record.number ?? record.branch);
  const res = await ghRunner.run(
    ["pr", "view", ref, "--json", PR_VIEW_FIELDS],
    cwd,
  );
  if (res.code !== 0) {
    return {
      number: record.number,
      url: record.url,
      state: null,
      checks: { passed: 0, failed: 0, total: 0 },
      newerCommits,
      remoteUrl: record.remoteUrl,
      error: `gh pr view failed: ${redactSecrets(res.out.trim())}`,
    };
  }
  const parsed = JSON.parse(res.out) as {
    number?: number;
    url?: string;
    state?: string;
    statusCheckRollup?: CheckItem[];
    headRefOid?: string;
  };
  const prNumber = parsed.number ?? record.number;
  const prUrl = parsed.url ?? record.url;
  const rollup = Array.isArray(parsed.statusCheckRollup) ? parsed.statusCheckRollup : [];
  const passed = rollup.filter(isPassedCheck).length;
  const failed = rollup.filter(isFailedCheck).length;
  const threads = await fetchReviewThreads(cwd, prUrl, prNumber);
  const openComments = threads ? threads.filter((t) => !t.isResolved).length : undefined;

  const data: Omit<PrState, "newerCommits"> = {
    number: prNumber,
    url: prUrl,
    state: (parsed.state ?? "open").toLowerCase(),
    checks: { passed, failed, total: rollup.length },
    ...(openComments !== undefined ? { openComments } : {}),
    remoteUrl: record.remoteUrl,
  };
  stateCache.set(sessionId, { at: Date.now(), data });
  return { ...data, newerCommits };
}

export async function prComments(sessionId: string): Promise<{ text: string; origin: string }> {
  const record = await loadPrRecord(sessionId);
  if (!record) throw new ConflictError("this chat has no pull request");
  const { cwd } = await activeCwd(sessionId);
  const ref = String(record.number ?? record.branch);
  const res = await ghRunner.run(
    ["pr", "view", ref, "--json", PR_VIEW_FIELDS],
    cwd,
  );
  if (res.code !== 0) {
    throw new Error(`gh pr view failed: ${redactSecrets(res.out.trim())}`);
  }
  const parsed = JSON.parse(res.out) as {
    number?: number;
    url?: string;
    state?: string;
    statusCheckRollup?: CheckItem[];
    headRefOid?: string;
  };
  const threads = await fetchReviewThreads(cwd, parsed.url ?? record.url, parsed.number ?? record.number);
  const sections: string[] = [];
  const openThreads = (threads ?? []).filter((t) => !t.isResolved);
  if (openThreads.length) {
    const lines = ["Open review comments:"];
    for (const t of openThreads) {
      const where = t.path ? `${t.path}${t.line ? `:${t.line}` : ""}` : "review comment";
      lines.push(`- ${where}`);
      for (const c of unwrapComments(t.comments)) {
        const who = c.author?.login ? `${c.author.login}: ` : "";
        lines.push(`  ${who}${c.body ?? ""}`);
      }
    }
    sections.push(lines.join("\n"));
  }
  const failedChecks = (Array.isArray(parsed.statusCheckRollup) ? parsed.statusCheckRollup : []).filter(isFailedCheck);
  if (failedChecks.length) {
    const lines = ["Failed checks:"];
    for (const c of failedChecks) {
      const name = c.name ?? c.context ?? "check";
      lines.push(`- ${name}`);
      const runId = extractRunId(c);
      if (runId) {
        const log = await ghRunner.run(["run", "view", runId, "--log-failed"], cwd);
        if (log.code === 0 && log.out.trim()) {
          const tail = log.out.split(/\r?\n/).slice(-50).join("\n");
          lines.push(tail);
        }
      }
    }
    sections.push(lines.join("\n"));
  }
  const raw = sections.length ? sections.join("\n\n") : "No open review comments or failed checks.";
  const redacted = redactSecrets(raw);
  const text = fenceUntrusted(`pull request ${record.remoteUrl}`, redacted);
  await store.markForeign(sessionId, record.remoteUrl);
  return { text, origin: record.remoteUrl };
}

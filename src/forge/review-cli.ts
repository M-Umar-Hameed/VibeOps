import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { vibeopsHome } from "../runtime/home.js";
import { redactSecrets } from "./redact.js";
import type { ReviewReport } from "./review-command.js";

export type ParsedArgs = {
  path?: string;
  base?: string;
  task?: string;
  model?: string;
  noModel?: boolean;
  json?: boolean;
  local?: boolean;
};

export type ServerCreds = { baseUrl: string; apiKey: string };

export type ReviewViaServerOptions = {
  server: ServerCreds;
  signal?: AbortSignal;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  pollMs?: number;
};

type JobPayload = {
  state?: string;
  phase?: string;
  result?: unknown;
  error?: string | null;
};

function isProcessRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function dbHeldByServer(): string | null {
  const pidFile = join(vibeopsHome(), ".vibeops", "data", "postmaster.pid");
  if (!existsSync(pidFile)) return null;
  try {
    const pid = parseInt(readFileSync(pidFile, "utf-8").split("\n")[0], 10);
    if (!Number.isNaN(pid) && isProcessRunning(pid)) {
      return `--local cannot run while another process (PID ${pid}) holds the embedded database. Quit VibeOps or run without --local.`;
    }
  } catch { /* proceed */ }
  return null;
}

function parseArgs(argv: string[]): { args: ParsedArgs } | { error: string } {
  const args: ParsedArgs = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--no-model") { args.noModel = true; continue; }
    if (a === "--json") { args.json = true; continue; }
    if (a === "--local") { args.local = true; continue; }
    if (a === "--path" || a === "--base" || a === "--task" || a === "--model") {
      const val = argv[++i];
      if (val === undefined) return { error: `missing value for ${a}` };
      if (a === "--path") args.path = val;
      else if (a === "--base") args.base = val;
      else if (a === "--task") args.task = val;
      else args.model = val;
      continue;
    }
    return { error: `unknown option: ${a}` };
  }
  return { args };
}

function resolveTask(task?: string): string | undefined {
  if (task === undefined) return undefined;
  try {
    if (existsSync(task) && statSync(task).isFile()) return readFileSync(task, "utf-8");
  } catch { /* treat as literal text */ }
  return task;
}

function safeText(text: string, apiKey: string): string {
  const masked = apiKey ? text.split(apiKey).join("[redacted]") : text;
  return redactSecrets(masked);
}

// Local copy of review-command's formatReport so server mode never imports db/client.ts.
function formatReviewReport(r: ReviewReport, json: boolean, clean: (s: string) => string): string {
  if (json) {
    return JSON.stringify({
      verdict: r.verdict,
      exit: r.exit,
      base: r.base,
      head: r.head,
      findings: r.findings.map((f) => ({ ...f, text: clean(f.text) })),
      checks: r.checks.map((c) => ({ ...c, tail: clean(c.tail) })),
      model: r.model,
      notes: r.notes.map(clean),
      ...(r.error ? { error: clean(r.error) } : {}),
    }, null, 2);
  }
  const lines: string[] = [];
  for (const f of r.findings) lines.push(`${f.file}:${f.line}  ${f.severity}  ${f.text}`);
  for (const c of r.checks) {
    if (c.code !== 0 || c.timedOut) lines.push(`check:${c.command}  critical  exit ${c.code}${c.timedOut ? " (timed out)" : ""}`);
  }
  for (const n of r.notes) lines.push(n);
  if (r.error) lines.push(`ERROR: ${r.error}`);
  else if (r.verdict) lines.push(`VERDICT: ${r.verdict}`);
  return lines.map(clean).join("\n");
}

function printReport(
  report: ReviewReport,
  json: boolean,
  stdout: (line: string) => void,
  stderr: (line: string) => void,
  apiKey: string,
): void {
  const clean = (s: string) => safeText(s, apiKey);
  const out = formatReviewReport(report, json, clean);
  if (json) stdout(out);
  else if (report.error) {
    const body = out.split("\n").filter((l) => !l.startsWith("ERROR: ")).join("\n");
    if (body) stdout(body);
    stderr(`ERROR: ${clean(report.error)}`);
  } else stdout(out);
}

function isReviewReport(v: unknown): v is ReviewReport {
  if (!v || typeof v !== "object") return false;
  const r = v as Record<string, unknown>;
  return (r.exit === 0 || r.exit === 1 || r.exit === 2)
    && Array.isArray(r.findings)
    && Array.isArray(r.checks)
    && Array.isArray(r.notes);
}

async function readErrorMessage(res: Response): Promise<string> {
  const body = await res.json().catch(() => null) as { error?: unknown } | null;
  if (typeof body?.error === "string" && body.error) return body.error;
  return `HTTP ${res.status}`;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((done) => {
    const onAbort = () => { clearTimeout(timer); done(); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); done(); }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function findServer(): Promise<ServerCreds | null> {
  try {
    const homeEnv = process.env.VIBEOPS_HOME;
    const credsPath = [
      process.env.VIBEOPS_CREDENTIALS,
      homeEnv && join(homeEnv, ".vibeops", "credentials.json"),
      join(homedir(), ".vibeops", "credentials.json"),
    ].find((p): p is string => Boolean(p && existsSync(p)));
    if (!credsPath) return null;
    const parsed = JSON.parse(readFileSync(credsPath, "utf-8")) as { baseUrl?: unknown; apiKey?: unknown };
    if (typeof parsed.baseUrl !== "string" || !parsed.baseUrl || typeof parsed.apiKey !== "string" || !parsed.apiKey) {
      return null;
    }
    const baseUrl = parsed.baseUrl.replace(/\/+$/, "");
    const res = await fetch(`${baseUrl}/health`, {
      headers: { Authorization: `Bearer ${parsed.apiKey}` },
      signal: AbortSignal.timeout(1000),
    });
    return res.ok ? { baseUrl, apiKey: parsed.apiKey } : null;
  } catch {
    return null;
  }
}

export async function reviewViaServer(args: ParsedArgs, opts: ReviewViaServerOptions): Promise<0 | 1 | 2> {
  const { server, signal } = opts;
  const stdout = opts.stdout ?? ((line: string) => console.log(line));
  const stderr = opts.stderr ?? ((line: string) => console.error(line));
  const pollMs = opts.pollMs ?? 500;
  const authHeaders = { Authorization: `Bearer ${server.apiKey}` };
  const clean = (s: string) => safeText(s, server.apiKey);

  const reqBody: Record<string, unknown> = { path: resolve(args.path ?? process.cwd()) };
  if (args.base !== undefined) reqBody.base = args.base;
  const task = resolveTask(args.task);
  if (task !== undefined) reqBody.task = task;
  if (args.model !== undefined) reqBody.model = args.model;
  if (args.noModel !== undefined) reqBody.noModel = args.noModel;

  let res: Response;
  try {
    res = await fetch(`${server.baseUrl}/forge/review?async=1`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify(reqBody),
    });
  } catch (e) {
    stderr(`ERROR: ${clean((e as Error).message)}`);
    return 2;
  }
  if (!res.ok) {
    stderr(`ERROR: ${clean(await readErrorMessage(res))}`);
    return 2;
  }
  const started = await res.json().catch(() => null) as { jobId?: unknown } | null;
  if (typeof started?.jobId !== "string" || !started.jobId) {
    stderr("ERROR: server did not return a jobId");
    return 2;
  }
  const jobId = started.jobId;

  let cancelSent = false;
  const sendCancel = async () => {
    if (cancelSent) return;
    cancelSent = true;
    try {
      await fetch(`${server.baseUrl}/jobs/${encodeURIComponent(jobId)}/cancel`, {
        method: "POST",
        headers: authHeaders,
      });
    } catch { /* continue polling until job settles */ }
  };
  const onAbort = () => { void sendCancel(); };
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted) await sendCancel();

  let lastPhase: string | undefined;
  try {
    for (;;) {
      let pollRes: Response;
      try {
        pollRes = await fetch(`${server.baseUrl}/jobs/${encodeURIComponent(jobId)}`, { headers: authHeaders });
      } catch (e) {
        stderr(`ERROR: ${clean((e as Error).message)}`);
        return 2;
      }
      if (!pollRes.ok) {
        stderr(`ERROR: ${clean(await readErrorMessage(pollRes))}`);
        return 2;
      }
      const job = (await pollRes.json()) as JobPayload;
      if (job.phase && job.phase !== lastPhase) {
        lastPhase = job.phase;
        stderr(`phase: ${clean(job.phase)}`);
      }
      if (job.state === "done" || job.state === "cancelled") {
        if (isReviewReport(job.result)) {
          printReport(job.result, Boolean(args.json), stdout, stderr, server.apiKey);
          return job.result.exit;
        }
        if (job.state === "cancelled") {
          printReport(
            { verdict: null, exit: 2, findings: [], checks: [], model: null, notes: [], error: "review cancelled" },
            Boolean(args.json),
            stdout,
            stderr,
            server.apiKey,
          );
          return 2;
        }
        stderr("ERROR: job finished without a review report");
        return 2;
      }
      if (job.state === "failed") {
        stderr(`ERROR: ${clean(job.error || "review job failed")}`);
        return 2;
      }
      await sleep(pollMs, signal);
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}

async function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if ("error" in parsed) {
    console.error(`ERROR: ${parsed.error}`);
    console.error("usage: review [--path <dir>] [--base <ref>] [--task <text|file>] [--model <lane::model>] [--no-model] [--json] [--local]");
    process.exit(2);
  }

  if (!parsed.args.local) {
    const server = await findServer();
    if (server) {
      const controller = new AbortController();
      const onSignal = () => controller.abort();
      process.on("SIGINT", onSignal);
      process.on("SIGTERM", onSignal);
      try {
        process.exitCode = await reviewViaServer(parsed.args, { server, signal: controller.signal });
      } finally {
        process.off("SIGINT", onSignal);
        process.off("SIGTERM", onSignal);
      }
      return;
    }
  }

  const held = dbHeldByServer();
  if (held) {
    console.error(`ERROR: ${held}`);
    process.exit(2);
  }

  const { closeDb, embeddedDbError, embeddedDbLockError } = await import("../db/client.js");
  if (embeddedDbLockError) {
    console.error("ERROR: --local cannot run while VibeOps holds the database. Quit VibeOps or run without --local.");
    process.exit(2);
  }
  if (embeddedDbError) {
    console.error(`ERROR: ${embeddedDbError.message}`);
    process.exit(2);
  }

  const { runReview, formatReport } = await import("./review-command.js");
  const controller = new AbortController();
  const onSignal = () => controller.abort();
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  try {
    const report = await runReview({
      path: parsed.args.path,
      base: parsed.args.base,
      task: resolveTask(parsed.args.task),
      model: parsed.args.model,
      noModel: parsed.args.noModel,
      signal: controller.signal,
    });
    const out = formatReport(report, Boolean(parsed.args.json));
    if (parsed.args.json) console.log(out);
    else if (report.error) {
      const body = out.split("\n").filter((l) => !l.startsWith("ERROR: ")).join("\n");
      if (body) console.log(body);
      console.error(`ERROR: ${report.error}`);
    } else console.log(out);
    process.exitCode = report.exit;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    await closeDb();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}

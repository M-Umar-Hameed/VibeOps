import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { vibeopsHome } from "../runtime/home.js";

type ParsedArgs = {
  path?: string;
  base?: string;
  task?: string;
  model?: string;
  noModel?: boolean;
  json?: boolean;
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
      return `Another process (PID ${pid}) holds the embedded database. Stop the server or use POST /forge/review.`;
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

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const parsed = parseArgs(process.argv.slice(2));
  if ("error" in parsed) {
    console.error(`ERROR: ${parsed.error}`);
    console.error("usage: review [--path <dir>] [--base <ref>] [--task <text|file>] [--model <lane::model>] [--no-model] [--json]");
    process.exit(2);
  }
  const held = dbHeldByServer();
  if (held) {
    console.error(`ERROR: ${held}`);
    process.exit(2);
  }

  const { closeDb, embeddedDbError, embeddedDbLockError } = await import("../db/client.js");
  if (embeddedDbLockError) {
    console.error("ERROR: VibeOps is running and holds the database. Quit it first or use POST /forge/review.");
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

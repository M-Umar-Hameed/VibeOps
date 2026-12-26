import { detectDepsLeak, git, must, resolveDepsDirs, snapshotDeps, type DepsBaseline } from "../forge/sandbox.js";
import { projectWorkdir } from "../services/projects.js";
import { getSetting } from "../services/settings.js";
import { errorReason } from "../services/errors.js";
import { checkpoint, ensureChatCopy, takeStartNote } from "./workspace.js";

export const DEFAULT_WORK_LIMIT_MINUTES = 60;

export const WORK_CAPABILITIES =
  "For small, clear code changes you can do the work yourself in this chat's own copy of the project: " +
  "read the relevant files first, make a short plan with your todo list, make the change, run the tests or the program, " +
  "read the output, fix any issue, and only then report. State what you checked and what you did not check. " +
  "For larger work that needs a full plan, another worker and a reviewer, ask what is unclear (at most a few questions) " +
  "and propose ONE ticket with a clear title, what has to change, what must hold afterwards and how it is checked; " +
  "under the suggestion the owner has a Build button that creates the ticket and starts the Forge. " +
  "Never say that a change is in the project before the owner has taken it over from this chat's copy. " +
  "Never say that a build is running or finished unless a message of this chat says so. " +
  "If an action is refused, do not try to achieve it another way. " +
  "Never use git stash: all working copies of the project share one stack. " +
  "Start long-running programs (dev server, watcher) with the program tool, never with & or a detached command.";

export type ChatWork = { copy: string; deps: DepsBaseline };

export type WorkChanged = { files: number; additions: number; deletions: number };

export type WorkFinishResult = { changed?: WorkChanged; checkpoint?: string; note?: string };

export async function workLimitMs(): Promise<number> {
  const raw = await getSetting("chat.workTurnLimitMinutes");
  const n = raw ? Number(raw) : NaN;
  const minutes = Number.isFinite(n) && n > 0 ? n : DEFAULT_WORK_LIMIT_MINUTES;
  return minutes * 60_000;
}

export async function beginWork(sessionId: string, projectId: string): Promise<ChatWork> {
  const copy = await ensureChatCopy(sessionId);
  const workdir = await projectWorkdir(projectId);
  const dirs = resolveDepsDirs(await getSetting(`forge.depsDirs.${projectId}`));
  const deps = workdir ? snapshotDeps(workdir, dirs) : [];
  return { copy, deps };
}

export async function finishWork(sessionId: string, work: ChatWork, label: string): Promise<WorkFinishResult> {
  const out: WorkFinishResult = {};
  const notes: string[] = [];
  try {
    const leaks = detectDepsLeak(work.deps);
    if (leaks.length) {
      notes.push(`Files in the linked dependency folders were changed by a command: ${leaks.join(", ")}. Added entries were taken back.`);
    }
  } catch (e) {
    console.warn(`chat: deps leak check failed for ${sessionId}: ${errorReason(e)}`);
  }
  try {
    const startNote = await takeStartNote(sessionId);
    if (startNote) notes.push(startNote);
  } catch (e) {
    console.warn(`chat: start note failed for ${sessionId}: ${errorReason(e)}`);
  }
  if (notes.length) out.note = notes.join("\n\n");
  try {
    const committed = await checkpoint(sessionId, label);
    if (committed) {
      out.checkpoint = (await must(work.copy, "rev-parse", "HEAD")).trim();
      let diff = await git(work.copy, "diff", "--numstat", "HEAD~1", "HEAD");
      if (diff.code !== 0) diff = await git(work.copy, "diff-tree", "--no-commit-id", "--numstat", "-r", "HEAD");
      if (diff.code === 0) {
        let files = 0;
        let additions = 0;
        let deletions = 0;
        for (const raw of diff.out.split("\n")) {
          const m = raw.replace(/\r$/, "").match(/^(\d+|-)\t(\d+|-)\t(.+)$/);
          if (!m) continue;
          files++;
          additions += m[1] === "-" ? 0 : parseInt(m[1], 10);
          deletions += m[2] === "-" ? 0 : parseInt(m[2], 10);
        }
        out.changed = { files, additions, deletions };
      }
    }
  } catch (e) {
    console.warn(`chat: checkpoint failed for ${sessionId}: ${errorReason(e)}`);
  }
  return out;
}

export function turnLabel(n: number, userBody: string): string {
  const clean = userBody
    .split("\n")
    .filter((line) => !line.startsWith("[chat:"))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  const words = clean.split(" ").filter(Boolean).slice(0, 6).join(" ");
  return words ? `turn ${n}: ${words}` : `turn ${n}`;
}

function countLines(value: unknown): number {
  if (typeof value !== "string" || !value) return 0;
  const n = value.split("\n").length;
  return value.endsWith("\n") ? n - 1 : n;
}

export function formatStepSummary(
  name: string,
  input: unknown,
  done: { state: "ok" | "failed"; summary: string; result?: string },
): string {
  const o = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  if (done.state === "failed" && !/^(bash|powershell|run|run_command|command_execution)$/i.test(name)) return done.summary;
  if (name === "Write" || name === "write_file" || name === "write_to_file") {
    const file = [o.file_path, o.path, o.Path, o.TargetFile].find((x): x is string => typeof x === "string" && !!x) ?? "";
    if (file) return typeof o.content === "string" ? `${file} +${countLines(o.content)} -0` : file;
  }
  if (name === "edit_file" && typeof o.path === "string" && Array.isArray(o.edits)) {
    const sum = (key: "old" | "new") => (o.edits as Record<string, unknown>[]).reduce((n, e) => n + countLines(e?.[key]), 0);
    return `${o.path} +${sum("new")} -${sum("old")}`;
  }
  if (name === "Edit") {
    const file = typeof o.file_path === "string" ? o.file_path : typeof o.path === "string" ? o.path : "";
    if (file) return `${file} +${countLines(o.new_string)} -${countLines(o.old_string)}`;
  }
  if (name === "Bash" || name === "PowerShell" || name === "run" || name === "run_command" || name === "command_execution") {
    const rawCmd = typeof o.command === "string" ? o.command : typeof o.CommandLine === "string" ? o.CommandLine : "";
    const cmd = rawCmd.replace(/\s+/g, " ").trim().slice(0, 120);
    const m = done.summary.match(/^exit\s+(\d+)$/i)
      ?? (done.result ?? "").match(/\bexit(?:ed with)?(?: code| status)?[:\s]+(\d+)\b/i)
      ?? done.summary.match(/\bexit\s+(\d+)\b/i);
    const code = m ? m[1] : done.state === "ok" ? "0" : "1";
    return cmd ? `${cmd} exit ${code}` : `exit ${code}`;
  }
  // What was looked at, not the first line of what was found.
  if (name === "read_file" && typeof o.path === "string") return `${o.path}${o.start || o.end ? ` lines ${o.start ?? 1} to ${o.end ?? "the end"}` : ""}`;
  if ((name === "web_search" || name === "WebSearch") && typeof o.query === "string") return `"${o.query.slice(0, 100)}"`;
  if ((name === "web_read" || name === "WebFetch") && typeof o.url === "string") return o.url.slice(0, 160);
  if (name === "list_files") return typeof o.path === "string" && o.path ? o.path : ".";
  if (name === "search" && typeof o.pattern === "string") {
    const found = (done.result ?? "").split("\n").filter((l) => /^.+?:\d+: /.test(l)).length;
    return `"${o.pattern.slice(0, 80)}"${o.path ? ` in ${o.path}` : ""}: ${found || "no"} ${found === 1 ? "match" : "matches"}`;
  }
  return done.summary;
}

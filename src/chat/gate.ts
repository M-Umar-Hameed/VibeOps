import { existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { eq } from "drizzle-orm";
import { db } from "../db/client.js";
import { projects, type ChatFreedom, type ChatQuestion, type QuestionDetail } from "../db/schema.js";
import { redactSecrets } from "../forge/redact.js";
import { commandRisk, guard } from "../relay/risk.js";
import { SECRET_FILE_RULES } from "../relay/wall.js";
import { chatKey, sandboxExists, sandboxPath } from "../forge/sandbox.js";
import { relayConfigPath } from "../relay/bootstrap-config.js";
import { ConflictError, NotFoundError, ValidationError } from "../services/errors.js";
import { getSetting } from "../services/settings.js";
import { emitEvent } from "../api/events.js";
import { allowOnce, addActGrant, hasActGrant } from "../browser/grants.js";
import { destinationOrigins, stepWords } from "../browser/validate.js";
import type { ActionStep } from "../browser/channel.js";
import * as store from "./store.js";
import { getTurnSignal, isRunning, lastAgentSentence, liveTurn, pauseTurnLimit, resumeTurnLimit } from "./live.js";

export const QUESTION_WAIT_DEFAULT_MIN = 240;
export const TIMEOUT_REFUSAL = "The owner did not answer. Stop here and report what you have.";

export async function questionWaitMs(): Promise<number> {
  const raw = await getSetting("chat.questionWaitMinutes");
  const n = raw ? Number(raw) : NaN;
  const min = Number.isFinite(n) && n > 0 ? n : QUESTION_WAIT_DEFAULT_MIN;
  return min * 60_000;
}

// capped: no answer could come (the caller's own limit ended the wait, or no chat is known): the caller's own refusal follows.
export type Decision = { kind: "allow" } | { kind: "refuse"; text: string; capped?: true };
export type QuestionAnswer = "once" | "always" | "everywhere" | "no";

type ToolKind = "read" | "edit" | "command" | "other";

const COMMAND_TOOLS = new Set(["bash", "powershell", "shell", "run_command", "exec", "terminal"]);
const EDIT_TOOLS = new Set([
  "edit", "write", "multiedit", "notebookedit",
  "write_file", "edit_file", "create_file", "delete_file", "patch", "apply_patch",
  "write_to_file", "replace_file_content", "multi_replace_file_content", "save_file",
]);
const READ_TOOLS = new Set([
  "read", "glob", "grep", "ls", "notebookread", "todowrite", "todoread", "task", "agent",
  "read_file", "list_files", "search", "todo", "view_file", "list_dir", "grep_search", "find_by_name",
]);
const PATH_KEYS = [
  "file_path", "path", "filePath", "file", "target", "notebook_path",
  "filename", "cwd", "dir", "directory", "Path", "AbsolutePath", "TargetFile", "DirectoryPath", "SearchPath",
];
// Anything that can put a second command or another target behind the first one.
export const SHELL_CHAIN = /[&|;<>`\r\n]|\$\(/;

function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else if (".+^${}()|[]\\".includes(c)) re += "\\" + c;
    else re += c;
  }
  return new RegExp(`^${re}$`, "i");
}

// Reuse wall.ts entries ("Read(**/<glob>)") so there is one secret-file list.
const SECRET_RES = SECRET_FILE_RULES.map((r) => globToRegExp(r.slice("Read(**/".length, -1)));
const SECRET_NAMES = SECRET_FILE_RULES.map((r) => r.slice("Read(**/".length, -1).replace("*", "local"));
const NON_SECRET_ENV_RE = /^\.env\.(?:example|sample|template)$/i;
const SECRET_DIR_RE = /(?:^|[\\/])(?:\.ssh|\.aws|\.gnupg|\.config[\\/]gh)(?:[\\/]|$)/i;

export function isSecretFile(filePath: string): boolean {
  const name = path.basename(filePath);
  return !!name && !NON_SECRET_ENV_RE.test(name) && SECRET_RES.some((re) => re.test(name));
}

export function commandNamesSecret(cmd: string): boolean {
  for (const w of cmd.split(/[\s"'=<>;&|()]+/)) {
    if (!w) continue;
    if (SECRET_DIR_RE.test(w)) return true;
    if (!w.startsWith("-") && isSecretFile(w)) return true;
    const name = w.split(/[\\/]/).at(-1)!;
    if (/^[^*?[-].*[*?[]/.test(name) && SECRET_NAMES.some((n) => globToRegExp(name.replace(/\[[^\]]*\]?/g, "?")).test(n))) return true;
  }
  return false;
}

export const OWN_MCP_SERVERS = new Set(["chat", "chat_find"]);

/** Server name between the first `mcp__` and the next `__`, or null. */
export function mcpServerOf(tool: string): string | null {
  const lower = tool.trim().toLowerCase();
  if (!lower.startsWith("mcp__")) return null;
  const rest = lower.slice("mcp__".length);
  const sep = rest.indexOf("__");
  if (sep <= 0) return null;
  return rest.slice(0, sep);
}

/** True only for VibeOps' own MCP tools: exact server name and no extra `__` in the tool name. */
export function isOwnMcp(tool: string): boolean {
  const lower = tool.trim().toLowerCase();
  const server = mcpServerOf(lower);
  if (!server || !OWN_MCP_SERVERS.has(server)) return false;
  const toolPart = lower.slice("mcp__".length + server.length + 2);
  return toolPart.length > 0 && !toolPart.includes("__");
}

export const isForeignMcp = (tool: string): boolean => {
  const server = mcpServerOf(tool);
  return server !== null && !OWN_MCP_SERVERS.has(server);
};

export function classifyTool(tool: string): ToolKind {
  const lower = tool.trim().toLowerCase();
  if (COMMAND_TOOLS.has(lower)) return "command";
  if (EDIT_TOOLS.has(lower)) return "edit";
  // The chat's own tools (browser, knowledge, tickets) have their own checks.
  if (READ_TOOLS.has(lower) || isOwnMcp(lower)) return "read";
  return "other";
}

function extractCommand(input: unknown): string {
  if (!input || typeof input !== "object") return "";
  const o = input as Record<string, unknown>;
  for (const k of ["command", "CommandLine", "cmd"]) {
    if (typeof o[k] === "string") return o[k];
  }
  return "";
}

function extractPaths(input: unknown): string[] {
  if (!input || typeof input !== "object") return [];
  const o = input as Record<string, unknown>;
  const out: string[] = [];
  for (const k of PATH_KEYS) {
    if (typeof o[k] === "string" && o[k]) out.push(o[k]);
  }
  if (Array.isArray(o.paths)) {
    for (const p of o.paths) if (typeof p === "string" && p) out.push(p);
  }
  return [...new Set(out)];
}

const DETAIL_CAP = 4_000;
const DETAIL_EDITS = 10;
const HEAD_LINES = 20;
const shown = (v: unknown) => redactSecrets(typeof v === "string" ? v : "").slice(0, DETAIL_CAP);

// The names of the fields differ between the programs: Claude, our own tools, others.
function questionDetail(kind: ToolKind, input: unknown, copyDir: string): QuestionDetail {
  const o = (input && typeof input === "object" ? input : {}) as Record<string, any>;
  if (kind === "command") return { kind: "command", command: shown(extractCommand(input)) };
  const file = extractPaths(input)[0];
  if (kind === "other" || !file) return { kind: "other", input: redactSecrets(JSON.stringify(input ?? {})).slice(0, DETAIL_CAP) };
  const abs = path.resolve(copyDir, file);
  const name = path.relative(copyDir, abs).split(path.sep).join("/");
  const list: any[] = Array.isArray(o.edits) ? o.edits : [o];
  const edits = list
    .map((e) => ({ old: e?.old_string ?? e?.old, new: e?.new_string ?? e?.new }))
    .filter((e) => typeof e.old === "string" && typeof e.new === "string");
  if (edits.length) {
    return {
      kind: "edit", path: name, edits: edits.slice(0, DETAIL_EDITS).map((e) => ({ old: shown(e.old), new: shown(e.new) })),
      ...(edits.length > DETAIL_EDITS ? { more: edits.length - DETAIL_EDITS } : {}),
    };
  }
  const content = typeof o.content === "string" ? o.content : typeof o.new_source === "string" ? o.new_source : "";
  return {
    kind: "write", path: name, exists: !!lstatSync(abs, { throwIfNoEntry: false }), size: Buffer.byteLength(content),
    head: shown(content.split(/\r?\n/).slice(0, HEAD_LINES).join("\n")),
  };
}

const RUN_SCRIPT_BINS = new Set(["npm", "pnpm", "yarn", "bun"]);
const ALWAYS_PREFIXES = [
  "python -m pytest",
  "npm test",
  "npx vitest",
  "npx tsc",
  "npx eslint",
  "node --test",
  "cargo test",
  "cargo check",
  "go test",
  "go vet",
  "git status",
  "git diff",
  "git log",
  "git show",
  "pytest",
  "ls",
] as const;

const GIT_READ_UNSAFE = /^(--output(=|$)|-o|-O|--ext-diff|--textconv|--no-index|-c$)/;

function gitReadUnsafe(cmd: string): boolean {
  const words = cmd.trim().split(/\s+/).filter(Boolean);
  return words[0] === "git" && words.slice(1).some((w) => GIT_READ_UNSAFE.test(w));
}

export function commandPrefix(cmd: string): string | undefined {
  if (gitReadUnsafe(cmd)) return undefined;
  const words = cmd.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return undefined;
  if (RUN_SCRIPT_BINS.has(words[0]) && words[1] === "run" && words[2]) {
    return `${words[0]} run ${words[2]}`;
  }
  const norm = words.join(" ");
  return ALWAYS_PREFIXES.find((p) => norm === p || norm.startsWith(`${p} `));
}

function cmdMatchesAlways(cmd: string, entries: string[]): boolean {
  if (gitReadUnsafe(cmd)) return false;
  const trimmed = cmd.trim();
  const norm = trimmed.split(/\s+/).filter(Boolean).join(" ");
  if (!norm) return false;
  for (const entry of entries) {
    if (entry.startsWith("=")) {
      if (entry.slice(1) === trimmed) return true;
      continue;
    }
    if (commandPrefix(entry) === entry && (norm === entry || norm.startsWith(`${entry} `))) {
      return true;
    }
  }
  return false;
}

const normCase = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);

function isInside(target: string, root: string): boolean {
  const rel = path.relative(normCase(path.resolve(root)), normCase(path.resolve(target)));
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
}

function samePath(a: string, b: string): boolean {
  return normCase(path.resolve(a)) === normCase(path.resolve(b));
}

// Outside Windows a path below a file (".git/hooks" where .git is a file) is an error and not a missing entry.
function entryAt(p: string) {
  try {
    return lstatSync(p, { throwIfNoEntry: false });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOTDIR") return undefined;
    throw e;
  }
}

// Resolves symlinks through the deepest existing ancestor so non-existent edit targets
// inside symlinked dirs are checked against their real destination. Returns null to fail closed.
function realpathDeepest(absPath: string): string | null {
  const tail: string[] = [];
  let cur = absPath;
  while (true) {
    if (entryAt(cur)) {
      try {
        const real = realpathSync.native(cur); // native: also turns a short name of Windows (GIT~1) into the real one
        return tail.length ? path.join(real, ...tail.reverse()) : real;
      } catch {
        return null;
      }
    }
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    tail.push(path.basename(cur));
    cur = parent;
  }
}

async function projectDirFor(projectId: string | null): Promise<string | null> {
  if (!projectId) return null;
  const [p] = await db.select({ repoPath: projects.repoPath }).from(projects).where(eq(projects.id, projectId)).limit(1);
  try {
    return p?.repoPath && statSync(p.repoPath).isDirectory() ? p.repoPath : null;
  } catch {
    return null;
  }
}

// The chat's own copy: the only folder it may change. It lies inside the protected VibeOps folder, so it is told apart from it.
function chatCopyDir(sessionId: string): string | null {
  const key = chatKey(sessionId);
  return sandboxExists(key) ? sandboxPath(key) : null;
}

// A model that does not know its folder invents one ("C:\\workspace\\src\\a.ts"): the answer names the file it means.
function relativeHint(rawPath: string, root: string | undefined): string {
  const parts = rawPath.split(/[\\/]+/).filter((p) => p && !p.includes(":") && p !== "." && p !== "..");
  const tails = parts.map((_, i) => parts.slice(i).join("/"));
  const meant = root && tails.find((t) => existsSync(path.join(root, t)));
  return `. Paths are relative to that folder${meant ? `: ${meant}` : ""}`;
}

export function checkPathLimits(rawPath: string, copyDir: string | null, projectDir: string | null, write: boolean, own: readonly string[] = []): string | null {
  // Reading also reaches the project itself: linked dependencies of the copy lie there.
  const roots = [copyDir, write ? null : projectDir].filter((d): d is string => !!d);
  const resolved = path.resolve(roots[0] ?? ".", rawPath);
  // Windows reads "name.", "name " and "name:stream" as other spellings of a file.
  if (process.platform === "win32" && resolved.slice(2).split("\\").some((part) => /[. ]$|:/.test(part))) {
    return `refused: ${rawPath} is no plain file name`;
  }
  const realTarget = realpathDeepest(resolved);
  const candidates = realTarget ? [resolved, realTarget] : [resolved];

  if (candidates.some(isSecretFile)) {
    return `refused: ${rawPath} is a secret file`;
  }
  // Settings and hooks in .git would run later, outside of every check.
  if (write && candidates.some((c) => c.split(/[\\/]/).some((part) => part.toLowerCase() === ".git"))) {
    return `refused: ${rawPath} belongs to git itself`;
  }
  const within = (root: string | null) => {
    const real = root && realpathDeepest(path.resolve(root));
    return !!real && !!realTarget && isInside(realTarget, real);
  };
  const ownDirs = own.filter(Boolean).map((d) => path.resolve(d));
  const inOwn = ownDirs.some((d) => isInside(resolved, d) && within(d));
  const inCopy = !!copyDir && isInside(resolved, copyDir) && within(copyDir);
  const inRoot = inOwn || (roots.some((root) => isInside(resolved, root)) && roots.some(within));

  const protectedDirs = guard().dirs.map((d) => path.resolve(d));
  const protectedFiles = [path.resolve(relayConfigPath())];
  for (const dir of protectedDirs) {
    const realDir = realpathDeepest(dir);
    if (!inCopy && !inOwn && candidates.some((c) => isInside(c, dir) || (realDir ? isInside(c, realDir) : false))) {
      return `refused: ${rawPath} is inside the protected VibeOps folder`;
    }
  }
  for (const file of protectedFiles) {
    const realFile = realpathDeepest(file);
    if (candidates.some((c) => samePath(c, file) || (realFile ? samePath(c, realFile) : false))) {
      return `refused: ${rawPath} is a protected VibeOps file`;
    }
  }

  if (!roots.length && !ownDirs.length) return "refused: this chat has no project folder";
  if (!realTarget) return `refused: ${rawPath} could not be resolved inside the project folder`;
  return inRoot ? null : `refused: ${rawPath} is outside the project folder${relativeHint(rawPath, roots[0])}`;
}

type Waiter = {
  turnId: string;
  sessionId: string;
  kind: Exclude<ToolKind, "read"> | "browser" | "own-data";
  tool: string;
  stored?: string;
  origin?: string;
  cross?: boolean; // the chat's own list will not cover this call: it leads to another origin after foreign text
  timer: NodeJS.Timeout;
  cleanupAbort: () => void;
  finish: (d: Decision) => void;
};

const waiters = new Map<string, Waiter>();

function settleWaiter(id: string, decision: Decision): boolean {
  const w = waiters.get(id);
  if (!w) return false;
  waiters.delete(id);
  clearTimeout(w.timer);
  w.cleanupAbort();
  resumeTurnLimit(w.sessionId);
  w.finish(decision);
  return true;
}

export async function closeOpenQuestions(turnId: string, status: "stopped" | "expired" = "stopped"): Promise<number> {
  const text = status === "expired" ? TIMEOUT_REFUSAL : "The turn was stopped.";
  for (const [id, w] of [...waiters.entries()]) {
    if (w.turnId === turnId) settleWaiter(id, { kind: "refuse", text });
  }
  const closed = await store.closeTurnQuestions(turnId, status);
  for (const q of closed) {
    emitEvent("chat.question", { id: q.sessionId, questionId: q.id, status });
  }
  return closed.length;
}

export async function answerQuestion(id: string, input: { answer: QuestionAnswer; text?: string }): Promise<ChatQuestion> {
  const { answer, text } = input;
  if (answer !== "once" && answer !== "always" && answer !== "everywhere" && answer !== "no") {
    throw new ValidationError("answer must be once, always, everywhere, or no");
  }
  if (text !== undefined && typeof text !== "string") {
    throw new ValidationError("text must be a string");
  }
  const q = await store.getQuestion(id);
  if (!q) throw new NotFoundError("question not found");
  if (q.status !== "open") throw new ConflictError(`this question is already ${q.status}`);
  const waiter = waiters.get(id);
  if (!waiter || (isRunning(q.sessionId) && liveTurn(q.sessionId) !== q.turnId)) {
    throw new ConflictError("this turn has ended");
  }
  const session = await store.getSession(q.sessionId);
  const browser = waiter.kind === "browser";
  if (answer === "everywhere" && !browser) throw new ConflictError("everywhere is only for a browser question");
  if (answer === "always" && waiter.kind === "other" && !isForeignMcp(waiter.tool)) throw new ConflictError("this tool is asked for every time");
  if (answer === "always" && !browser && session?.foreignRead) {
    throw new ConflictError("cannot allow always while this chat has read foreign text");
  }
  const reason = answer === "no" ? text?.trim() || undefined : undefined;
  const updated = await store.resolveQuestionRow(id, answer, reason);
  if (!updated) throw new ConflictError("this question is no longer open");
  // The permission is written before the call goes on, so its next check sees it.
  if (browser) {
    if (answer === "once" || (answer === "always" && waiter.cross)) allowOnce(q.sessionId, waiter.origin!);
    if (answer === "always") await store.addAlways(q.sessionId, { origin: waiter.origin });
    if (answer === "everywhere") await addActGrant(waiter.origin!);
  } else if (answer === "always") {
    if (waiter.kind === "edit") await store.addAlways(q.sessionId, { edit: true });
    else if (waiter.kind === "own-data") await store.addAlways(q.sessionId, { command: OWN_DATA_ALWAYS });
    else if (waiter.kind === "other" && isForeignMcp(waiter.tool)) await store.addAlways(q.sessionId, { command: `tool:${waiter.tool}` });
    else if (waiter.stored) await store.addAlways(q.sessionId, { command: waiter.stored });
  }
  const decision: Decision = answer === "no"
    ? { kind: "refuse", text: reason ?? "The owner declined." }
    : { kind: "allow" };
  settleWaiter(id, decision);
  emitEvent("chat.question", { id: q.sessionId, questionId: q.id, status: answer });
  return updated;
}

const FOREIGN_TEXT_TOOLS = new Set(["read_url_content", "search_web", "read_browser_page", "open_browser_url", "call_mcp_tool"]);

export function isForeignTextTool(tool: string): boolean {
  const lower = tool.trim().toLowerCase();
  return FOREIGN_TEXT_TOOLS.has(lower) || lower.startsWith("browser_");
}

function foreignOriginOf(tool: string, input: unknown): string {
  const urlKeys = new Set(["url", "uri", "targetorigin", "origin"]);
  const hostOf = (raw: string): string | undefined => {
    try {
      return new URL(raw.trim()).hostname || undefined;
    } catch {
      return undefined;
    }
  };
  const findHost = (v: unknown): string | undefined => {
    if (typeof v === "string") {
      const m = /https?:\/\/[^\s"'<>)\]]+/i.exec(v);
      return m ? hostOf(m[0]) : undefined;
    }
    if (Array.isArray(v)) {
      for (const item of v) {
        const hit = findHost(item);
        if (hit) return hit;
      }
      return undefined;
    }
    if (v && typeof v === "object") {
      const obj = v as Record<string, unknown>;
      for (const [k, val] of Object.entries(obj)) {
        if (urlKeys.has(k.toLowerCase()) && typeof val === "string") {
          const hit = hostOf(val);
          if (hit) return hit;
        }
      }
      for (const val of Object.values(obj)) {
        const hit = findHost(val);
        if (hit) return hit;
      }
    }
    return undefined;
  };
  return findHost(input) ?? tool;
}

export async function decide(req: {
  sessionId: string;
  turnId: string;
  tool: string;
  input: unknown;
  lifted?: readonly string[];
  own?: readonly string[];
  idle?: { afterMs: number; release(): void; reacquire(): Promise<void> };
  promptFile?: string;
  cwd?: string;
}): Promise<Decision> {
  const session = await store.getSession(req.sessionId);
  if (!session) return { kind: "refuse", text: "refused: session not found" };

  const kind = classifyTool(req.tool);
  const foreignMcp = kind === "other" && isForeignMcp(req.tool);
  const freedom: ChatFreedom = session.freedom;

  if (freedom === "read" && kind !== "read") {
    return { kind: "refuse", text: `refused: this chat is read-only; cannot run ${req.tool}` };
  }

  const projectDir = await projectDirFor(session.projectId);
  const copyDir = chatCopyDir(session.id);
  if (kind !== "read" && !copyDir) {
    return { kind: "refuse", text: projectDir ? "refused: this chat has no copy of the project yet" : "refused: this chat has no project folder" };
  }

  if (kind === "read" && req.promptFile) {
    const paths = extractPaths(req.input);
    if (paths.length === 1 && !isSecretFile(paths[0])) {
      try {
        const targetReal = normCase(realpathSync.native(path.resolve(copyDir ?? projectDir ?? ".", paths[0])));
        const promptReal = normCase(realpathSync.native(path.resolve(req.promptFile)));
        if (targetReal === promptReal) return { kind: "allow" };
      } catch {
        // fail closed: fall through to normal path checks
      }
    }
  }

  if (kind === "command") {
    const cmd = extractCommand(req.input).trim();
    if (!cmd) return { kind: "refuse", text: "refused: empty command" };
    const dialect = req.tool.trim().toLowerCase() === "powershell" ? "powershell" : "posix";
    // agy names the folder of a command in the call itself.
    const hit = commandRisk(cmd, copyDir!, req.lifted ?? [], dialect, req.own ?? [], req.cwd ?? (req.input as { Cwd?: unknown } | null)?.Cwd);
    if (hit) return { kind: "refuse", text: `refused by command firewall (${hit.id}): ${hit.reason}` };
  } else if (!foreignMcp) {
    const paths = extractPaths(req.input);
    if (kind === "edit" && !paths.length) return { kind: "refuse", text: `refused: ${req.tool} names no file` };
    for (const p of paths) {
      const refusal = checkPathLimits(p, copyDir, projectDir, kind !== "read", req.own ?? []);
      if (refusal) return { kind: "refuse", text: refusal };
    }
    if (kind === "read") return { kind: "allow" };
  }

  const cmd = kind === "command" ? extractCommand(req.input).trim() : "";
  const secret = kind === "command" && commandNamesSecret(cmd);
  const gitUnsafe = kind === "command" && gitReadUnsafe(cmd);
  const marked = !!session.foreignRead;
  const effective: ChatFreedom = marked && (freedom === "edit" || freedom === "free") ? "ask" : freedom;

  // A tool that nobody here knows is always asked for; connected MCP tools follow "free" when unmarked.
  if (effective === "free" && !secret && (kind !== "other" || foreignMcp)) return { kind: "allow" };
  if (effective === "edit" && kind === "edit") return { kind: "allow" };

  const prefix = kind === "command" && !secret && !gitUnsafe ? commandPrefix(cmd) : undefined;
  const chain = kind === "command" && SHELL_CHAIN.test(cmd);
  const stored = kind === "command" && cmd && !chain && !secret && !gitUnsafe ? (prefix ?? `=${cmd}`) : undefined;
  if (!marked && !secret && !gitUnsafe) {
    const always = session.always ?? { edit: false, commands: [] };
    if (kind === "edit" && always.edit) return { kind: "allow" };
    if (kind === "command" && !chain && cmdMatchesAlways(cmd, always.commands)) {
      return { kind: "allow" };
    }
    if (foreignMcp && always.commands.includes(`tool:${req.tool}`)) return { kind: "allow" };
  }

  const paths = extractPaths(req.input);
  const summary = kind === "command"
    ? (secret ? `Names a secret file or folder: ${cmd}` : cmd)
    : kind === "other" ? `${req.tool} ${JSON.stringify(req.input ?? {}).slice(0, 300)}`
    : `${req.tool}${paths[0] ? ` ${paths[0]}` : ""}`;
  const origins = session.foreignRead?.origins ?? [];
  const lastSentence = lastAgentSentence(req.sessionId);

  const detail = questionDetail(kind, req.input, copyDir!);
  const always = marked || secret || gitUnsafe ? undefined
    : kind === "edit" ? "all file changes"
    : kind === "command" && stored ? (prefix ? `commands that begin with ${prefix}` : cmd)
    : foreignMcp ? `this tool of ${mcpServerOf(req.tool) ?? req.tool}`
    : undefined;
  if (always) detail.always = always;

  const decision = await askAndWait({
    sessionId: req.sessionId,
    turnId: req.turnId,
    tool: req.tool,
    summary,
    detail,
    origins,
    waiter: { kind, stored },
    idle: req.idle,
    waitMs: await questionWaitMs(),
  });
  if (decision.kind === "allow" && isForeignTextTool(req.tool)) {
    await store.markForeign(req.sessionId, foreignOriginOf(req.tool, req.input));
  }
  return decision;
}

type Idle = { afterMs: number; release(): void; reacquire(): Promise<void> };

// The waiting part of every question: row, turn limit at rest, stop, time out, idle release.
async function askAndWait(req: {
  sessionId: string;
  turnId: string;
  tool: string;
  summary: string;
  detail: QuestionDetail;
  origins: string[];
  waiter: Pick<Waiter, "kind" | "stored" | "origin" | "cross">;
  idle?: Idle;
  waitMs: number;
  capped?: boolean;
}): Promise<Decision> {
  const q = await store.openQuestion({
    sessionId: req.sessionId,
    turnId: req.turnId,
    tool: req.tool,
    summary: redactSecrets(req.summary),
    detail: req.detail,
    lastSentence: lastAgentSentence(req.sessionId),
    origins: req.origins,
  });
  const wait = { turnId: req.turnId, sessionId: req.sessionId, tool: req.tool, ...req.waiter };

  pauseTurnLimit(req.sessionId);
  emitEvent("chat.question", { id: req.sessionId, questionId: q.id, status: "open" });

  let released = false;
  let idleTimer: NodeJS.Timeout | undefined;
  const decision = await new Promise<Decision>((resolve) => {
    const timer = setTimeout(() => {
      const d: Decision = req.capped ? { kind: "refuse", text: TIMEOUT_REFUSAL, capped: true } : { kind: "refuse", text: TIMEOUT_REFUSAL };
      if (!settleWaiter(q.id, d)) return;
      void store.resolveQuestionRow(q.id, "expired").then((row) => {
        if (row) emitEvent("chat.question", { id: q.sessionId, questionId: q.id, status: "expired" });
      });
    }, req.waitMs);

    if (req.idle && Number.isFinite(req.idle.afterMs) && req.idle.afterMs > 0) {
      idleTimer = setTimeout(() => {
        idleTimer = undefined;
        released = true;
        req.idle!.release();
      }, req.idle.afterMs);
    }

    const signal = getTurnSignal(req.sessionId);
    const onAbort = () => {
      if (!settleWaiter(q.id, { kind: "refuse", text: "The turn was stopped." })) return;
      void store.resolveQuestionRow(q.id, "stopped").then((row) => {
        if (row) emitEvent("chat.question", { id: q.sessionId, questionId: q.id, status: "stopped" });
      });
    };
    const cleanupAbort = () => {
      signal?.removeEventListener("abort", onAbort);
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = undefined;
      }
    };
    if (signal?.aborted) {
      waiters.set(q.id, { ...wait, timer, cleanupAbort, finish: resolve });
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    waiters.set(q.id, { ...wait, timer, cleanupAbort, finish: resolve });
  });

  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = undefined;
  }
  if (released && req.idle) {
    try {
      await req.idle.reacquire();
    } catch {
      return { kind: "refuse", text: "local model unavailable" };
    }
  }
  return decision;
}

// The hosts of a free model may keep what it reads: its reading tools ask first.
export const OWN_DATA_TOOLS = new Set(["knowledge_search", "board_tickets", "ticket_read", "forge_log", "browser_snapshot", "browser_read", "browser_wait", "browser_tabs", "browser_marks"]);
const OWN_DATA_ALWAYS = "tool:own-data";

export async function decideOwnData(req: { sessionId: string; turnId: string; tool: string; input: unknown; idle?: Idle }): Promise<Decision> {
  const session = await store.getSession(req.sessionId);
  if (!session) return { kind: "refuse", text: "refused: session not found" };
  if (session.always?.commands.includes(OWN_DATA_ALWAYS)) return { kind: "allow" };
  const input = redactSecrets(`${req.tool} ${JSON.stringify(req.input ?? {})}`.slice(0, 300));
  return askAndWait({
    sessionId: req.sessionId,
    turnId: req.turnId,
    tool: req.tool,
    summary: input,
    detail: { kind: "own-data", input, ...(session.foreignRead ? {} : { always: "notes, tickets and browser pages" }) },
    origins: session.foreignRead?.origins ?? [],
    waiter: { kind: "own-data" },
    idle: req.idle,
    waitMs: await questionWaitMs(),
  });
}

/** Asks the owner before a browser call acts on `origin` (the exact targetOrigin of the call). */
export async function decideBrowser(req: {
  sessionId: string;
  turnId: string;
  origin: string;
  steps: readonly ActionStep[];
  idle?: Idle;
  waitCapMs?: number;
}): Promise<Decision> {
  const session = await store.getSession(req.sessionId);
  if (!session) return { kind: "refuse", text: "refused: session not found", capped: true };
  if (session.freedom === "read") return { kind: "refuse", text: "refused: this chat is read-only; cannot act in the browser" };
  const waitMs = await questionWaitMs();
  const cap = req.waitCapMs !== undefined && req.waitCapMs < waitMs;
  return askAndWait({
    sessionId: req.sessionId,
    turnId: req.turnId,
    tool: "browser_act",
    summary: `Act on ${req.origin}`,
    detail: { kind: "browser", origin: req.origin, steps: stepWords(req.steps).map(redactSecrets) },
    origins: session.foreignRead?.origins ?? [],
    waiter: { kind: "browser", origin: req.origin, cross: !!session.foreignRead && crosses(req.origin, req.steps) },
    idle: req.idle,
    waitMs: cap ? req.waitCapMs! : waitMs,
    capped: cap,
  });
}

const crosses = (origin: string, steps: readonly ActionStep[]) => destinationOrigins(steps).some((o) => o !== origin.toLowerCase());

/** The only check before submitBatch. "Read only" holds for every site, also for one that is always allowed. After foreign text, the chat's own list does not cover a step to another origin. */
export async function actAllowed(sessionId: string | undefined, origin: string, steps: readonly ActionStep[]): Promise<boolean> {
  const session = sessionId ? await store.getSession(sessionId) : undefined;
  if (session?.freedom === "read") return false;
  const chatOrigins = session?.foreignRead && crosses(origin, steps) ? [] : session?.always?.origins ?? [];
  return hasActGrant(origin, chatOrigins.length ? { sessionId, chatOrigins } : { sessionId });
}

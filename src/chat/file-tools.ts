import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { killTree } from "../relay/invoke.js";
import { turnEnv } from "./agent.js";
import { newTestHome } from "../runtime/test-home.js";
import { isSecretFile, type Decision } from "./gate.js";
import type { ToolDef } from "./http-lane.js";

export type LoopTool = ToolDef & { gated: boolean };
export type TodoItem = { text: string; state: "todo" | "doing" | "done" };

export type FileToolsOpts = {
  allow: (tool: string, input: unknown) => Promise<Decision>;
  copyDir: string;
  signal?: AbortSignal;
  onTodo?: (items: TodoItem[]) => void;
  home?: string; // the test home of the turn, shared by all its commands
};

const DEFAULT_RUN_TIMEOUT_S = 180;
const MAX_RUN_TIMEOUT_S = 900;
const GIT_TIMEOUT_MS = 20_000;
const GIT_OUTPUT_CAP = 5_000_000;
const RUN_TAIL_CAP = 20_000;
const MAX_LIST_ENTRIES = 500;
const MAX_SEARCH_HITS = 200;
const LOOKS_LIKE_REGEX = /\||\\[bdsw]|\.[*+]|\[[^\]]+\]|^\^|\$$/i;
const EXIT_DRAIN_MS = 500;
const BG_ENDED_MARKER = "__VIBEOPS_BG_ENDED_7c4f2a__";
// Trap kills direct background jobs of Git Bash (via Windows PID tree when available) on shell exit.
const WIN_BASH_BG_WRAP = [
  "_vbg_end(){ _rc=$?; _p=$(jobs -p 2>/dev/null); if [ -n \"$_p\" ]; then for _j in $_p; do",
  "if [ -r \"/proc/$_j/winpid\" ]; then MSYS_NO_PATHCONV=1 taskkill.exe /PID \"$(cat /proc/$_j/winpid)\" /T /F >/dev/null 2>&1 || kill -9 \"$_j\" 2>/dev/null; else kill -9 \"$_j\" 2>/dev/null; fi;",
  `done; printf '\\n${BG_ENDED_MARKER}\\n' >&2; fi; exit $_rc; }`,
  "trap _vbg_end EXIT",
  'eval "$1"',
].join("\n");

export type ShellInfo = {
  bin: string;
  args: (command: string) => string[];
  gateTool: "bash" | "powershell";
  label: string;
};

let cachedShell: ShellInfo | null = null;

export function resolveRunShell(): ShellInfo {
  if (cachedShell) return cachedShell;
  if (process.platform === "win32") {
    try {
      const execPath = execFileSync("git", ["--exec-path"], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 5_000,
      }).trim();
      if (execPath) {
        const candidates = [
          path.resolve(execPath, "..", "..", "..", "bin", "bash.exe"),
          path.resolve(execPath, "..", "..", "..", "usr", "bin", "bash.exe"),
          path.resolve(execPath, "..", "..", "bin", "bash.exe"),
          path.resolve(execPath, "..", "..", "usr", "bin", "bash.exe"),
        ];
        const found = candidates.find((p) => existsSync(p));
        if (found) {
          cachedShell = {
            bin: found,
            args: (c) => ["-c", WIN_BASH_BG_WRAP, "_", c],
            gateTool: "bash",
            label: "bash",
          };
          return cachedShell;
        }
      }
    } catch {}
    cachedShell = {
      bin: "powershell.exe",
      args: (c) => ["-NoProfile", "-NonInteractive", "-Command", c],
      gateTool: "powershell",
      label: "powershell",
    };
    return cachedShell;
  }
  cachedShell = { bin: "sh", args: (c) => ["-c", c], gateTool: "bash", label: "sh" };
  return cachedShell;
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const toPosix = (p: string) => p.split(path.sep).join("/");

function relLabel(copyDir: string, abs: string): string {
  const rel = path.relative(copyDir, abs);
  return !rel ? "." : rel.startsWith("..") || path.isAbsolute(rel) ? abs : toPosix(rel);
}

function globToRe(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*" && glob[i + 1] === "*") {
      re += ".*";
      i++;
      if (glob[i + 1] === "/") i++;
    } else if (c === "*") {
      re += "[^/]*";
    } else if (c === "?") {
      re += "[^/]";
    } else if (".+^${}()|[]\\".includes(c)) {
      re += "\\" + c;
    } else {
      re += c;
    }
  }
  return new RegExp(`^${re}$`, "i");
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let pos = 0;
  while ((pos = haystack.indexOf(needle, pos)) !== -1) {
    count++;
    pos += needle.length;
  }
  return count;
}

function tokenSet(s: string): Set<string> {
  return new Set(s.toLowerCase().split(/[^a-z0-9_]+/).filter((t) => t.length >= 2));
}

// The one place that differs from an old text only in blank lines or in spaces at line ends: small models add and lose those.
function looseMatch(content: string, old: string): { at: number; end: number } | undefined {
  const lines = old.split("\n").map((l) => l.trimEnd()).filter(Boolean);
  if (!lines.some((l) => l.trim().length > 3)) return undefined;
  const literal = lines.map((l) => l.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const found = [...content.matchAll(new RegExp(literal.join("[ \\t]*\\n(?:[ \\t]*\\n)*"), "g"))];
  return found.length === 1 ? { at: found[0].index, end: found[0].index + found[0][0].length } : undefined;
}

// Where the old text of an edit stops to match: a small model often has all of it right but one line, and tries the same again.
function whereItStops(content: string, old: string): string {
  const file = content.split("\n");
  const want = old.split("\n");
  const longest = (line: (s: string) => string) => {
    let best = { at: 0, n: 0 };
    for (let at = 0; at < file.length; at++) {
      let n = 0;
      while (n < want.length && at + n < file.length && line(file[at + n]) === line(want[n])) n++;
      if (n > best.n) best = { at, n };
    }
    return best;
  };
  const loose = longest((s) => s.trim());
  if (loose.n === want.length) return ` Only the spaces differ: copy lines ${loose.at + 1} to ${loose.at + loose.n} exactly.`;
  const { at, n } = longest((s) => s);
  if (!want.slice(0, n).some((s) => s.trim().length > 3)) return "";
  const quote = (s: string | undefined) => (s === undefined ? "nothing more" : JSON.stringify(s.slice(0, 120)));
  return ` Lines 1 to ${n} of your old text are lines ${at + 1} to ${at + n} of the file, but its line ${n + 1} is ${quote(want[n])} and the file has ${quote(file[at + n])} there.`;
}

function nearestLines(content: string, needle: string, windowSize = 5): string {
  const lines = content.split(/\r?\n/);
  if (!lines.length) return "(empty file)";
  if (lines.length <= windowSize) {
    return lines.map((l, i) => `${i + 1}\t${l}`).join("\n");
  }
  const targetTokens = tokenSet(needle);
  const needleNorm = needle.trim().toLowerCase();
  const needleLines = needle.split(/\r?\n/).map((l) => l.trim().toLowerCase()).filter(Boolean);
  let bestStart = 0;
  let bestScore = -1;
  for (let i = 0; i <= lines.length - windowSize; i++) {
    const slice = lines.slice(i, i + windowSize);
    const joined = slice.join("\n").toLowerCase();
    let score = 0;
    for (const t of targetTokens) {
      if (joined.includes(t)) score += 2;
    }
    for (const nl of needleLines) {
      if (nl && slice.some((l) => l.trim().toLowerCase() === nl)) score += 5;
      else if (nl.length >= 4 && joined.includes(nl)) score += 3;
    }
    if (needleNorm.length >= 3 && joined.includes(needleNorm.slice(0, 12))) score += 2;
    if (score > bestScore) {
      bestScore = score;
      bestStart = i;
    }
  }
  return lines
    .slice(bestStart, bestStart + windowSize)
    .map((l, idx) => `${bestStart + idx + 1}\t${l}`)
    .join("\n");
}

export function runGit(
  cwd: string,
  args: string[],
  signal?: AbortSignal,
): Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean; stopped: boolean }> {
  if (signal?.aborted) {
    return Promise.resolve({ code: null, stdout: "", stderr: "", timedOut: false, stopped: true });
  }
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn("git", args, {
        cwd,
        detached: process.platform !== "win32",
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (e) {
      resolve({ code: 1, stdout: "", stderr: (e as Error).message, timedOut: false, stopped: false });
      return;
    }
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let stopped = false;
    let settled = false;
    let exitCode: number | null = null;
    let exitTimer: NodeJS.Timeout | undefined;

    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (exitTimer) clearTimeout(exitTimer);
      signal?.removeEventListener("abort", onAbort);
      resolve({ code: exitCode ?? child.exitCode, stdout, stderr, timedOut, stopped });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      void killProcessTree(child).then(done);
    }, GIT_TIMEOUT_MS);
    const onAbort = () => {
      stopped = true;
      void killProcessTree(child).then(done);
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < GIT_OUTPUT_CAP) stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 10_000) stderr += chunk.toString("utf8");
    });
    child.on("error", (e) => {
      stderr += `\n${e.message}`;
      done();
    });
    child.on("exit", (code) => {
      exitCode = code;
      exitTimer = setTimeout(done, EXIT_DRAIN_MS);
      exitTimer.unref();
    });
    child.on("close", (code) => {
      exitCode = code;
      done();
    });
  });
}

export type GitGrepHit = { file: string; line: number; text: string };
export type GitGrepResult =
  | { kind: "stopped" }
  | { kind: "timeout" }
  | { kind: "none" }
  | { kind: "error"; stderr: string }
  | { kind: "ok"; hits: GitGrepHit[] };

export async function gitGrep(
  cwd: string,
  opts: { pattern: string; regex: boolean; target: string },
  signal?: AbortSignal,
): Promise<GitGrepResult> {
  const gitArgs = [
    "-c", "core.quotepath=false",
    "grep", "-n", "-I", "--untracked",
    !opts.regex ? "-F" : /\\d|\(\?/.test(opts.pattern) ? "-P" : "-E",
    "-e", opts.pattern,
    "--", opts.target,
  ];
  const res = await runGit(cwd, gitArgs, signal);
  if (res.stopped) return { kind: "stopped" };
  if (res.timedOut) return { kind: "timeout" };
  if (res.code === 1) return { kind: "none" };
  if (res.code !== 0) return { kind: "error", stderr: res.stderr.trim() };

  const hits: GitGrepHit[] = [];
  for (const rawLine of res.stdout.split(/\r?\n/)) {
    if (!rawLine) continue;
    const m = rawLine.match(/^(.+?):(\d+):(.*)$/);
    if (!m) continue;
    hits.push({ file: m[1], line: Number(m[2]), text: m[3] });
  }
  return { kind: "ok", hits };
}

export function formatTodo(items: TodoItem[]): string {
  if (!items.length) return "(empty todo list)";
  return items
    .map((it) => `${it.state === "done" ? "[x]" : it.state === "doing" ? "[~]" : "[ ]"} ${it.text}`)
    .join("\n");
}

export async function killProcessTree(child: ChildProcess): Promise<boolean> {
  if (!child.pid) return false;
  let killedGroup = false;
  // On POSIX, spawn uses detached:true so -pid kills the whole process group (incl. shell children).
  if (process.platform !== "win32") {
    try {
      process.kill(-child.pid, 0);
      killedGroup = true;
      process.kill(-child.pid, "SIGKILL");
    } catch {}
  }
  await killTree(child);
  return killedGroup;
}

// Small models write "/src/a.ts" for a file of the project. It counts as one when the project has the first folder of that path and the drive has nothing there.
function inProject(root: string, p: string): string {
  const rel = /^[\\/][^\\/]/.test(p) ? p.slice(1) : "";
  return rel && !existsSync(p) && existsSync(path.join(root, rel.split(/[\\/]/)[0])) ? rel : p;
}

export function buildFileTools(opts: FileToolsOpts): LoopTool[] {
  const { allow, copyDir, signal, onTodo } = opts;
  const home = opts.home ?? newTestHome();
  const shell = resolveRunShell();

  const readFile: LoopTool = {
    name: "read_file",
    description: "Read file lines.",
    gated: false,
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        start: { type: "integer" },
        end: { type: "integer" },
      },
      required: ["path"],
    },
    async run(args) {
      if (!isObj(args) || typeof args.path !== "string" || !args.path.trim()) {
        return "read_file needs {path, start?, end?}";
      }
      const abs = path.resolve(copyDir, args.path);
      const d = await allow("read_file", { path: abs });
      if (d.kind === "refuse") return d.text;
      if (!existsSync(abs)) return `read_file: file not found: ${args.path}`;
      const st = statSync(abs);
      if (!st.isFile()) return `read_file: not a file: ${args.path}`;
      const lines = readFileSync(abs, "utf8").split(/\r?\n/);
      const start = typeof args.start === "number" && Number.isFinite(args.start) ? Math.max(1, Math.floor(args.start)) : 1;
      const end = typeof args.end === "number" && Number.isFinite(args.end) ? Math.min(lines.length, Math.floor(args.end)) : lines.length;
      if (start > lines.length) return `read_file: start line ${start} is past end of file (${lines.length} lines)`;
      if (end < start) return `read_file: end line ${end} is before start line ${start}`;
      return lines
        .slice(start - 1, end)
        .map((line, i) => `${start + i}\t${line}`)
        .join("\n");
    },
  };

  const listFiles: LoopTool = {
    name: "list_files",
    description: "List directory entries.",
    gated: false,
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        depth: { type: "integer" },
      },
    },
    async run(args) {
      if (args !== undefined && args !== null && !isObj(args)) {
        return "list_files needs {path?, depth?}";
      }
      const a = isObj(args) ? args : {};
      const target = typeof a.path === "string" && a.path.trim() ? a.path : ".";
      const depth = typeof a.depth === "number" && Number.isFinite(a.depth) ? Math.min(10, Math.max(1, Math.floor(a.depth))) : 3;
      const abs = path.resolve(copyDir, target);
      const d = await allow("list_files", { path: abs });
      if (d.kind === "refuse") return d.text;
      if (!existsSync(abs)) return `list_files: directory not found: ${target}`;
      if (!statSync(abs).isDirectory()) return `list_files: not a directory: ${target}`;
      const rel = path.relative(copyDir, abs);
      const outside = rel.startsWith("..") || path.isAbsolute(rel);
      const gitCwd = outside ? abs : copyDir;
      const relTarget = outside || !rel ? "." : toPosix(rel);
      const gitArgs = ["-c", "core.quotepath=false", "ls-files", "--cached", "--others", "--exclude-standard", "--", relTarget];
      const res = await runGit(gitCwd, gitArgs, signal);
      if (res.stopped) return "[stopped]";
      if (res.timedOut) return `[timed out after ${GIT_TIMEOUT_MS / 1000}s]`;
      if (res.code !== 0) return `list_files: ${res.stderr.trim() || "git ls-files failed"}`;

      const seen = new Set<string>();
      const prefix = relTarget === "." ? "" : `${relTarget}/`;
      for (const raw of res.stdout.split(/\r?\n/)) {
        const f = raw.trim();
        if (!f) continue;
        const inner = prefix && f.startsWith(prefix) ? f.slice(prefix.length) : f;
        const parts = inner.split("/").filter(Boolean);
        if (!parts.length) continue;
        for (let i = 0; i < Math.min(parts.length - 1, depth); i++) {
          seen.add(`${prefix}${parts.slice(0, i + 1).join("/")}/`);
        }
        if (parts.length <= depth) {
          seen.add(`${prefix}${parts.join("/")}`);
        }
      }
      const sorted = [...seen].sort((x, y) => x.localeCompare(y));
      if (!sorted.length) return "(empty directory)";
      const capped = sorted.length > MAX_LIST_ENTRIES;
      const entries = capped ? sorted.slice(0, MAX_LIST_ENTRIES) : sorted;
      return capped ? `${entries.join("\n")}\n[stopped at ${MAX_LIST_ENTRIES} entries]` : entries.join("\n");
    },
  };

  const search: LoopTool = {
    name: "search",
    description: "Search files for a text, or with regex: true for a regular expression (a|b, \\bword\\b).",
    gated: false,
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string" },
        path: { type: "string" },
        glob: { type: "string" },
        regex: { type: "boolean" },
      },
      required: ["pattern"],
    },
    async run(args) {
      if (!isObj(args) || typeof args.pattern !== "string" || !args.pattern) {
        return "search needs {pattern, path?, glob?, regex?}";
      }
      const target = typeof args.path === "string" && args.path.trim() ? args.path : ".";
      const abs = path.resolve(copyDir, target);
      const d = await allow("search", { path: abs });
      if (d.kind === "refuse") return d.text;
      if (!existsSync(abs)) return `search: path not found: ${target}`;

      const st = statSync(abs);
      const rel = path.relative(copyDir, abs);
      const outside = rel.startsWith("..") || path.isAbsolute(rel);
      const gitCwd = outside ? (st.isDirectory() ? abs : path.dirname(abs)) : copyDir;
      const relTarget = outside ? (st.isDirectory() ? "." : path.basename(abs)) : (!rel ? "." : toPosix(rel));

      const find = (regex: boolean) => gitGrep(gitCwd, { pattern: args.pattern as string, regex, target: relTarget }, signal);
      let res = await find(args.regex === true);
      let note = "";
      // Models write "a|b" and forget the flag; "no matches" would be taken for a fact about the project.
      if (res.kind === "none" && args.regex !== true && LOOKS_LIKE_REGEX.test(args.pattern)) {
        const again = await find(true);
        if (again.kind === "ok") { res = again; note = "[read as a regular expression]\n"; }
      }
      if (res.kind === "stopped") return "[stopped]";
      if (res.kind === "timeout") return `[timed out after ${GIT_TIMEOUT_MS / 1000}s]`;
      if (res.kind === "none") return "no matches";
      if (res.kind === "error") return `search: ${res.stderr || "git grep failed"}`;

      const globRe = typeof args.glob === "string" && args.glob.trim() ? globToRe(args.glob.trim()) : undefined;
      const hits: string[] = [];
      for (const h of res.hits) {
        if (isSecretFile(h.file)) continue;
        if (globRe && !globRe.test(h.file) && !globRe.test(path.posix.basename(h.file))) continue;
        hits.push(`${h.file}:${h.line}: ${h.text}`);
        if (hits.length >= MAX_SEARCH_HITS) break;
      }
      if (!hits.length) return "no matches";
      return note + (hits.length >= MAX_SEARCH_HITS ? `${hits.join("\n")}\n[stopped at ${MAX_SEARCH_HITS} matches]` : hits.join("\n"));
    },
  };

  const editFile: LoopTool = {
    name: "edit_file",
    description: "Replace exact text in a file.",
    gated: true,
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        edits: {
          type: "array",
          items: {
            type: "object",
            properties: {
              old: { type: "string" },
              new: { type: "string" },
              all: { type: "boolean" },
            },
            required: ["old", "new"],
          },
        },
      },
      required: ["path", "edits"],
    },
    async run(args) {
      if (!isObj(args) || typeof args.path !== "string" || !args.path.trim() || !Array.isArray(args.edits) || !args.edits.length) {
        return "edit_file needs {path, edits:[{old,new}]}";
      }
      const edits: { old: string; new: string; all?: boolean }[] = [];
      for (const e of args.edits) {
        if (!isObj(e) || typeof e.old !== "string" || !e.old || typeof e.new !== "string") {
          return "edit_file needs {path, edits:[{old,new}]}";
        }
        edits.push({ old: e.old, new: e.new, all: e.all === true });
      }
      const abs = path.resolve(copyDir, args.path);
      const d = await allow("edit_file", { path: abs, edits });
      if (d.kind === "refuse") return d.text;
      if (!existsSync(abs) || !statSync(abs).isFile()) {
        return `edit_file: file not found: ${args.path}; use write_file to create it`;
      }
      const rel = relLabel(copyDir, abs);
      const raw = readFileSync(abs, "utf8");
      const crlf = raw.includes("\r\n");
      let content = crlf ? raw.replace(/\r\n/g, "\n") : raw;
      for (let i = 0; i < edits.length; i++) {
        const edit = edits[i];
        const oldText = crlf ? edit.old.replace(/\r\n/g, "\n") : edit.old;
        const newText = crlf ? edit.new.replace(/\r\n/g, "\n") : edit.new;
        const count = countOccurrences(content, oldText);
        const near = count === 0 ? looseMatch(content, oldText) : undefined;
        if (near) {
          let text = newText;
          if (oldText.startsWith("\n")) text = text.replace(/^\n+/, "");
          if (oldText.endsWith("\n")) text = text.replace(/\n+$/, "");
          const rest = content.slice(near.end);
          content = content.slice(0, near.at) + text + (text ? rest : rest.replace(/^[ \t]*\n/, ""));
          continue;
        }
        if (count === 0) {
          return `edit_file: text not found for edit ${i + 1} in ${rel}, nothing was written.${whereItStops(content, oldText)} Nearest lines:\n${nearestLines(content, oldText)}`;
        }
        if (count > 1 && !edit.all) {
          return `edit_file: edit ${i + 1} matched ${count} times in ${rel}; add more context or set all:true`;
        }
        content = edit.all ? content.split(oldText).join(newText) : (() => {
          const at = content.indexOf(oldText);
          return content.slice(0, at) + newText + content.slice(at + oldText.length);
        })();
      }
      writeFileSync(abs, crlf ? content.replace(/\n/g, "\r\n") : content, "utf8");
      return `edited ${rel} (${edits.length} edit${edits.length === 1 ? "" : "s"})`;
    },
  };

  const writeFile: LoopTool = {
    name: "write_file",
    description: "Create or overwrite a file.",
    gated: true,
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        content: { type: "string" },
      },
      required: ["path", "content"],
    },
    async run(args) {
      if (!isObj(args) || typeof args.path !== "string" || !args.path.trim() || typeof args.content !== "string") {
        return "write_file needs {path, content}";
      }
      const abs = path.resolve(copyDir, args.path);
      const d = await allow("write_file", { path: abs, content: args.content });
      if (d.kind === "refuse") return d.text;
      mkdirSync(path.dirname(abs), { recursive: true });
      writeFileSync(abs, args.content, "utf8");
      return `wrote ${relLabel(copyDir, abs)} (${Buffer.byteLength(args.content, "utf8")} bytes)`;
    },
  };

  const run: LoopTool = {
    name: "run",
    description: `Run a ${shell.label} command.`,
    gated: true,
    parameters: {
      type: "object",
      properties: {
        command: { type: "string" },
        timeout_s: { type: "integer" },
      },
      required: ["command"],
    },
    async run(args) {
      if (!isObj(args) || typeof args.command !== "string" || !args.command.trim()) {
        return "run needs {command, timeout_s?}";
      }
      const command = args.command;
      const d = await allow(shell.gateTool, { command });
      if (d.kind === "refuse") return d.text;

      const timeoutS = typeof args.timeout_s === "number" && Number.isFinite(args.timeout_s)
        ? Math.min(MAX_RUN_TIMEOUT_S, Math.max(1, Math.floor(args.timeout_s)))
        : DEFAULT_RUN_TIMEOUT_S;

      if (signal?.aborted) return "[stopped]";

      let child: ChildProcess;
      try {
        const env = turnEnv(copyDir, false, home);
        if (env.VIBEOPS_OWN_TMP) mkdirSync(env.VIBEOPS_OWN_TMP, { recursive: true });
        child = spawn(shell.bin, shell.args(command), {
          cwd: copyDir,
          env,
          detached: process.platform !== "win32",
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (e) {
        return `run: failed to start: ${(e as Error).message}`;
      }

      let output = "";
      let timedOut = false;
      let stopped = false;
      let killedBackground = false;
      let settled = false;
      let exitTimer: NodeJS.Timeout | undefined;
      let exitCode: number | null = null;
      const push = (chunk: Buffer) => {
        output = (output + chunk.toString("utf8")).slice(-RUN_TAIL_CAP);
      };

      const finish = await new Promise<{ exitCode: number | null; timedOut: boolean; stopped: boolean }>((resolve) => {
        const done = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (exitTimer) clearTimeout(exitTimer);
          signal?.removeEventListener("abort", onAbort);
          resolve({ exitCode: exitCode ?? child.exitCode, timedOut, stopped });
        };

        const timer = setTimeout(() => {
          timedOut = true;
          void killProcessTree(child).then(done);
        }, timeoutS * 1000);

        const onAbort = () => {
          stopped = true;
          void killProcessTree(child).then(done);
        };
        signal?.addEventListener("abort", onAbort, { once: true });

        child.stdout?.on("data", push);
        child.stderr?.on("data", push);
        child.on("error", (e) => {
          output = (output + `\n${e.message}`).slice(-RUN_TAIL_CAP);
          done();
        });
        child.on("exit", (code) => {
          exitCode = code;
          exitTimer = setTimeout(done, EXIT_DRAIN_MS);
          exitTimer.unref();
        });
        child.on("close", (code) => {
          exitCode = code;
          done();
        });
      }).finally(async () => {
        if (await killProcessTree(child)) killedBackground = true;
      });

      if (output.includes(BG_ENDED_MARKER)) {
        killedBackground = true;
        output = output.replace(new RegExp(`\\r?\\n?${BG_ENDED_MARKER}\\r?\\n?`, "g"), "\n").trimEnd();
      }

      const status = finish.stopped
        ? "[stopped]"
        : finish.timedOut
          ? `[timed out after ${timeoutS}s]`
          : killedBackground
            ? `[exit ${finish.exitCode ?? -1}; background process ended]`
            : `[exit ${finish.exitCode ?? -1}]`;
      return output ? `${output}\n${status}` : status;
    },
  };

  const todo: LoopTool = {
    name: "todo",
    description: "Update the step list.",
    gated: false,
    parameters: {
      type: "object",
      properties: {
        items: {
          type: "array",
          items: {
            type: "object",
            properties: {
              text: { type: "string" },
              state: { type: "string", enum: ["todo", "doing", "done"] },
            },
            required: ["text", "state"],
          },
        },
      },
      required: ["items"],
    },
    async run(args) {
      if (!isObj(args) || !Array.isArray(args.items)) {
        return 'todo needs {items:[{text, state:"todo"|"doing"|"done"}]}';
      }
      const items: TodoItem[] = [];
      for (const it of args.items) {
        if (!isObj(it) || typeof it.text !== "string" || !it.text.trim() || (it.state !== "todo" && it.state !== "doing" && it.state !== "done")) {
          return 'todo needs {items:[{text, state:"todo"|"doing"|"done"}]}';
        }
        items.push({ text: it.text.trim(), state: it.state });
      }
      onTodo?.(items);
      return formatTodo(items);
    },
  };

  const withPath = [readFile, listFiles, search, editFile, writeFile].map((t): LoopTool => ({
    ...t,
    run: (args) => t.run(isObj(args) && typeof args.path === "string" ? { ...args, path: inProject(copyDir, args.path) } : args),
  }));
  return [...withPath, run, todo];
}

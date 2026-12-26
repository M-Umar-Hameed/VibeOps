import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { killTree } from "../relay/invoke.js";
import { decide } from "./gate.js";
import type { ToolDef } from "./http-lane.js";

export type LoopTool = ToolDef & { gated: boolean };
export type TodoItem = { text: string; state: "todo" | "doing" | "done" };

export type FileToolsOpts = {
  sessionId: string;
  turnId: string;
  copyDir: string;
  signal?: AbortSignal;
  lifted?: readonly string[];
  onTodo?: (items: TodoItem[]) => void;
};

const SKIP_DIRS = new Set([".git", "node_modules"]);
const DEFAULT_RUN_TIMEOUT_S = 180;
const MAX_RUN_TIMEOUT_S = 900;
const RUN_TAIL_CAP = 20_000;
const MAX_LIST_ENTRIES = 500;
const MAX_SEARCH_HITS = 200;
const MAX_SEARCH_BYTES = 1_000_000;
const EXIT_DRAIN_MS = 500;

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

function walkFiles(root: string, copyDir: string, maxDepth: number, includeDirs: boolean): { entries: string[]; capped: boolean } {
  const entries: string[] = [];
  let capped = false;
  const limit = includeDirs ? MAX_LIST_ENTRIES : 10_000;

  const visit = (dir: string, depth: number) => {
    if (capped) return;
    let items;
    try {
      items = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    items.sort((a, b) => a.name.localeCompare(b.name));
    for (const item of items) {
      if (capped) return;
      if (item.isDirectory() && SKIP_DIRS.has(item.name)) continue;
      const full = path.join(dir, item.name);
      const rel = relLabel(copyDir, full);
      if (item.isDirectory()) {
        if (includeDirs) {
          entries.push(`${rel}/`);
          if (entries.length >= limit) { capped = true; return; }
        }
        if (depth < maxDepth) visit(full, depth + 1);
      } else if (item.isFile()) {
        entries.push(rel);
        if (entries.length >= limit) { capped = true; return; }
      }
    }
  };

  visit(root, 1);
  return { entries, capped };
}

export function formatTodo(items: TodoItem[]): string {
  if (!items.length) return "(empty todo list)";
  return items
    .map((it) => `${it.state === "done" ? "[x]" : it.state === "doing" ? "[~]" : "[ ]"} ${it.text}`)
    .join("\n");
}

async function killProcessTree(child: ChildProcess): Promise<void> {
  if (!child.pid) return;
  if (child.exitCode !== null || child.signalCode !== null) return;
  // On POSIX, spawn uses detached:true so -pid kills the whole process group (incl. shell children).
  if (process.platform !== "win32") {
    try { process.kill(-child.pid, "SIGKILL"); } catch {}
  }
  await killTree(child);
}

export function buildFileTools(opts: FileToolsOpts): LoopTool[] {
  const { sessionId, turnId, copyDir, signal, lifted, onTodo } = opts;
  const allow = (tool: string, input: unknown) => decide({ sessionId, turnId, tool, input, lifted });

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
      const { entries, capped } = walkFiles(abs, copyDir, depth, true);
      if (!entries.length) return "(empty directory)";
      return capped ? `${entries.join("\n")}\n[stopped at ${MAX_LIST_ENTRIES} entries]` : entries.join("\n");
    },
  };

  const search: LoopTool = {
    name: "search",
    description: "Search text or regex in files.",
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

      let re: RegExp | undefined;
      if (args.regex === true) {
        try {
          re = new RegExp(args.pattern);
        } catch (e) {
          return `search: invalid regex "${args.pattern}": ${(e as Error).message}`;
        }
      }
      const globRe = typeof args.glob === "string" && args.glob.trim() ? globToRe(args.glob.trim()) : undefined;
      const st = statSync(abs);
      const candidates = st.isFile() ? [relLabel(copyDir, abs)] : walkFiles(abs, copyDir, 20, false).entries;
      const hits: string[] = [];

      for (const rel of candidates) {
        if (hits.length >= MAX_SEARCH_HITS) break;
        if (globRe && !globRe.test(rel) && !globRe.test(path.posix.basename(rel))) continue;
        const full = path.resolve(copyDir, rel);
        let fst;
        try { fst = statSync(full); } catch { continue; }
        if (!fst.isFile() || fst.size > MAX_SEARCH_BYTES) continue;
        let buf: Buffer;
        try { buf = readFileSync(full); } catch { continue; }
        if (buf.subarray(0, 512).includes(0)) continue;
        const lines = buf.toString("utf8").split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i];
          if (re ? re.test(line) : line.includes(args.pattern)) {
            hits.push(`${rel}:${i + 1}: ${line}`);
            if (hits.length >= MAX_SEARCH_HITS) break;
          }
        }
      }
      if (!hits.length) return "no matches";
      return hits.length >= MAX_SEARCH_HITS ? `${hits.join("\n")}\n[stopped at ${MAX_SEARCH_HITS} matches]` : hits.join("\n");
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
      const d = await allow("edit_file", { path: abs });
      if (d.kind === "refuse") return d.text;
      if (!existsSync(abs) || !statSync(abs).isFile()) {
        return `edit_file: file not found: ${args.path}; use write_file to create it`;
      }
      const rel = relLabel(copyDir, abs);
      let content = readFileSync(abs, "utf8");
      for (let i = 0; i < edits.length; i++) {
        const edit = edits[i];
        const count = countOccurrences(content, edit.old);
        if (count === 0) {
          return `edit_file: text not found for edit ${i + 1} in ${rel}. Nearest lines:\n${nearestLines(content, edit.old)}`;
        }
        if (count > 1 && !edit.all) {
          return `edit_file: edit ${i + 1} matched ${count} times in ${rel}; add more context or set all:true`;
        }
        content = edit.all ? content.split(edit.old).join(edit.new) : (() => {
          const at = content.indexOf(edit.old);
          return content.slice(0, at) + edit.new + content.slice(at + edit.old.length);
        })();
      }
      writeFileSync(abs, content, "utf8");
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
      const d = await allow("write_file", { path: abs });
      if (d.kind === "refuse") return d.text;
      mkdirSync(path.dirname(abs), { recursive: true });
      writeFileSync(abs, args.content, "utf8");
      return `wrote ${relLabel(copyDir, abs)} (${Buffer.byteLength(args.content, "utf8")} bytes)`;
    },
  };

  const run: LoopTool = {
    name: "run",
    description: "Run a shell command.",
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
      const d = await allow("bash", { command });
      if (d.kind === "refuse") return d.text;

      const timeoutS = typeof args.timeout_s === "number" && Number.isFinite(args.timeout_s)
        ? Math.min(MAX_RUN_TIMEOUT_S, Math.max(1, Math.floor(args.timeout_s)))
        : DEFAULT_RUN_TIMEOUT_S;

      if (signal?.aborted) return "[stopped]";

      let child: ChildProcess;
      try {
        child = process.platform === "win32"
          ? spawn(command, { cwd: copyDir, shell: true, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] })
          : spawn(command, { cwd: copyDir, shell: true, detached: true, stdio: ["ignore", "pipe", "pipe"] });
      } catch (e) {
        return `run: failed to start: ${(e as Error).message}`;
      }

      let output = "";
      let timedOut = false;
      let stopped = false;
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
        await killProcessTree(child);
      });

      const status = finish.stopped
        ? "[stopped]"
        : finish.timedOut
          ? `[timed out after ${timeoutS}s]`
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

  return [readFile, listFiles, search, editFile, writeFile, run, todo];
}

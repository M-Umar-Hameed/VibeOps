import { closeSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";

// Claude Code's folder name under projects/ for a working folder.
export function claudeProjectDirName(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/g, "-");
}

const READ_CAP = 2 * 1024 * 1024;
// A search is told by what it looks for, not by where.
const TARGET_KEYS = ["file_path", "notebook_path", "pattern", "path", "command", "url", "query", "description", "prompt"];
const PATH_KEYS = ["file_path", "notebook_path", "path"];
const TOKEN_KEYS = ["input_tokens", "output_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"];

const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);

function jsonlNames(dir: string): string[] {
  try { return readdirSync(dir).filter((name) => name.endsWith(".jsonl")); } catch { return []; }
}

function target(input: Record<string, unknown>, cwd: string): string {
  const key = TARGET_KEYS.find((k) => typeof input[k] === "string" && input[k] !== "");
  if (!key) return "";
  let t = input[key] as string;
  if (PATH_KEYS.includes(key) && isAbsolute(t)) {
    const rel = relative(cwd, t);
    if (rel && rel.split(sep)[0] !== ".." && !isAbsolute(rel)) t = rel.split(sep).join("/");
  }
  const lines = t.split(/\r?\n/);
  const first = lines[0].slice(0, 160);
  return lines.length > 1 || lines[0].length > 160 ? first + "..." : first;
}

function flat(s: string): string {
  const t = s.replace(/\r?\n/g, " ").trim();
  return t.length > 300 ? t.slice(0, 300) + "..." : t;
}

// Follows the Claude Code session files of one project folder while the program runs. Steps go to onLine;
// the last text of the run is held back and dropped, because the program prints it as its answer.
export function followSession(opts: { dir: string; cwd: string; onLine: (line: string) => void; pollMs?: number }): { stop(): { tokens: number } | undefined } {
  const files = new Map<string, { pos: number; carry: Buffer }>();
  for (const name of jsonlNames(opts.dir)) {
    try { files.set(name, { pos: statSync(join(opts.dir, name)).size, carry: Buffer.alloc(0) }); } catch { /* gone already */ }
  }
  const usage = new Map<unknown, number>();
  let pending: string | undefined;
  let done = false;

  const emit = (line: string) => opts.onLine(line);
  const flush = () => {
    if (pending !== undefined) { emit(pending); pending = undefined; }
  };

  const handle = (o: any) => {
    const m = o?.message;
    if (!m || typeof m !== "object") return;
    if (m.usage && typeof m.usage === "object") {
      usage.set(typeof m.id === "string" ? m.id : o, TOKEN_KEYS.reduce((a, k) => a + n(m.usage[k]), 0));
    }
    if (o.type !== "assistant" || !Array.isArray(m.content)) return;
    const helper = o.isSidechain === true;
    for (const part of m.content) {
      if (part?.type === "tool_use") {
        flush();
        const input = part.input && typeof part.input === "object" ? part.input : {};
        const name = String(part.name).replace(/^mcp__.*?__/, "");
        const t = target(input, opts.cwd);
        emit(`${helper ? "  " : ""}> ${name}${t ? " " + t : ""}`);
      } else if (part?.type === "text" && !helper && typeof part.text === "string") {
        const t = flat(part.text);
        if (t) { flush(); pending = t; }
      }
    }
  };

  const parseLine = (line: string) => {
    try { handle(JSON.parse(line)); } catch { /* a broken line is skipped */ }
  };

  // One read per file of at most READ_CAP bytes; true when any bytes were read.
  const readRound = (): boolean => {
    let moved = false;
    for (const name of jsonlNames(opts.dir)) {
      const path = join(opts.dir, name);
      let st = files.get(name);
      if (!st) files.set(name, st = { pos: 0, carry: Buffer.alloc(0) });
      let chunk: Buffer;
      try {
        const size = statSync(path).size;
        if (size <= st.pos) continue;
        chunk = Buffer.alloc(Math.min(size - st.pos, READ_CAP));
        const fd = openSync(path, "r");
        let got: number;
        try { got = readSync(fd, chunk, 0, chunk.length, st.pos); } finally { closeSync(fd); }
        chunk = chunk.subarray(0, got);
        st.pos += got;
        if (got > 0) moved = true;
      } catch { continue; }
      const buf = Buffer.concat([st.carry, chunk]);
      const cut = buf.lastIndexOf(0x0a);
      st.carry = buf.subarray(cut + 1);
      if (cut < 0) continue;
      for (const line of buf.subarray(0, cut).toString("utf8").split("\n")) {
        if (line.trim()) parseLine(line);
      }
    }
    return moved;
  };

  const timer = setInterval(() => readRound(), opts.pollMs ?? 1000);
  timer.unref();

  return {
    stop() {
      if (!done) {
        done = true;
        clearInterval(timer);
        let more = true;
        while (more) more = readRound();
      }
      if (usage.size === 0) return undefined;
      let tokens = 0;
      for (const v of usage.values()) tokens += v;
      return { tokens };
    },
  };
}

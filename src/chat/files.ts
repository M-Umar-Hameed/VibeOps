import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import path from "node:path";
import * as store from "./store.js";
import { checkPathLimits, isSecretFile } from "./gate.js";
import { gitGrep, runGit } from "./file-tools.js";
import {
  chatKey,
  git,
  sandboxActivity,
  sandboxBaseCommit,
  sandboxExists,
  sandboxPath,
} from "../forge/sandbox.js";
import { projectWorkdir } from "../services/projects.js";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "../services/errors.js";

const MAX_TREE_FILES = 20_000;
const MAX_CONTENT_BYTES = 1_048_576;
const BINARY_PROBE_BYTES = 8_000;
const MAX_SEARCH_HITS = 200;
const MAX_SEARCH_LINE = 400;

export class SearchTimeoutError extends Error {}

type RootCtx =
  | { root: "copy"; dir: string; workdir: string; key: string }
  | { root: "project"; dir: string };

async function resolveRoot(sessionId: string): Promise<RootCtx> {
  const session = await store.getSession(sessionId);
  if (!session) throw new NotFoundError("session not found");
  if (!session.projectId) throw new ConflictError("this chat has no project folder");
  const workdir = await projectWorkdir(session.projectId);
  if (!workdir) throw new ConflictError("this chat has no project folder");
  const key = chatKey(session.id);
  const ctx: RootCtx = sandboxExists(key)
    ? { root: "copy", dir: sandboxPath(key), workdir, key }
    : { root: "project", dir: workdir };
  if (!existsSync(path.join(ctx.dir, ".git"))) {
    throw new ConflictError("this folder is no git repository");
  }
  return ctx;
}

function checkReadPath(ctx: RootCtx, rel: string): { abs: string; posixRel: string } {
  if (!rel || !rel.trim() || rel.includes("\0")) {
    throw new ValidationError("path required");
  }
  if (path.isAbsolute(rel) || /^[a-zA-Z]:/.test(rel) || /^\\\\/.test(rel)) {
    throw new ValidationError("path must be relative");
  }
  const parts = rel.split(/[\\/]/);
  if (parts.includes("..")) {
    throw new ValidationError("path must not contain ..");
  }
  if (parts.some((p) => p.toLowerCase() === ".git")) {
    throw new ForbiddenError("refused: .git is not readable");
  }
  if (isSecretFile(rel)) {
    throw new ForbiddenError("this file holds secrets; open it in your editor");
  }
  const posixRel = parts.filter((p) => p && p !== ".").join("/");
  if (!posixRel) {
    throw new ValidationError("path required");
  }
  const copyDir = ctx.root === "copy" ? ctx.dir : null;
  const projectDir = ctx.root === "copy" ? ctx.workdir : ctx.dir;
  const refusal = checkPathLimits(rel, copyDir, projectDir, false);
  if (refusal) {
    throw new ForbiddenError(refusal);
  }
  return { abs: path.resolve(ctx.dir, rel), posixRel };
}

function parseChangedLines(diffText: string): [number, number][] {
  const ranges: [number, number][] = [];
  for (const raw of diffText.split(/\r?\n/)) {
    const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(raw);
    if (!m) continue;
    const start = parseInt(m[1], 10);
    const count = m[2] === undefined ? 1 : parseInt(m[2], 10);
    if (count === 0) continue;
    ranges.push([start, start + count - 1]);
  }
  return ranges;
}

export async function listTree(sessionId: string): Promise<{
  root: "copy" | "project";
  branch: string | null;
  files: string[];
  more: boolean;
  changed: { path: string; status: "A" | "M" | "D" }[];
}> {
  const ctx = await resolveRoot(sessionId);
  const [filesRes, deletedRes, branchRes, activity] = await Promise.all([
    runGit(ctx.dir, ["-c", "core.quotepath=false", "ls-files", "-z", "--cached", "--others", "--exclude-standard"]),
    runGit(ctx.dir, ["-c", "core.quotepath=false", "ls-files", "-z", "--deleted"]),
    git(ctx.dir, "rev-parse", "--abbrev-ref", "HEAD"),
    ctx.root === "copy" ? sandboxActivity(ctx.workdir, ctx.key, true) : Promise.resolve(null),
  ]);
  if (filesRes.code !== 0) {
    throw new Error(filesRes.stderr.trim() || "git ls-files failed");
  }
  const deleted = new Set(deletedRes.code === 0 ? deletedRes.stdout.split("\0").filter(Boolean) : []);
  const all = [...new Set(filesRes.stdout.split("\0").filter((f) => f && !deleted.has(f)))].sort();
  const more = all.length > MAX_TREE_FILES;
  return {
    root: ctx.root,
    branch: branchRes.code === 0 ? branchRes.out.trim() || null : null,
    files: more ? all.slice(0, MAX_TREE_FILES) : all,
    more,
    changed: activity ? activity.files.map((f) => ({ path: f.path, status: f.status })) : [],
  };
}

export async function readContent(sessionId: string, rel: string): Promise<{
  path: string;
  size: number;
  text: string;
  truncated: boolean;
  binary: boolean;
  changedLines: [number, number][];
}> {
  const ctx = await resolveRoot(sessionId);
  const { abs, posixRel } = checkReadPath(ctx, rel);
  let st;
  try {
    st = statSync(abs);
  } catch {
    throw new NotFoundError("file not found");
  }
  if (!st.isFile()) {
    throw new NotFoundError("not a regular file");
  }
  const size = st.size;
  const toRead = Math.min(size, MAX_CONTENT_BYTES);
  const buf = Buffer.allocUnsafe(toRead);
  const fd = openSync(abs, "r");
  let bytesRead = 0;
  try {
    while (bytesRead < toRead) {
      const n = readSync(fd, buf, bytesRead, toRead - bytesRead, bytesRead);
      if (n === 0) break;
      bytesRead += n;
    }
  } finally {
    closeSync(fd);
  }
  const slice = buf.subarray(0, bytesRead);
  if (slice.subarray(0, BINARY_PROBE_BYTES).includes(0)) {
    return { path: posixRel, size, text: "", truncated: false, binary: true, changedLines: [] };
  }
  const truncated = size > MAX_CONTENT_BYTES;
  let textBuf = slice;
  if (truncated) {
    const lastNl = textBuf.lastIndexOf(0x0a);
    if (lastNl !== -1) textBuf = textBuf.subarray(0, lastNl + 1);
  }
  const text = textBuf.toString("utf8");

  let changedLines: [number, number][] = [];
  if (ctx.root === "copy") {
    const tracked = await git(ctx.dir, "ls-files", "--error-unmatch", "--", posixRel);
    if (tracked.code !== 0) {
      const lineCount = text.length === 0 ? 0 : (text.endsWith("\n") ? text.slice(0, -1) : text).split(/\r?\n/).length;
      if (lineCount > 0) changedLines = [[1, lineCount]];
    } else {
      const base = await sandboxBaseCommit(ctx.workdir, ctx.key);
      const diff = await git(ctx.dir, "diff", "-U0", "--no-color", base, "--", posixRel);
      if (diff.code === 0) changedLines = parseChangedLines(diff.out);
    }
  }

  return { path: posixRel, size, text, truncated, binary: false, changedLines };
}

export async function searchText(
  sessionId: string,
  q: string,
  regex: boolean,
  signal?: AbortSignal,
): Promise<{ hits: { path: string; line: number; text: string }[]; more: boolean }> {
  const ctx = await resolveRoot(sessionId);
  if (!q) throw new ValidationError("search query required");
  const res = await gitGrep(ctx.dir, { pattern: q, regex, target: "." }, signal);
  if (res.kind === "stopped" || res.kind === "none") return { hits: [], more: false };
  if (res.kind === "timeout") throw new SearchTimeoutError("search timed out after 20s");
  if (res.kind === "error") throw new ValidationError(res.stderr || "git grep failed");

  const hits: { path: string; line: number; text: string }[] = [];
  let more = false;
  for (const h of res.hits) {
    if (isSecretFile(h.file)) continue;
    if (hits.length >= MAX_SEARCH_HITS) {
      more = true;
      break;
    }
    hits.push({
      path: h.file,
      line: h.line,
      text: h.text.length > MAX_SEARCH_LINE ? h.text.slice(0, MAX_SEARCH_LINE) : h.text,
    });
  }
  return { hits, more };
}

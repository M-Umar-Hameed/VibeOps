export type TreeDir = { kind: "dir"; name: string; path: string; children: TreeNode[] };
export type TreeFile = { kind: "file"; name: string; path: string };
export type TreeNode = TreeDir | TreeFile;

function isSubsequence(hay: string, needle: string): boolean {
  let j = 0;
  for (let i = 0; i < hay.length && j < needle.length; i++) {
    if (hay.charCodeAt(i) === needle.charCodeAt(j)) j++;
  }
  return j === needle.length;
}

export function rankFiles(files: readonly string[], query: string, limit = 50): string[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const scored: { path: string; tier: number }[] = [];
  for (const path of files) {
    const slash = path.lastIndexOf("/");
    const name = (slash >= 0 ? path.slice(slash + 1) : path).toLowerCase();
    if (name.includes(q)) {
      scored.push({ path, tier: 0 });
    } else if (isSubsequence(name, q)) {
      scored.push({ path, tier: 1 });
    } else {
      const lower = path.toLowerCase();
      if (lower.includes(q)) scored.push({ path, tier: 2 });
      else if (isSubsequence(lower, q)) scored.push({ path, tier: 3 });
    }
  }
  scored.sort((a, b) => a.tier - b.tier || a.path.length - b.path.length || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return scored.slice(0, limit).map((s) => s.path);
}

export function buildTree(files: readonly string[]): TreeNode[] {
  const root: TreeDir = { kind: "dir", name: "", path: "", children: [] };
  const dirs = new Map<string, TreeDir>([["", root]]);
  const getDir = (dirPath: string): TreeDir => {
    const existing = dirs.get(dirPath);
    if (existing) return existing;
    const slash = dirPath.lastIndexOf("/");
    const parentPath = slash >= 0 ? dirPath.slice(0, slash) : "";
    const name = slash >= 0 ? dirPath.slice(slash + 1) : dirPath;
    const node: TreeDir = { kind: "dir", name, path: dirPath, children: [] };
    dirs.set(dirPath, node);
    getDir(parentPath).children.push(node);
    return node;
  };
  for (const path of files) {
    const slash = path.lastIndexOf("/");
    const parentPath = slash >= 0 ? path.slice(0, slash) : "";
    const name = slash >= 0 ? path.slice(slash + 1) : path;
    getDir(parentPath).children.push({ kind: "file", name, path });
  }
  const sortNodes = (nodes: TreeNode[]) => {
    nodes.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
      return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
    });
    for (const n of nodes) if (n.kind === "dir") sortNodes(n.children);
  };
  sortNodes(root.children);
  return root.children;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function quoteLines(path: string, from: number, to: number, lines: readonly string[]): string {
  const lo = Math.max(1, Math.min(from, to));
  const hi = Math.min(lines.length, Math.max(from, to));
  const ref = lo === hi ? `${path}:${lo}` : `${path}:${lo}-${hi}`;
  const body = lines.slice(lo - 1, hi).map((l) => `> ${l}`).join("\n");
  return `${ref}\n${body}`;
}

export const PATH_RE = /(?<![\w/\\.-])((?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+)(?::(\d+))?(?![\w/-])/g;

export function parseFileRef(ref: string): { path: string; line?: number } | null {
  const m = /^([^:\s]+?)(?::(\d+)(?:-\d+)?)?$/.exec(ref.trim());
  if (!m) return null;
  const clean = m[1].replace(/^\.\//, "");
  return { path: clean, line: m[2] ? Number(m[2]) : undefined };
}

export type PathPart =
  | { t: "text"; v: string }
  | { t: "file"; raw: string; path: string; line?: number };

export function splitFilePaths(text: string, files: ReadonlySet<string>): PathPart[] {
  const out: PathPart[] = [];
  let from = 0;
  for (const m of text.matchAll(PATH_RE)) {
    const idx = m.index;
    const raw = m[0];
    let candidate = m[1];
    let line = m[2] ? Number(m[2]) : undefined;
    let trail = "";
    if (!m[2]) {
      const stripped = candidate.replace(/\.+$/, "");
      trail = candidate.slice(stripped.length);
      candidate = stripped;
    }
    const clean = candidate.replace(/^\.\//, "");
    if (!clean || !files.has(clean)) continue;
    if (idx > from) out.push({ t: "text", v: text.slice(from, idx) });
    out.push({ t: "file", raw: trail ? raw.slice(0, -trail.length) : raw, path: clean, line });
    from = idx + raw.length - trail.length;
  }
  if (from < text.length) out.push({ t: "text", v: text.slice(from) });
  return out;
}

import { execFile } from "node:child_process";

const MAX_NAMES = 8;
const MAX_FILES = 20;
const BLOCK_CAP = 3000;
const SEARCH_TIMEOUT_MS = 5000;
const HEADER = "Files that mention these names (word search, may include comments):";

export type ImpactBlock = { block: string; names: number; files: number; reason?: string };

// Code-like identifiers from a ticket: at least 5 chars, camelCase, PascalCase or snake_case.
export function extractNames(text: string): string[] {
  const out: string[] = [];
  for (const [name] of text.matchAll(/[A-Za-z_][A-Za-z0-9_]{4,}/g)) {
    const codeLike = /[a-z][A-Z]/.test(name) || /^[A-Z][a-z0-9]+[A-Z]/.test(name) || /[A-Za-z0-9]_[A-Za-z0-9]/.test(name);
    if (codeLike && !out.includes(name)) out.push(name);
    if (out.length === MAX_NAMES) break;
  }
  return out;
}

// Project value wins when set; only "on" enables it.
export function isImpactOn(projectValue: string | undefined, globalValue: string | null): boolean {
  return (projectValue ?? globalValue ?? "").trim().toLowerCase() === "on";
}

// Tracked files containing name as a whole word. Exit 1 = no hit. Errors and kills reject.
function gitGrep(workdir: string, name: string, timeout: number): Promise<string[]> {
  return new Promise((resolve, reject) => {
    execFile("git", ["grep", "-lw", "-F", "-e", name], { cwd: workdir, timeout, windowsHide: true, maxBuffer: 1 << 20, encoding: "utf-8" }, (err, stdout) => {
      if (!err) return resolve(stdout.split("\n").filter(Boolean));
      if ((err as { code?: unknown }).code === 1) return resolve([]);
      reject(err);
    });
  });
}

// Never throws. Any failure returns an empty block with a reason.
export async function buildImpactBlock(workdir: string, title: string, body: string, opts: { timeoutMs?: number } = {}): Promise<ImpactBlock> {
  const empty = (reason: string): ImpactBlock => ({ block: "", names: 0, files: 0, reason });
  try {
    const deadline = Date.now() + (opts.timeoutMs ?? SEARCH_TIMEOUT_MS);
    const lines = [HEADER];
    let names = 0;
    let files = 0;
    for (const name of extractNames(`${title}\n${body}`)) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return empty("timeout");
      const hits = await gitGrep(workdir, name, remaining);
      if (hits.length === 0 || hits.length > MAX_FILES) continue;
      const line = `- ${name}: ${hits.join(", ")}`;
      if (lines.join("\n").length + 1 + line.length > BLOCK_CAP) break;
      lines.push(line);
      names++;
      files += hits.length;
    }
    if (names === 0) return empty("none");
    return { block: lines.join("\n"), names, files };
  } catch (e) {
    return empty((e as { killed?: boolean }).killed ? "timeout" : "error");
  }
}

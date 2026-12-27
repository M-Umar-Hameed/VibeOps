import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";

// Pids below `pid` in a `ps -A -o pid=,ppid=` table: children first, then grandchildren. `pid` itself is not listed.
export function treeOf(table: string, pid: number): number[] {
  const kids = new Map<number, number[]>();
  for (const line of table.split("\n")) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s*$/);
    if (!m) continue;
    const parent = Number(m[2]);
    kids.set(parent, [...(kids.get(parent) ?? []), Number(m[1])]);
  }
  const queue = [pid];
  const seen = new Set<number>(queue);
  for (let at = 0; at < queue.length; at++) {
    for (const kid of kids.get(queue[at]) ?? []) {
      if (seen.has(kid)) continue;
      seen.add(kid);
      queue.push(kid);
    }
  }
  return queue.slice(1);
}

// Small Linux systems have no ps: there the same table comes from /proc ("pid (name) state ppid ...", a name may hold blanks and brackets).
function processTable(): string {
  if (process.platform !== "linux") {
    return execFileSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8", timeout: 2_000, stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
  }
  return readdirSync("/proc").filter((d) => /^\d+$/.test(d)).map((pid) => {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      return `${pid} ${stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]}`;
    } catch { return ""; /* ended meanwhile */ }
  }).join("\n");
}

// Must run while the parent still lives: once it is gone its children are re-parented and no longer found.
export function killBelow(pid: number): void {
  if (process.platform === "win32") return;
  let table: string;
  try {
    table = processTable();
  } catch {
    return;
  }
  for (const p of treeOf(table, pid)) {
    try { process.kill(p, "SIGKILL"); } catch { /* already gone */ }
  }
}

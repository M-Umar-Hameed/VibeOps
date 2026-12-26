import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

// Replaceable in tests. A tool that exits non-zero with output (lsof: nothing listens) still answers.
export const portProbe = {
  async run(file: string, args: string[]): Promise<string> {
    try {
      return (await run(file, args, { windowsHide: true, timeout: 10_000 })).stdout;
    } catch (e) {
      const out = (e as { stdout?: unknown }).stdout;
      if (typeof out === "string") return out;
      throw e;
    }
  },
};

async function listeners(port: number): Promise<number[]> {
  if (process.platform === "win32") {
    const out = await portProbe.run("netstat", ["-ano", "-p", "tcp"]);
    return out.split(/\r?\n/).flatMap((l) => {
      const m = l.match(/^\s*TCP\s+\S+:(\d+)\s+\S+\s+LISTENING\s+(\d+)/i);
      return m && Number(m[1]) === port ? [Number(m[2])] : [];
    });
  }
  const out = await portProbe.run("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fp"]);
  return out.split(/\r?\n/).flatMap((l) => (/^p\d+$/.test(l) ? [Number(l.slice(1))] : []));
}

async function parentOf(): Promise<Map<number, number>> {
  const out = process.platform === "win32"
    ? await portProbe.run("powershell", ["-NoProfile", "-Command", 'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId)" }'])
    : await portProbe.run("ps", ["-A", "-o", "pid=,ppid="]);
  const map = new Map<number, number>();
  for (const l of out.split(/\r?\n/)) {
    const m = l.trim().match(/^(\d+)\s+(\d+)$/);
    if (m) map.set(Number(m[1]), Number(m[2]));
  }
  return map;
}

/** Does a process of the tree under rootPid listen on the port? "unknown" when the look is not possible. */
export async function portHeldByTree(rootPid: number, port: number): Promise<"yes" | "no" | "unknown"> {
  try {
    const pids = await listeners(port);
    if (!pids.length) return "no";
    const parents = await parentOf();
    const inTree = (pid: number) => {
      for (let p: number | undefined = pid, i = 0; p && i < 64; p = parents.get(p), i++) {
        if (p === rootPid) return true;
      }
      return false;
    };
    return pids.some(inTree) ? "yes" : "no";
  } catch {
    return "unknown";
  }
}

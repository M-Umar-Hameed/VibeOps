import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

// transformers.js downloads to <file>.tmp.<pid>.<random>, and a process that is stopped leaves it, up to 243 MB each.
export function removeDeadDownloads(dir: string): void {
  let names: string[];
  try { names = readdirSync(dir, { recursive: true }) as string[]; } catch { return; }
  for (const name of names) {
    const pid = Number(/\.tmp\.(\d+)\.[^\\/]*$/.exec(name)?.[1]);
    if (!pid) continue;
    try {
      process.kill(pid, 0);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ESRCH") rmSync(join(dir, name), { force: true });
    }
  }
}

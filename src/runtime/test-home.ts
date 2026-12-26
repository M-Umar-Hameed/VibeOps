import { randomBytes, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Only a name: the folder is made by whatever writes into it, so a stage that writes nothing leaves nothing.
const live = new Set<string>();

export function newTestHome(kind: "worker" | "check" = "worker"): string {
  const dir = join(tmpdir(), kind === "check" ? `vibeops-check-home-${randomBytes(3).toString("hex")}` : `vibeops-worker-home-${randomUUID()}`);
  live.add(dir);
  return dir;
}

export const releaseTestHome = (dir: string): void => { live.delete(dir); };
export const inUseTestHome = (dir: string): boolean => live.has(dir);
export const homeTemp = (home: string): string => join(home, "tmp");

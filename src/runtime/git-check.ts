import { execFile } from "node:child_process";
import { existsSync } from "node:fs";

export const GIT_MISSING = "Git is not installed on this computer, or VibeOps cannot find it. VibeOps makes its working copies with Git: install it from https://git-scm.com, then restart VibeOps.";

const NO_RETRY_MS = 30_000;
let found = false;
let lostAt = 0;

export function resetGitCheck(): void {
  found = false;
  lostAt = 0;
}

// A yes is kept for the life of the server; a no is asked again after 30 seconds.
export async function gitInstalled(): Promise<boolean> {
  if (found) return true;
  if (lostAt && Date.now() - lostAt < NO_RETRY_MS) return false;
  const ok = await new Promise<boolean>((resolve) => {
    execFile("git", ["--version"], { windowsHide: true, timeout: 5_000 }, (e) => {
      resolve(!e || (e as NodeJS.ErrnoException).code !== "ENOENT");
    });
  });
  found = ok;
  lostAt = ok ? 0 : Date.now();
  return ok;
}

// ENOENT also means "the folder to run in does not exist"; only an existing folder proves git is missing.
export function gitErrorText(e: NodeJS.ErrnoException, cwd: string): string {
  return e.code === "ENOENT" && existsSync(cwd) ? GIT_MISSING : String(e);
}

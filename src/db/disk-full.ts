import fs from "node:fs";
import { join } from "node:path";

const PROBE_MB = 32;

// PGlite only says "Aborted()", so a test write decides.
export function diskFull(dir: string): boolean {
  const probe = join(dir, `.vibeops-probe-${process.pid}`);
  let fd: number | undefined;
  try {
    fd = fs.openSync(probe, "w");
    const block = Buffer.alloc(1024 * 1024, 1);
    for (let i = 0; i < PROBE_MB; i++) if (fs.writeSync(fd, block) < block.length) return true;
    fs.fsyncSync(fd);
    return false;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code === "ENOSPC" || code === "EDQUOT";
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    fs.rmSync(probe, { force: true });
  }
}

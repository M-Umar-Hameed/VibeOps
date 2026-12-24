import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { freemem } from "node:os";
import { join } from "node:path";

// The embedded database reads single pages from everywhere in its files, which a hard disk does 100 times in a second. One
// read from start to end keeps the files in the memory of the operating system. Returns the bytes read, 0 when they would not fit.
export async function warmDatabaseFiles(dataDir: string, free = freemem()): Promise<number> {
  const files: { path: string; size: number }[] = [];
  for (const entry of await readdir(join(dataDir, "base"), { recursive: true })) {
    const path = join(dataDir, "base", entry);
    const s = await stat(path).catch(() => null);
    if (s?.isFile()) files.push({ path, size: s.size });
  }
  const total = files.reduce((a, f) => a + f.size, 0);
  if (total * 2 > free) return 0;
  await readFilesOnce(files);
  return total;
}

// A file that vanishes or cannot be read is skipped: warming is only a cache fill.
export async function readFilesOnce(files: { path: string; size: number }[]): Promise<void> {
  for (const f of files) {
    try {
      for await (const _ of createReadStream(f.path, { highWaterMark: 1 << 20 })) { /* only read */ }
    } catch {
      /* skipped */
    }
  }
}

import { basename, relative } from "node:path";
import type { SessionDoc } from "./source.js";

export function pathSessionKey(path: string): string {
  return basename(path, ".jsonl");
}

export function antigravityKey(rootDir: string, path: string): string {
  return relative(rootDir, path).replace(/\\/g, "/");
}

export function sessionKeyOf(ref: string): string {
  const norm = ref.replace(/\\/g, "/");
  const ag = /\.gemini\/[^/]+\/((?:brain|conversations)\/.+)$/.exec(norm);
  if (ag) return ag[1];
  if (norm.endsWith(".jsonl")) return basename(norm, ".jsonl");
  return ref;
}

export function keepNewest(
  map: Map<string, { doc: SessionDoc; mtimeMs: number }>,
  doc: SessionDoc,
  mtimeMs: number,
): void {
  const prev = map.get(doc.ref);
  if (!prev || mtimeMs > prev.mtimeMs) {
    map.set(doc.ref, { doc, mtimeMs });
  }
}

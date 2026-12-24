import { existsSync, readFileSync, rmSync } from "node:fs";
import { basename, extname, resolve, sep } from "node:path";
import { ilike } from "drizzle-orm";
import { db } from "../db/client.js";
import { chatMessages, comments, notes, tickets } from "../db/schema.js";
import { attachmentsDir } from "../api/forge-routes.js";

const MAX_IMAGES = 6;
const MEDIA_TYPES: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp",
};
const IMAGE_LINK_RE = /!\[[^\]]*\]\(([^)]+)\)/g;

export type ImageAttachment = { path: string; mediaType: string; data: string };

// Finds markdown image links pointing at real files inside attachmentsDir()
// and reads them as base64. External URLs, paths outside the dir, and missing
// files are all filtered out by the same existsSync + prefix check.
export function extractImageAttachments(body: string): ImageAttachment[] {
  const dir = resolve(attachmentsDir());
  const out: ImageAttachment[] = [];
  for (const m of body.matchAll(IMAGE_LINK_RE)) {
    if (out.length >= MAX_IMAGES) break;
    const mediaType = MEDIA_TYPES[extname(m[1].trim()).toLowerCase()];
    if (!mediaType) continue;
    const abs = resolve(dir, m[1].trim());
    if (!abs.startsWith(dir + sep) || !existsSync(abs)) continue;
    out.push({ path: abs, mediaType, data: readFileSync(abs).toString("base64") });
  }
  return out;
}

const LINK_RE = /\]\(([^)]+)\)/g;

export function linkedUploads(bodies: string[]): string[] {
  const dir = resolve(attachmentsDir());
  const files = bodies.flatMap((b) => [...b.matchAll(LINK_RE)].map((m) => resolve(dir, m[1].trim())));
  return [...new Set(files)].filter((f) => f.startsWith(dir + sep) && existsSync(f));
}

// Call after the chat's rows are gone: a file that anything else still names stays.
export async function removeUnlinkedUploads(files: string[]): Promise<void> {
  for (const file of files) {
    const like = `%${basename(file).replace(/[\\%_]/g, "\\$&")}%`;
    let used = false;
    for (const [table, body] of [[chatMessages, chatMessages.body], [tickets, tickets.body], [comments, comments.body], [notes, notes.body]] as const) {
      used ||= (await db.select({ id: table.id }).from(table).where(ilike(body, like)).limit(1)).length > 0;
    }
    if (!used) rmSync(file, { force: true });
  }
}

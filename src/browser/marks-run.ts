import { writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { tempFolders } from "../runtime/temp-dir.js";
import { submitBatch } from "./channel.js";
import { composeMarks, type Mark, type SnapshotNode, type Viewport } from "./marks.js";

// One implementation behind both the chat SDK tools and the MCP server, so every
// lane gets set-of-marks rather than only the Claude SDK path. See
// docs/browser-control-plan.md (T3, any-model requirement).

export type MarksRun =
  | { ok: true; marks: Mark[]; imagePath: string; annotatedBase64: string }
  | { ok: false; error: string };

const marksDirs = () => tempFolders().map((d) => join(d, "vibeops-marks"));
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MARKS_FILE_RE = /^marks-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.png$/i;

/** Path of a picture of this chat's own marks, or null (also for other chats' files and for ".."). */
export function marksFile(sessionId: string, name: string): string | null {
  if (!UUID_RE.test(sessionId) || !MARKS_FILE_RE.test(name)) return null;
  return marksDirs().map((d) => join(d, sessionId, name)).find((f) => existsSync(f)) ?? null;
}

const DEFAULT_VIEWPORT: Viewport = { dpr: 1, scrollX: 0, scrollY: 0, viewportW: 0, viewportH: 0 };

/**
 * Snapshot + screenshot in ONE batch, then compose. Same batch matters: rects and
 * the frame must describe the same instant, or the boxes land on a page that has
 * already moved.
 */
export async function runMarks(instanceId: string, sessionId?: string): Promise<MarksRun> {
  const result = await submitBatch(instanceId, instanceId, [
    { verb: "snapshot" },
    { verb: "screenshot" },
  ]);
  if (!result) return { ok: false, error: "browser batch timed out (no extension response in 30s)" };

  const shot = result.results[1];
  if (!shot?.ok || typeof shot.value !== "string") {
    return { ok: false, error: `screenshot failed: ${shot?.error ?? "no image returned"}` };
  }

  const snap = (result.snapshot ?? {}) as { nodes?: SnapshotNode[]; viewport?: Viewport };
  const nodes = Array.isArray(snap.nodes) ? snap.nodes : [];
  const vp = snap.viewport ?? DEFAULT_VIEWPORT;

  const { annotatedBase64, marks } = await composeMarks(shot.value, nodes, vp);

  // Also write the frame to a file: a CLI lane reads files natively, which is how
  // a non-SDK model gets the image at all. Perception data - never indexed.
  // One folder per chat: the route that shows a picture serves only that chat's own folder.
  const dir = join(marksDirs()[0], sessionId && UUID_RE.test(sessionId) ? sessionId : "shared");
  mkdirSync(dir, { recursive: true });
  const imagePath = join(dir, `marks-${randomUUID()}.png`);
  writeFileSync(imagePath, Buffer.from(annotatedBase64, "base64"));

  return { ok: true, marks, imagePath, annotatedBase64 };
}

/** Text rendering of the table, so a model with no vision can still choose. */
export function marksAsText(marks: Mark[], imagePath: string): string {
  if (!marks.length) return `No markable elements on screen. Annotated frame: ${imagePath}`;
  const rows = marks.map((m) => `${m.mark}. ${m.role || "element"}${m.name ? ` "${m.name}"` : ""}`);
  return [
    `Annotated screenshot: ${imagePath}`,
    `${marks.length} marked element(s). Choose one by NUMBER:`,
    ...rows,
  ].join("\n");
}

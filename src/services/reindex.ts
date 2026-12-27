import { existsSync } from "node:fs";
import { isNotNull } from "drizzle-orm";
import { sweepUnindexedChats } from "../chat/turns.js";
import { db } from "../db/client.js";
import { projects } from "../db/schema.js";
import { listRuns } from "../forge/runs.js";
import { startJob } from "./jobs.js";
import { convertOldRows, indexRepoDocs, repoIndexed } from "./knowledge.js";
import { sweepUnindexedNotes } from "./notes.js";
import { errorReason } from "./errors.js";

const MINUTE = 60_000;

// Repository documents change after they were indexed. Only projects that were indexed once: the folder of a project can
// be far more than a repository (the user's home). One after the other; unchanged files cost no vector.
// false: a Forge run is active, so the rest waits.
export async function reindexRepoDocs(
  runActive: () => boolean = () => listRuns().some((r) => r.status === "running"),
): Promise<boolean> {
  const rows = await db.select({ id: projects.id, key: projects.key, repoPath: projects.repoPath }).from(projects).where(isNotNull(projects.repoPath));
  for (const p of rows) {
    if (runActive()) return false;
    if (!existsSync(p.repoPath!) || !(await repoIndexed(p.id))) continue; // a folder that is gone is told on the Settings page
    // The job of the button "Index docs": two runs for one project would write the same rows.
    try { await startJob("index-repo", `index-repo:${p.id}`, "Index docs", (ctx) => indexRepoDocs(p.id, ctx), { trigger: "auto" }).promise; }
    catch (e) { console.warn(`repository documents of ${p.key} not read: ${errorReason(e)}`); }
  }
  return true;
}

// Old vector spaces, and notes and chats saved while the model was not ready. Each has a timer of its own: a conversion can take
// hours. A timer after each run, not an interval: runs must not overlap.
export function startReindexTimers(
  convert: () => Promise<unknown> = convertOldRows,
  sweep: () => Promise<unknown> = sweepUnindexedNotes,
  docs: () => Promise<boolean> = reindexRepoDocs,
  chats: () => Promise<unknown> = sweepUnindexedChats,
): void {
  // Daily; 10 minutes after the start, and as long after a run was in the way.
  const reread = (ms: number) => setTimeout(() => void docs()
    .catch((e) => { console.warn(`repository documents not read: ${errorReason(e)}`); return true; })
    .then((done) => reread((done ? 24 * 60 : 10) * MINUTE)), ms).unref();
  reread(10 * MINUTE);
  for (const job of [convert, sweep, chats]) {
    const run = () => void job()
      .catch((e) => console.warn(`knowledge repair failed: ${errorReason(e)}`))
      .finally(() => setTimeout(run, 5 * 60_000).unref());
    setTimeout(run, 60_000).unref();
  }
}

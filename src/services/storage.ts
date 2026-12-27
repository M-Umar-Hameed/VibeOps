import { readdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { and, eq, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { events } from "../db/schema.js";
import { getTicket } from "./history.js";
import { getSetting } from "./settings.js";
import { projectWorkdir } from "./projects.js";
import { loadRelayConfig } from "../relay/config.js";
import { dataDirPath, vibeopsHome } from "../runtime/home.js";
import { leftoversSize, sweepLeftovers, treeBytes } from "../runtime/leftovers.js";
import { hasActiveRun } from "../forge/run-queries.js";
import {
  attachmentsDir, chatKey, diskSpaceReader, isLiveWorktree, keepSandboxBranch, listChatCopyIds, listSandboxTicketIds,
  must, resetSandboxUsageCache, sandboxPath, sandboxSizeBytes, sandboxUsage, sweepOldViews,
} from "../forge/sandbox.js";
import { sweepIdleChatCopies } from "../chat/workspace.js";

const DAY_MS = 86_400_000;
const CACHE_MS = 10 * 60_000;
const DEFAULT_KEEP_SANDBOX_DAYS = 7;

export type StoragePart = { key: string; label: string; bytes: number };
export type StorageUsage = {
  state: "counting" | "ready";
  parts: StoragePart[];
  freeBytes: number | null;
  totalBytes: number | null;
};

let epoch = 0;
let cache: { at: number; parts: StoragePart[] } | null = null;
let inflight: Promise<void> | null = null;

export function resetStorageCache(): void {
  epoch++;
  cache = null;
  inflight = null;
}

async function chatCopiesBytes(): Promise<number> {
  let total = 0;
  for (const id of listChatCopyIds()) total += await sandboxSizeBytes(chatKey(id));
  return total;
}

async function countParts(): Promise<StoragePart[]> {
  const data = dataDirPath();
  const home = join(vibeopsHome(), ".vibeops");
  let copies = 0;
  try {
    for (const n of readdirSync(dirname(data)).filter((n) => n.startsWith(`${basename(data)}.good`))) {
      copies += await treeBytes(join(dirname(data), n));
    }
  } catch { /* no folder yet */ }
  const sandboxes = (await sandboxUsage()).reduce((n, s) => n + s.bytes, 0);
  return [
    { key: "database", label: "Database", bytes: await treeBytes(data) },
    { key: "database-copies", label: "Copies of the database", bytes: copies },
    { key: "sandboxes", label: "Sandboxes", bytes: sandboxes },
    { key: "chat-copies", label: "Copies of chats", bytes: await chatCopiesBytes() },
    { key: "logs", label: "Logs and output of runs", bytes: (await treeBytes(join(home, "runs"))) + (await treeBytes(join(home, "logs"))) },
    { key: "attachments", label: "Attachments", bytes: await treeBytes(attachmentsDir()) },
    { key: "leftovers", label: "Leftovers in the temporary folder", bytes: await leftoversSize() },
    { key: "models", label: "Local models VibeOps loaded", bytes: await treeBytes(join(home, "models")) },
  ];
}

// Answers at once; the count runs in the background, is kept for ten minutes and is shared by every caller.
export function storageUsage(): StorageUsage {
  let free: { freeBytes: number; totalBytes: number } | null = null;
  try { free = diskSpaceReader.read(vibeopsHome()); } catch { /* no drive info */ }
  const base = { freeBytes: free?.freeBytes ?? null, totalBytes: free?.totalBytes ?? null };
  if (cache && Date.now() - cache.at < CACHE_MS) return { state: "ready", parts: cache.parts, ...base };
  if (!inflight) {
    const mine = epoch;
    const run = countParts()
      .then((parts) => { if (mine === epoch) cache = { at: Date.now(), parts }; })
      .catch((e) => console.warn(`storage: count failed: ${(e as Error).message}`))
      .finally(() => { if (inflight === run) inflight = null; });
    inflight = run;
  }
  return { state: "counting", parts: cache?.parts ?? [], ...base };
}

export function storageCounting(): Promise<void> {
  return inflight ?? Promise.resolve();
}

async function closedAt(ticketId: string): Promise<number | null> {
  const [row] = await db.select({ at: sql<string | null>`max(${events.at})` }).from(events)
    .where(and(eq(events.ticketId, ticketId), eq(events.action, "ticket.updated"), sql`${events.changes}->'status'->>'to' = 'closed'`));
  return row?.at ? new Date(row.at).getTime() : null;
}

export async function keepSandboxDays(): Promise<number> {
  const raw = (await getSetting("forge.keepSandboxDays"))?.trim();
  const n = raw ? Number(raw) : NaN;
  return Number.isInteger(n) && n >= 0 ? n : DEFAULT_KEEP_SANDBOX_DAYS;
}

// The sandbox of a ticket closed for more than keepDays days goes; its branch stays, so no work is lost.
// Never one with uncommitted changes, with a run still going, or of a ticket that is not closed.
export async function sweepOldSandboxes(keepDays: number, now = Date.now()): Promise<{ discarded: string[]; bytes: number }> {
  const discarded: string[] = [];
  let bytes = 0;
  if (!(keepDays > 0)) return { discarded, bytes };
  for (const id of listSandboxTicketIds()) {
    try {
      if (!isLiveWorktree(id) || await hasActiveRun(id)) continue;
      const ticket = await getTicket(id).catch(() => null);
      if (!ticket || ticket.status !== "closed") continue;
      const at = await closedAt(id);
      if (at === null || now - at < keepDays * DAY_MS) continue;
      if ((await must(sandboxPath(id), "status", "--porcelain")).trim()) continue;
      const workdir = (await projectWorkdir(ticket.projectId)) ?? loadRelayConfig(process.env.VIBEOPS_RELAY_CONFIG).workdir;
      const size = await sandboxSizeBytes(id);
      await keepSandboxBranch(workdir, id);
      discarded.push(id);
      bytes += size;
    } catch (e) {
      console.warn(`sandbox sweep: ${id}: ${(e as Error).message}`);
    }
  }
  if (discarded.length) resetSandboxUsageCache();
  return { discarded, bytes };
}

export type CleanupResult = { freed: { leftoversBytes: number; sandboxesBytes: number; chatCopiesBytes: number }; totalBytes: number };

// The three sweeps, once; what the daily timer and "Clean up now" both run.
export async function cleanUp(): Promise<CleanupResult> {
  const leftovers = await sweepLeftovers();
  const sandboxes = await sweepOldSandboxes(await keepSandboxDays());
  const chats = await sweepIdleChatCopies();
  await sweepOldViews();
  resetStorageCache();
  return {
    freed: { leftoversBytes: leftovers.bytes, sandboxesBytes: sandboxes.bytes, chatCopiesBytes: chats.bytes },
    totalBytes: leftovers.bytes + sandboxes.bytes + chats.bytes,
  };
}

// Sandboxes and chat copies once a day; the leftovers have their own timer (src/runtime/leftovers.ts).
export function startDailyStorageSweep(): void {
  const run = () => void (async () => {
    const s = await sweepOldSandboxes(await keepSandboxDays());
    const c = await sweepIdleChatCopies();
    const views = await sweepOldViews();
    if (s.discarded.length || c.removed.length || views) console.log(`storage: removed ${s.discarded.length} sandboxes, ${c.removed.length} chat copies, ${((s.bytes + c.bytes) / 1048576).toFixed(1)} MB, and ${views} old read-only copies`);
  })().catch((e) => console.warn(`storage: daily sweep failed: ${(e as Error).message}`));
  setTimeout(run, 5 * 60_000).unref();
  setInterval(run, DAY_MS).unref();
}

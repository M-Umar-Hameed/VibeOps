import { resolveEmbeddedDataDir } from "../runtime/home.js";
import { mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import { drizzle as drizzlePg } from "drizzle-orm/postgres-js";
import * as schema from "./schema.js";

// Driver seam: DATABASE_URL -> postgres-js; vitest -> postgres-js fallback (the
// suite stays on real Postgres); otherwise embedded PGlite in ~/.vibeops/data.
const url = process.env.DATABASE_URL;
export const isEmbedded = !url && (!process.env.VITEST || process.env.VIBEOPS_TEST_EMBEDDED === "1");

// postgres-js connects lazily, so creating it unconditionally is harmless in
// embedded mode (no runtime code path uses `sql` there after this slice).
export const sql = postgres(url ?? "postgres://tickets:tickets@localhost:5433/tickets");

export let db!: ReturnType<typeof drizzlePg<typeof schema>>;
export let embeddedDbError: import("./lifecycle.js").EmbeddedDbOpenError | null = null;
export let embeddedDbLockError: import("./lifecycle.js").EmbeddedDbLockedError | null = null;
let embeddedClient: import("@electric-sql/pglite").PGlite | null = null;
let embeddedDataDir: string | null = null;
let embeddedPrevShutdownClean = false;

// Default close = end the postgres-js pool (non-embedded / test lanes).
let closeImpl: () => Promise<void> = async () => { await sql.end({ timeout: 5 }); };
export function closeDb(): Promise<void> { return closeImpl(); }

async function makeDb(): Promise<void> {
  if (!isEmbedded) { db = drizzlePg(sql, { schema }); return; }
  const { PGlite } = await import("@electric-sql/pglite");
  const { vector } = await import("@electric-sql/pglite/vector");
  const { drizzle: drizzlePglite } = await import("drizzle-orm/pglite");
  const { migrate } = await import("drizzle-orm/pglite/migrator");
  const { openEmbedded, EmbeddedDbOpenError, EmbeddedDbLockedError, closeEmbedded, yieldBetweenStatements, reopenOnWasmFault } = await import("./lifecycle.js");
  // PGlite's mkdir is not recursive; create the data dir (and ~/.vibeops) first.
  const dataDir = resolveEmbeddedDataDir();
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  // Clean-shutdown signal must be read BEFORE new PGlite writes a fresh
  // postmaster.pid. Absent pid == prior close went through closeEmbedded.
  embeddedPrevShutdownClean = !existsSync(join(dataDir, "postmaster.pid"));

  const makeClient = (dir: string) => gateStatements(yieldBetweenStatements(new PGlite(dir, { extensions: { vector } })));
  let client;
  try {
    ({ client } = await openEmbedded(dataDir, {
      makeClient,
      now: () => new Date().toISOString().replace(/[:.]/g, "-"),
    }));
  } catch (e) {
    // Another process owns the data dir: record it; server.ts prints a clean
    // startup message and exits rather than dumping a stack trace.
    if (e instanceof EmbeddedDbLockedError) {
      embeddedDbLockError = e;
      return;
    }
    // Corrupt cluster: do NOT crash the sidecar. Record it; server.ts serves a
    // degraded diagnostic so the failure reaches the user, not just stderr.
    if (e instanceof EmbeddedDbOpenError) {
      embeddedDbError = e;
      const { markRecoveryPending } = await import("./recovery.js");
      markRecoveryPending(e.message, new Date().toISOString().replace(/[:.]/g, "-"));
      return;
    }
    throw e;
  }
  // The lock from openEmbedded stays held, so a reopen only needs a new instance.
  client = reopenOnWasmFault(client, async () => {
    const fresh = makeClient(dataDir);
    await fresh.exec("CREATE EXTENSION IF NOT EXISTS vector");
    return fresh;
  });
  embeddedClient = client;
  embeddedDataDir = dataDir;
  closeImpl = () => closeEmbedded(client, dataDir);
  const d = drizzlePglite(client as never, { schema });
  // The import.meta fallback only resolves in the source tree; the bundled payload
  // (server.mjs in resources/) MUST set VIBEOPS_MIGRATIONS_DIR (the launcher does).
  const migrationsDir = process.env.VIBEOPS_MIGRATIONS_DIR
    ?? fileURLToPath(new URL("../../drizzle", import.meta.url));
  await migrate(d as never, { migrationsFolder: migrationsDir });
  db = d as never;
}

// Statement gate for the boot copy. While held, new statements queue and the hold
// waits for in-flight ones, so the copy sees files no statement is writing.
let paused: Promise<void> | null = null;
let inflight = 0;
let drained: (() => void) | null = null;

export function gateStatements(client: import("@electric-sql/pglite").PGlite): import("@electric-sql/pglite").PGlite {
  const run = client.execProtocolRaw.bind(client);
  client.execProtocolRaw = async (message, options) => {
    while (paused) await paused;
    inflight++;
    try {
      return await run(message, options);
    } finally {
      if (--inflight === 0) { drained?.(); drained = null; }
    }
  };
  return client;
}

export async function holdStatements(): Promise<() => void> {
  let release!: () => void;
  paused = new Promise<void>((r) => (release = r));
  const resume = release;
  if (inflight > 0) await new Promise<void>((r) => (drained = r));
  let done = false;
  return () => {
    if (done) return;
    done = true;
    paused = null;
    resume();
  };
}

// Rolling known-good snapshot of the embedded data dir. Called by the server at
// boot only (NOT from makeDb, or every CLI import would copy ~450MB). Skips the
// copy when the previous shutdown was clean and the newest snapshot is still
// fresh (see shouldSnapshot); otherwise CHECKPOINTs and copies with statements held.
export async function runBootSnapshot(
  client: import("@electric-sql/pglite").PGlite,
  dataDir: string,
  prevShutdownClean: boolean,
  now: number,
): Promise<{ path: string | null; taken: boolean; reason: string }> {
  const { shouldSnapshot, snapshotGood, removeTempSnapshots } = await import("./snapshots.js");
  await removeTempSnapshots(dataDir);
  const { take, reason } = shouldSnapshot(dataDir, prevShutdownClean, now);
  if (!take) {
    console.log(`boot snapshot skipped: ${reason}`);
    return { path: null, taken: false, reason };
  }
  await client.exec("CHECKPOINT");
  const path = await snapshotGood(dataDir, new Date(now).toISOString().replace(/[:.]/g, "-"), undefined, { hold: holdStatements });
  console.log(`boot snapshot taken: ${reason} -> ${path}`);
  return { path, taken: true, reason };
}

export async function snapshotKnownGood(): Promise<string | null> {
  if (!embeddedClient || !embeddedDataDir) return null;
  const { path } = await runBootSnapshot(
    embeddedClient, embeddedDataDir, embeddedPrevShutdownClean, Date.now());
  return path;
}

// Periodic CHECKPOINT reduces WAL replay time after an unclean exit. PGlite
// 0.2.17 NodeFS does replay correctly (all committed txns survive), but replay
// cost grows with WAL size. A tight interval keeps startup fast. Sub-second at
// standalone scale; no-op unless embedded (embeddedClient is null elsewhere).
export async function checkpointEmbedded(): Promise<void> {
  if (!embeddedClient) return;
  await embeddedClient.exec("CHECKPOINT");
}

await makeDb();

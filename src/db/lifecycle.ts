import { existsSync, mkdirSync, realpathSync, unlinkSync } from "node:fs";
import net from "node:net";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import type { PGlite } from "@electric-sql/pglite";
import { latestGoodSnapshot } from "./snapshots.js";
import { DatabaseDownError } from "../services/errors.js";

// Thrown when the embedded cluster cannot be opened (typically a corrupt WAL
// after an unclean shutdown). Carries the data dir and the pre-recovery backup
// copy so the caller can surface both to the user.
export class EmbeddedDbOpenError extends Error {
  constructor(
    readonly dataDir: string,
    readonly backupPath: string | null,
    readonly reason: unknown,
  ) {
    super(
      `Embedded database at ${dataDir} could not be opened: ` +
      `${(reason as Error)?.message ?? String(reason)}. ` +
      (backupPath
        ? `The most recent known-good snapshot is at ${backupPath}.`
        : `No known-good snapshot is available.`),
    );
    this.name = "EmbeddedDbOpenError";
  }
}

// Thrown when another process already holds the embedded data dir. The lock is
// OS-held (see acquireLock) and freed by the kernel on process death, so a holder
// is always live and is NEVER displaced - concurrent open corrupts PGlite.
// holderPid is known only for a same-process holder; cross-process it is null.
export class EmbeddedDbLockedError extends Error {
  constructor(readonly dataDir: string, readonly holderPid: number | null) {
    super(
      holderPid !== null
        ? `Embedded database at ${dataDir} is held by another process (PID ${holderPid}). ` +
          `Stop that process before opening the database; concurrent access corrupts the data directory.`
        : `Embedded database at ${dataDir} is held by another VibeOps process. ` +
          `Stop that process before opening the database; concurrent access corrupts the data directory.`,
    );
    this.name = "EmbeddedDbLockedError";
  }
}

// Same-user desktop app: a live holder is always signalable, so a successful
// signal-0 means alive; any throw means the pid is not signalable (dead/reaped).
// ponytail: any-throw=dead is safe because the DB holder is always the same user;
// a cross-user deployment would need to treat EPERM as alive.
export function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

const LEGACY_LOCK_FILE = ".vibeops-lock"; // pid file from earlier versions: ignored, removed once the OS lock is held
const held = new Map<string, net.Server>();

// As it was at the start: the setting for temporary files may move the folder later, and the address must stay the same.
const LOCK_DIR = tmpdir();

// Lock = exclusive local listener named after the data dir. The OS owns it and
// frees it when the process dies (even taskkill /F / SIGKILL): no stale state, no reclaim race.
export function lockAddress(dataDir: string): string {
  let abs = resolve(dataDir);
  // A junction or link to the folder is the same database.
  try { abs = realpathSync.native(abs); } catch { /* not there yet */ }
  const hash = createHash("sha256")
    .update(process.platform === "win32" ? abs.toLowerCase() : abs)
    .digest("hex").slice(0, 32);
  if (process.platform === "win32") return `\\\\.\\pipe\\vibeops-db-${hash}`;
  if (process.platform === "linux") return `\0vibeops-db-${hash}`; // abstract socket: no file, nothing stale
  return join(LOCK_DIR, `vibeops-db-${hash}.sock`);
}

function listenExclusive(addr: string): Promise<net.Server> {
  return new Promise((res, rej) => {
    const s = net.createServer((c) => c.destroy());
    s.once("error", rej);
    s.listen(addr, () => {
      s.off("error", rej);
      // An unhandled error on the held lock would crash the server; log it instead.
      s.on("error", (e) => console.error(`embedded db lock listener error: ${(e as Error).message}`));
      s.unref();
      res(s);
    });
  });
}

function inUse(e: unknown): boolean {
  const code = (e as NodeJS.ErrnoException).code;
  return code === "EADDRINUSE" || (process.platform === "win32" && code === "EACCES");
}

// ponytail: socket-file platforms only (not win32/linux, not shipped). Unlinking a
// refused socket is a residual check-then-act race; upgrade path is flock via a native addon.
function staleSocketFile(addr: string): Promise<boolean> {
  if (process.platform === "win32" || process.platform === "linux") return Promise.resolve(false);
  return new Promise((res) => {
    const c = net.connect(addr);
    c.once("connect", () => { c.destroy(); res(false); });
    c.once("error", (e) => { const code = (e as NodeJS.ErrnoException).code; res(code === "ECONNREFUSED" || code === "ENOENT"); });
  });
}

async function acquireLock(dataDir: string): Promise<void> {
  // The address must not change once the folder exists, or the release misses the lock.
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const addr = lockAddress(dataDir);
  if (held.has(addr)) throw new EmbeddedDbLockedError(dataDir, process.pid);
  let server: net.Server;
  try {
    server = await listenExclusive(addr);
  } catch (e) {
    if (!inUse(e)) throw e;
    if (!(await staleSocketFile(addr))) throw new EmbeddedDbLockedError(dataDir, null);
    try { unlinkSync(addr); } catch { /* already gone */ }
    try { server = await listenExclusive(addr); }
    catch (e2) { if (inUse(e2)) throw new EmbeddedDbLockedError(dataDir, null); throw e2; }
  }
  held.set(addr, server);
  try { unlinkSync(join(dataDir, LEGACY_LOCK_FILE)); } catch { /* absent */ }
}

function releaseLock(dataDir: string): void {
  const addr = lockAddress(dataDir);
  held.get(addr)?.close();
  held.delete(addr);
}

export type OpenDeps = {
  makeClient: (dir: string) => PGlite; // () => new PGlite(dir, { extensions: { vector } })
  now: () => string;                   // timestamp for the backup dir name
};

// Opens the cluster and forces the engine to actually start (CREATE EXTENSION
// touches disk, so a corrupt WAL fails here rather than lazily later). On
// failure: back up the data dir, then throw EmbeddedDbOpenError. The original
// is left untouched — no delete, no reinit.
export async function openEmbedded(
  dataDir: string,
  deps: OpenDeps,
): Promise<{ client: PGlite }> {
  await acquireLock(dataDir); // held for the whole open, fresh dir included
  let client: PGlite;
  try {
    client = deps.makeClient(dataDir);
    await client.exec("CREATE EXTENSION IF NOT EXISTS vector");
  } catch (reason) {
    releaseLock(dataDir);
    const backupPath = existsSync(dataDir) ? latestGoodSnapshot(dataDir) : null;
    throw new EmbeddedDbOpenError(dataDir, backupPath, reason);
  }
  return { client };
}

// PGlite writes postmaster.pid on open and leaves it behind on close, so a cleanly
// stopped cluster still looks like a live holder on disk. Everything that closes an
// embedded cluster goes through here so the "clean close clears the pid, a hard kill
// leaves it" contract is true in one place rather than assumed in several.
export async function closeEmbedded(client: PGlite, dataDir: string): Promise<void> {
  // PGlite.close() throws "PGlite is closed" on a second call, and closeDb is
  // reached twice on some shutdown paths -- guard here so every caller is
  // idempotent rather than each one remembering to check.
  if (!client.closed) await client.close();
  try { unlinkSync(join(dataDir, "postmaster.pid")); } catch { /* best effort */ }
  releaseLock(dataDir);
}

// Captured at load so fake timers in tests cannot stall every statement.
const nextLoopTurn = setImmediate;
const SLICE_MS = 10;

// Embedded PGlite runs each statement synchronously on this thread, and awaiting
// one only reaches the microtask queue, so a run of statements with no real I/O
// in between starves HTTP, timers and child pipes for its whole length. Giving
// the loop a turn once a slice has run caps a stall at SLICE_MS plus one statement;
// yielding on every round-trip instead halved throughput under load.
export function yieldBetweenStatements(client: PGlite): PGlite {
  const run = client.execProtocolRaw.bind(client);
  let sliceStart = -Infinity;
  client.execProtocolRaw = async (message, options) => {
    if (performance.now() - sliceStart >= SLICE_MS) {
      await new Promise<void>((resolve) => nextLoopTurn(resolve));
      sliceStart = performance.now();
    }
    return run(message, options);
  };
  return client;
}

// A WASM trap ("memory access out of bounds", e.g. one result over ~16 MiB) leaves
// the instance's memory corrupt, and every later query returns garbage or nothing
// ("received invalid response"). The files on disk stay consistent, so the cure is
// a fresh instance on the same dir, recovered from the WAL like after a crash. The
// faulted instance is dropped without close() so its corrupt buffers never write.
// Index corruption (XX001/XX002) is healed per index with REINDEX INDEX, at most once per 10 minutes.
function wasmFault(e: unknown): boolean {
  return e instanceof WebAssembly.RuntimeError || /received invalid response/.test((e as Error)?.message ?? "");
}

const HEAL_WINDOW_MS = 10 * 60_000;

// Names the corrupted index, or null when e is not an index-corruption error.
// drizzle wraps the pg error as `cause`, so look at both.
function corruptIndex(e: unknown): string | null {
  const layers = [e, (e as { cause?: unknown })?.cause] as ({ code?: string; message?: string } | undefined)[];
  const code = layers.map((l) => l?.code).find((c) => c === "XX001" || c === "XX002");
  const name = layers.map((l) => /in index "([^"]+)"/.exec(l?.message ?? "")?.[1]).find(Boolean);
  return code && name ? name : null;
}

export function reopenOnWasmFault(
  first: PGlite,
  reopen: () => Promise<PGlite>,
  giveUp: () => void = () => { setTimeout(() => process.exit(1), 1000); },
): PGlite {
  let current = first;
  let down: DatabaseDownError | null = null;
  // An engine that has faulted returns empty results to the calls that were queued on it.
  const faulted = new WeakSet<PGlite>();
  let reopening: Promise<void> | null = null;
  const healedAt = new Map<string, number>();
  const guarded = (name: "query" | "exec" | "transaction") => async (...args: unknown[]) => {
    if (reopening) await reopening;
    if (down) throw down;
    const inst = current;
    const run = async () => {
      const out = await (inst[name] as (...a: unknown[]) => Promise<unknown>)(...args);
      if (faulted.has(inst)) throw down ?? new Error("the database was opened again during this call");
      return out;
    };
    try {
      return await run();
    } catch (e) {
      // Calls queued on the faulted instance fail too; only the first one reopens.
      if (wasmFault(e) && inst === current) {
        if (!faulted.has(inst)) {
          faulted.add(inst);
          console.error(`embedded db fault (${(e as Error).message}); reopening the database`);
          reopening = reopen()
            .then((c) => { current = c; })
            .catch((r) => {
              down = new DatabaseDownError(`the database has stopped and could not be opened again: ${(r as Error).message}`);
              console.error(down.message);
              giveUp();
            })
            .finally(() => { reopening = null; });
        }
        await reopening;
      }
      if (down) throw down;
      const idx = wasmFault(e) ? null : corruptIndex(e);
      if (idx && Date.now() - (healedAt.get(idx) ?? -Infinity) >= HEAL_WINDOW_MS) {
        healedAt.set(idx, Date.now());
        console.error(`embedded db: index "${idx}" is corrupted; running REINDEX INDEX`);
        try {
          await inst.query(`REINDEX INDEX "${idx.replaceAll('"', '""')}"`);
        } catch (r) {
          console.error(`embedded db: REINDEX INDEX "${idx}" failed: ${(r as Error).message}`);
          throw e;
        }
        if (name !== "transaction") return await run();
      }
      throw e;
    }
  };
  const methods: Record<string, unknown> = { query: guarded("query"), exec: guarded("exec"), transaction: guarded("transaction") };
  // The target only lends the prototype (instanceof); it must not pin the first instance's memory.
  return new Proxy(Object.create(Object.getPrototypeOf(first)) as PGlite, {
    get: (_t, p) => {
      if (typeof p === "string" && Object.hasOwn(methods, p)) return methods[p];
      // close must fail, so that closeEmbedded keeps postmaster.pid and the next start knows the end was not clean.
      if (down && p === "close") return () => Promise.reject(down);
      if (down && p === "closed") return false;
      const v = Reflect.get(current, p, current);
      return typeof v === "function" ? v.bind(current) : v;
    },
    set: (_t, p, v) => Reflect.set(current, p, v),
  });
}

import type { ServerType } from "@hono/node-server";
import { fstatSync } from "node:fs";
import type { Server as HttpServer } from "node:http";
import { releasePollers } from "../browser/channel.js";

// Single idempotent shutdown: stop accepting connections, checkpoint the DB by
// closing it, then exit 0 (75 when a restart was asked for). Exposed as a factory so it can be unit-tested without
// real signals.
// A hung server close, pre-close export or closeDb must never trap the process.
// Bound each: server close 5s (matches the sql.end timeout; a clean PGlite
// checkpoint is sub-second), pre-close export 20s (a logical export can take
// minutes on a large database; past the deadline it is skipped and the
// database is closed anyway), db close 5s. Hit deadline on server close -> log,
// proceed anyway. Hit deadline or close error on db close -> log, exit 76 anyway.
// Clean -> exit 0. The desktop shell starts the server again after 75, not after 0 or 76. The desktop shell's SIDECAR_EXIT_WAIT (app/src-tauri/src/lib.rs)
// must stay above the sum of these deadlines (5s + 20s + 5s).
const CLOSE_DEADLINE_MS = 5000;
const BEFORE_CLOSE_DEADLINE_MS = 20000;
// The desktop shell writes this before it closes stdin when Windows ends the session. Windows waits about 5s for
// everything, so there is no export and no time for open connections.
const SESSION_END = "session end";

// Race p against ms (default CLOSE_DEADLINE_MS); resolves "timeout" on deadline, clears its timer either way.
async function withDeadline<T>(p: Promise<T>, ms = CLOSE_DEADLINE_MS): Promise<T | "timeout"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<"timeout">((r) => { timer = setTimeout(() => r("timeout"), ms); });
  try { return await Promise.race([p, deadline]); }
  finally { clearTimeout(timer); }
}

export function makeShutdown(server: ServerType, closeDb: () => Promise<void>, onBeforeClose?: () => Promise<void>) {
  let closing = false;
  return async function shutdown(reason: string, restart = false): Promise<void> {
    if (closing) return;
    closing = true;
    const hurry = reason === SESSION_END;
    console.log(`shutting down (${reason}); checkpointing embedded database`);
    // Long-lived clients (UI /events SSE, Chrome extension, MCP streamable-HTTP GET)
    // never end their sockets, and server.close() only calls back once all have
    // ended. Stop accepting, then drop every connection, then wait (bounded).
    const closed = new Promise<void>((r) => server.close(() => r()));
    releasePollers();
    const http = server as Partial<Pick<HttpServer, "closeIdleConnections" | "closeAllConnections">>;
    http.closeIdleConnections?.();
    const grace = setTimeout(() => http.closeAllConnections?.(), hurry ? 0 : 2000);
    if (await withDeadline(closed) === "timeout") {
      console.error(`server close exceeded ${CLOSE_DEADLINE_MS}ms deadline; checkpointing anyway`);
    }
    clearTimeout(grace);
    if (onBeforeClose && !hurry) {
      // A dump still running past the deadline is abandoned; its late rejection
      // (db closed under it) is absorbed by withDeadline's Promise.race.
      try {
        if (await withDeadline(onBeforeClose(), BEFORE_CLOSE_DEADLINE_MS) === "timeout") {
          console.error(`pre-close export exceeded ${BEFORE_CLOSE_DEADLINE_MS}ms deadline; skipped, closing database anyway`);
        }
      } catch (e) { console.warn(`pre-close backup failed: ${(e as Error).message}`); }
    }
    let code = 0;
    try {
      const result = await withDeadline(closeDb().then(() => "closed" as const));
      if (result === "timeout") {
        console.error(`db close exceeded ${CLOSE_DEADLINE_MS}ms deadline; exiting anyway`);
        code = 76;
      }
    } catch (e) {
      console.error(`db close failed: ${(e as Error).message}`);
      code = 76;
    }
    process.exit(restart ? 75 : code);
  };
}

// HTTP-triggered shutdown: the POST /system/shutdown route (admin-only) reaches
// the same graceful path signals/stdin-EOF use, but the route exists at import
// time while server+closeDb only exist after boot. installShutdown registers the
// live handler here; the route calls requestShutdown.
let shutdownHandler: ((reason: string, restart?: boolean) => Promise<void>) | undefined;
export function setShutdownHandler(fn: ((reason: string, restart?: boolean) => Promise<void>) | undefined): void {
  shutdownHandler = fn;
}
// False when no server is wired (unit tests, pre-boot) so the route answers 503.
export function isShutdownWired(): boolean {
  return shutdownHandler !== undefined;
}
export function requestShutdown(reason: string, restart = false): void {
  void shutdownHandler?.(reason, restart);
}

// Returns true if stdin is a real pipe (from Tauri), false if /dev/null or NUL
// (when spawned with stdio: "ignore" or no stdin). /dev/null is a character device;
// a pipe is not.
function stdinIsPipe(): boolean {
  try {
    return !fstatSync(0).isCharacterDevice();
  } catch {
    return false;
  }
}

// SIGINT/SIGTERM cover CLI/POSIX. stdin-EOF covers the Tauri sidecar on every OS
// (Windows cannot deliver SIGTERM to a child; a closed piped stdin is detectable
// everywhere). Only attach the stdin path in embedded mode AND when stdin is a
// real pipe (not /dev/null from stdio: "ignore").
export function installShutdown(
  server: ServerType, closeDb: () => Promise<void>, embedded: boolean, onBeforeClose?: () => Promise<void>,
): void {
  const shutdown = makeShutdown(server, closeDb, onBeforeClose);
  setShutdownHandler(shutdown);
  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
  if (embedded && stdinIsPipe()) {
    let said = "";
    process.stdin.on("data", (d) => { said += d; });
    process.stdin.on("end", () => void shutdown(said === SESSION_END ? SESSION_END : "stdin-eof"));
  }
}

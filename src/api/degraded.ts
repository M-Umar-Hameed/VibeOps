import { serve } from "@hono/node-server";
import fs from "node:fs";
import { createHash, timingSafeEqual } from "node:crypto";
import { dirname, join } from "node:path";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { WINDOW_ORIGINS } from "./app.js";
import { installShutdown, requestShutdown } from "./shutdown.js";
import { vibeopsHome } from "../runtime/home.js";
import type { EmbeddedDbOpenError } from "../db/lifecycle.js";

const PROBE_MB = 32;
const RETRY_MS = 30_000;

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

function ownerKey(header: string): boolean {
  try {
    const { apiKey } = JSON.parse(fs.readFileSync(join(vibeopsHome(), ".vibeops", "credentials.json"), "utf-8")) as { apiKey?: string };
    const hash = (s: string) => createHash("sha256").update(s).digest();
    return !!apiKey && timingSafeEqual(hash(header), hash(`Bearer ${apiKey}`));
  } catch {
    return false;
  }
}

export function degradedApp(err: EmbeddedDbOpenError, deps: { full?: (dir: string) => boolean; retryMs?: number } = {}): Hono {
  const full = deps.full ?? diskFull;
  const parent = dirname(err.dataDir);
  const cause = full(parent) ? "disk_full" : "open_failed";
  const reason = (err.reason as Error)?.message ?? String(err.reason);
  const payload = {
    error: "embedded_db_open_failed",
    code: "database_down",
    cause,
    dataDir: err.dataDir,
    backupPath: err.backupPath,
    message: cause === "disk_full"
      ? "The disk with the VibeOps data is full, so the database cannot start. The data is not damaged. " +
        "Free some space: VibeOps tries again every 30 seconds."
      : `The database could not be opened: ${reason}. Nothing was changed or deleted. Restart the server once. ` +
        "If this message stays, quit VibeOps and follow 'Database recovery' in docs/DEVELOPER.md." +
        (err.backupPath ? ` The last good copy is ${err.backupPath}.` : ""),
  };
  if (cause === "disk_full") {
    const timer = setInterval(() => {
      if (full(parent)) return;
      clearInterval(timer);
      console.log("the disk has space again; restarting");
      requestShutdown("disk space", true);
    }, deps.retryMs ?? RETRY_MS);
    timer.unref();
  }

  const app = new Hono();
  app.use("*", cors({
    origin: (origin) => (WINDOW_ORIGINS.includes(origin) ? origin : null),
    allowHeaders: ["Authorization", "Content-Type"],
    allowMethods: ["GET", "POST", "PATCH", "PUT", "DELETE"],
  }));
  app.post("/system/shutdown", async (c, next) => {
    if (!ownerKey(c.req.header("Authorization") ?? "")) return next();
    const restart = (await c.req.json().catch(() => null))?.restart === true;
    setTimeout(() => requestShutdown("http shutdown", restart), 50);
    return c.json({ ok: true });
  });
  app.all("*", (c) => c.json(payload, 503));
  return app;
}

// When the embedded DB cannot be opened, keep the sidecar ALIVE and answer every
// route with a 503 describing the failure, the data dir, and the backup copy, so
// the frontend shows a real message instead of the app 404ing on a dead sidecar.
export function serveDegraded(err: EmbeddedDbOpenError, port: number): void {
  console.error(err.message);
  const app = degradedApp(err);
  const server = serve({ fetch: app.fetch, port, hostname: "127.0.0.1", overrideGlobalObjects: false });
  installShutdown(server, async () => {}, true);
  console.error(`api on :${port} in RECOVERY mode (embedded db unavailable)`);
}

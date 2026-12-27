import { serve } from "@hono/node-server";
import { existsSync } from "node:fs";
import { app } from "./app.js";
import { isEmbedded, closeDb, embeddedDbError, embeddedDbLockError, db } from "../db/client.js";
import { runBootstrap } from "../bootstrap.js";
import { ensureIndex } from "../db/vector-setup.js";
import { applyEnvSettings, getSetting } from "../services/settings.js";
import { applyTempDir } from "../runtime/temp-dir.js";
import { startWatcher, rescanProjectVaults } from "../ingest/watch.js";
import { startSessionAutoSync } from "../ingest/sessions/auto-sync.js";
import { reapStaleTickets } from "../services/reaper.js";
import { startLeftoverSweep } from "../runtime/leftovers.js";
import { startDailyStorageSweep } from "../services/storage.js";
import { markInterruptedRuns, reconcileMergedTickets, reopenLostPromotes, sweepStalledRunsWithConfig } from "../forge/runs.js";
import { watchWaiting } from "../forge/waiting.js";
import { stopSecondRounds, watchSecondRounds } from "../forge/second-round.js";
import { restoreCouncilSessions } from "../council/runs.js";
import { markInterruptedChats } from "../chat/store.js";
import { endLeftOverPrograms } from "../chat/program.js";
import { refreshRepoKeys } from "../services/projects.js";
import { startBuildListener } from "../chat/build.js";
import { startScheduler, stopScheduler } from "../chat/schedule.js";
import { configureExport } from "../services/export-debounce.js";
import { timing } from "../services/metrics.js";
import { installSdkTransportGuard } from "../relay/invoke-sdk.js";
import { pruneKnowledgeQueryLogs } from "../services/usage.js";
import { startReindexTimers } from "../services/reindex.js";
import { errorReason } from "../services/errors.js";
import { getEmbedder } from "../knowledge/embedder.js";
import { stopNano } from "../knowledge/nano.js";
import { DEFAULT_PORT } from "../runtime/port.js";
import { listenOldPort } from "./old-port.js";

const port = Number(process.env.PORT ?? DEFAULT_PORT);

installSdkTransportGuard();
// Outside Windows Git speaks the language of the system, and some of its messages are read by code.
process.env.LANGUAGE = "en";

if (embeddedDbLockError) {
  console.error(embeddedDbLockError.message);
  process.exit(1);
}

if (embeddedDbError) {
  const { serveDegraded } = await import("./degraded.js");
  serveDegraded(embeddedDbError, port);
} else {
  await bootNormally();
}

async function bootNormally() {
  if (isEmbedded) {
    let t = Date.now();
    await ensureIndex();
    timing("boot.ensureIndex", Date.now() - t);
    t = Date.now();
    const { bootstrapped } = await runBootstrap(port);
    timing("boot.bootstrap", Date.now() - t);
    if (bootstrapped) console.log("first run: created owner key -> ~/.vibeops/credentials.json");
    const { reportAndClearRecovery } = await import("../db/recovery.js");
    t = Date.now();
    await reportAndClearRecovery(db).catch((e) => console.warn(`recovery report failed: ${(e as Error).message}`));
    timing("boot.recovery", Date.now() - t);
  }
  await applyEnvSettings();
  const tempDirRefusal = applyTempDir(await getSetting("storage.tempDir"));
  if (tempDirRefusal) console.warn(`storage.tempDir not used, the folder of the system stays: ${tempDirRefusal}`);
  await markInterruptedChats().catch((e) => console.warn(`chat: marking interrupted turns failed: ${(e as Error).message}`));
  await endLeftOverPrograms().catch((e) => console.warn(`chat: ending left over programs failed: ${(e as Error).message}`));
  await refreshRepoKeys().catch((e) => console.warn(`repo keys: ${(e as Error).message}`));
  startBuildListener();
  startScheduler();
  await restoreCouncilSessions();
  // Vault indexing is on by default; never blocks or crashes boot.
  void startWatcher().catch((e) => console.warn(`vault watcher failed to start: ${(e as Error).message}`));
  void rescanProjectVaults().catch((e) => console.warn(`project vault watchers failed to start: ${(e as Error).message}`));
  void import("../local-llm/engine-process.js")
    .then((m) => m.killStaleEngine())
    .catch((e) => console.warn(`stale engine cleanup failed: ${(e as Error).message}`));
  void reapStaleTickets().then(n => { if (n) console.log(`reaper: bounced ${n} stale ticket(s)`); }).catch(() => {});

  const runLogicalExport = isEmbedded
    ? async () => {
        try {
          const { writeBackup } = await import("../services/backup.js");
          const stamp = new Date().toISOString().replace(/[:.]/g, "-");
          const { path, counts, offsite } = await writeBackup(stamp);
          console.log(`logical export -> ${path} ${JSON.stringify(counts)}`);
          if (!offsite.ok) console.warn(`offsite export failed: ${offsite.error}`);
        } catch (e) {
          console.warn(`logical export failed: ${(e as Error).message}`);
        }
      }
    : undefined;
  if (isEmbedded) {
    const { snapshotKnownGood, checkpointEmbedded } = await import("../db/client.js");
    void snapshotKnownGood()
      .catch((e) => console.warn(`known-good snapshot failed: ${(e as Error).message}`))
      .then(() => import("../services/offsite.js"))
      .then((m) => m.syncSnapshotOffsite())
      .then((r) => { if (r.copied) console.log(`offsite snapshot -> ${r.name}`); else if (r.error) console.warn(`offsite snapshot failed: ${r.error}`); })
      .catch((e) => console.warn(`offsite snapshot failed: ${(e as Error).message}`));
    void runLogicalExport!();
    setInterval(() => {
      void runLogicalExport!();
      void import("../services/offsite.js").then((m) => m.syncSnapshotOffsite()).catch(() => {});
    }, 6 * 60 * 60_000).unref();
    configureExport(runLogicalExport!);
    // Periodic CHECKPOINT reduces WAL replay time after unclean exit; 2-min default, env-tunable.
    const checkpointMs = Number(process.env.VIBEOPS_CHECKPOINT_MS ?? 120_000);
    setInterval(
      () => void checkpointEmbedded().catch((e) => console.warn(`periodic checkpoint failed: ${(e as Error).message}`)),
      checkpointMs,
    ).unref();
    // PGlite has no autovacuum.
    setInterval(() => void import("../db/cleanup.js")
      .then((m) => m.cleanupIfDue())
      .catch((e) => console.warn(`database clean-up failed: ${errorReason(e)}`)), 5 * 60_000).unref();
  }

  // Mark interrupted runs but do NOT auto-resume: resume is a human action.
  async function handleInterruptedRuns() {
    const ticketIds = await markInterruptedRuns();
    if (ticketIds.length) console.log(`forge: marked ${ticketIds.length} interrupted run(s) — resume is a manual action`);
    const healed = await reconcileMergedTickets();
    if (healed.length) console.log(`forge: reconciled ${healed.length} already-merged ticket(s) to closed`);
    const reopened = await reopenLostPromotes();
    if (reopened.length) console.log(`forge: reopened ${reopened.length} ticket(s) whose promote never merged`);
  }
  void handleInterruptedRuns()
    .catch((e) => console.warn(`forge: checking interrupted runs failed: ${(e as Error).message}`))
    .then(() => { watchWaiting(); watchSecondRounds(); });

  const pruneQueryLogs = () => void pruneKnowledgeQueryLogs()
    .catch((e) => console.warn(`knowledge query log cleanup failed: ${(e as Error).message}`));
  pruneQueryLogs();
  setInterval(pruneQueryLogs, 24 * 60 * 60_000).unref();

  // Server-side stall detector: fail runs whose log has gone silent past the
  // window (default 30m, forge.stallWindowMs). Cadence 60s; window is the real knob.
  // Logged, not swallowed: a silently-throwing sweep is indistinguishable from a
  // healthy one, which is how a wedged run stayed "running" for 6.6h unnoticed.
  setInterval(() => void sweepStalledRunsWithConfig().catch((e) => {
    console.warn(`forge: stall sweep failed: ${(e as Error).message}`);
  }), 60_000).unref();

  startLeftoverSweep();
  startDailyStorageSweep();

  startReindexTimers();

  // Sessions auto-ingest on a 30-min interval (opt-out via setting
  // sessions.autoSync="false"; interval via sessions.autoSyncIntervalMs). Serialized
  // with the manual Sync button so the two never double-ingest. Never blocks boot.
  // Backfill runs once, then auto-sync starts.
  void import("../ingest/sessions/session-project.js")
    .then((m) => m.backfillSessionKnowledgeOnce())
    .catch((e) => console.warn(`sessions backfill failed: ${(e as Error).message}`))
    .then(() => import("../ingest/sessions/antigravity-project.js"))
    .then((m) => m.backfillAntigravityKnowledgeOnce())
    .catch((e) => console.warn(`antigravity backfill failed: ${(e as Error).message}`))
    .then(() => import("../ingest/sessions/session-dedupe.js"))
    .then((m) => m.dedupeSessionRowsOnce())
    .catch((e) => console.warn(`sessions dedupe failed: ${(e as Error).message}`))
    .then(() => startSessionAutoSync({ runNow: true }))
    .catch((e) => console.warn(`sessions auto-sync failed to start: ${(e as Error).message}`));
  // Embedded (installed desktop) mode is loopback-only; external-Postgres deployments
  // legitimately serve other hosts.
  // overrideGlobalObjects:false — hono's lightweight global Response breaks
  // transformers.js model caching (`response instanceof Response` fails, so the
  // local embedder can never download its model inside the server).
  const server = serve({ fetch: app.fetch, port, hostname: isEmbedded ? "127.0.0.1" : "0.0.0.0", overrideGlobalObjects: false }, (info) => {
    // With PORT=0 the OS assigns an ephemeral port; reflect the real bound port
    // into env so /mcp/config and /mcp/install report the actual URL.
    process.env.PORT = String(info.port);
    console.log(`api on :${info.port}${isEmbedded ? " (embedded db)" : ""}`);
  });
  if (isEmbedded) {
    // Not awaited: the server answers while the files are read into the OS cache.
    const t0 = Date.now();
    void import("../db/warm.js")
      .then(async (m) => {
        const { resolveEmbeddedDataDir } = await import("../runtime/home.js");
        const bytes = await m.warmDatabaseFiles(resolveEmbeddedDataDir());
        if (bytes) console.log(`database files read: ${Math.round(bytes / 1048576)} MB in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
      })
      .catch((e) => console.warn(`reading the database files failed: ${errorReason(e)}`));
  }
  const oldServer = isEmbedded ? listenOldPort(app.fetch, port) : undefined;
  // Loads the local model: without it the first questions after a start are answered by exact words alone.
  void getEmbedder().embed(["start"], "query").catch(() => {});
  const { installShutdown } = await import("./shutdown.js");
  // Laya's MCP stdio transport owns a spawned Python process. Windows will not
  // reap it when the sidecar exits, so it is closed before the DB is, chained
  // ahead of the logical export rather than replacing it.
  const beforeClose = async () => {
    stopSecondRounds();
    // A running promote has closed its ticket already; let its merge land.
    const { promotesIdle } = await import("./forge-routes.js");
    await Promise.race([promotesIdle(), new Promise((r) => setTimeout(r, 15_000).unref())]);
    stopScheduler();
    (await import("../chat/turns.js")).stopAllTurns();
    await (await import("../chat/program.js")).stopAllPrograms().catch((e) => console.warn(`chat: stopping programs failed: ${(e as Error).message}`));
    await (await import("../chat/mcp-client.js")).closeAllMcp().catch((e) => console.warn(`chat: closing MCP servers failed: ${(e as Error).message}`));
    oldServer?.close();
    (oldServer as import("node:http").Server | undefined)?.closeAllConnections();
    const { stopEngine } = await import("../local-llm/engine.js");
    await stopEngine().catch((e) => console.warn(`engine stop failed: ${(e as Error).message}`));
    const { closeLaya } = await import("../laya/client.js");
    await closeLaya();
    await stopNano();
    if (runLogicalExport) await runLogicalExport();
  };
  installShutdown(server, closeDb, isEmbedded, beforeClose);

  // A fresh install has no relay.json, and its only other writer is the
  // first-run wizard -- which never appears once a project exists, leaving the
  // Forge with no lanes and no way to get any. Detect once here instead, after
  // serve so the CLI probes never delay startup.
  const { relayConfigPath, bootstrapRelayConfig } = await import("../relay/bootstrap-config.js");
  const { ensureMcpWiring } = await import("../mcp/autowire.js");
  const bootstrapped = existsSync(relayConfigPath())
    ? Promise.resolve()
    : bootstrapRelayConfig()
        .then(({ added }) => console.log(
          added.length
            ? `relay: detected ${added.join(", ")} -> ${relayConfigPath()}`
            : `relay: no agent CLIs detected; configure ${relayConfigPath()} by hand`,
        ))
        .catch((e) => console.warn(`relay auto-detect failed: ${(e as Error).message}`));
  const { ensureApiLanes } = await import("../relay/api-lanes.js");
  void bootstrapped
    .then(() => ensureApiLanes())
    .then((added) => { if (added.length) console.log(`relay: added ${added.join(", ")} for the saved keys`); })
    .catch((e) => console.warn(`relay: no lane for a saved key: ${(e as Error).message}`))
    .then(() => ensureMcpWiring())
    .then(({ wired, failed }) => {
      if (wired.length) console.log(`mcp: wired vibeops into ${wired.join(", ")}`);
      for (const f of failed) console.warn(`mcp: could not wire ${f.name}: ${f.error}`);
    })
    .catch((e) => console.warn(`mcp auto-wire failed: ${(e as Error).message}`));
}

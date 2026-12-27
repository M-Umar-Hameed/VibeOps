import os from "os";
import { db } from "../db/client.js";
import { aiUsageLogs, agentSessions, tickets, knowledgeQueryLogs, embeddings } from "../db/schema.js";
import { sql, eq, gt, isNotNull, desc } from "drizzle-orm";

import { embedderTitle, getEmbedder, VOYAGE_4 } from "../knowledge/embedder.js";
import { nanoState } from "../knowledge/nano.js";
import { countOldRows } from "./knowledge.js";
import { getVaultStatus } from "../ingest/watch.js";

import { listRuns, listRunsWithHistory } from "../forge/runs.js";


type CpuSample = ReturnType<typeof os.cpus>;

// ponytail: CPU load is the delta between two os.cpus() samples, kept in memory.
let lastSample: CpuSample | null = null;
let lastAt = 0;
let lastLoad = 0;
let inflight: Promise<number> | null = null;

function sumTimes(cpus: CpuSample) {
  let idle = 0;
  let total = 0;
  for (const cpu of cpus) {
    for (const type in cpu.times) {
      total += cpu.times[type as keyof typeof cpu.times];
    }
    idle += cpu.times.idle;
  }
  return { idle, total };
}

function loadBetween(from: CpuSample, to: CpuSample): number | null {
  const a = sumTimes(from);
  const b = sumTimes(to);
  const dTotal = b.total - a.total;
  return dTotal === 0 ? null : Math.round((1 - (b.idle - a.idle) / dTotal) * 100);
}

async function takeSample(): Promise<number> {
  if (!lastSample) {
    const first = os.cpus();
    await new Promise((resolve) => setTimeout(resolve, 200));
    const second = os.cpus();
    lastSample = second;
    lastAt = Date.now();
    lastLoad = loadBetween(first, second) ?? lastLoad;
    return lastLoad;
  }
  const now = Date.now();
  if (now - lastAt < 200) return lastLoad;
  const cur = os.cpus();
  lastLoad = loadBetween(lastSample, cur) ?? lastLoad;
  lastSample = cur;
  lastAt = now;
  return lastLoad;
}

// Concurrent callers share one in-flight sample, so the first call's 200 ms wait runs once.
function sampleCpu(): Promise<number> {
  inflight ??= takeSample().finally(() => {
    inflight = null;
  });
  return inflight;
}

// ponytail: test-only reset of the CPU sample state.
export function __resetCpuSample(): void {
  lastSample = null;
  lastAt = 0;
  lastLoad = 0;
  inflight = null;
}

export async function getSystemMetrics() {
  const totalmem = os.totalmem();
  const freemem = os.freemem();
  const memoryUsed = totalmem === 0 ? 0 : Math.round(((totalmem - freemem) / totalmem) * 100);

  return {
    uptimeMs: Math.round(process.uptime() * 1000),
    cpuLoad: await sampleCpu(),
    memoryUsed
  };
}

const BOOT_TIME = new Date().toISOString();

const errorRing: { at: string; level: string; message: string }[] = [];
export function recordError(message: string): void {
  errorRing.push({ at: new Date().toISOString(), level: "error", message: message.slice(0, 2000) });
  if (errorRing.length > 50) errorRing.shift();
}

export async function getSystemLogs() {
  const logs: { at: string; level: string; message: string }[] = [];
  logs.push({ at: BOOT_TIME, level: "info", message: "Server booted" });
  logs.push(...errorRing);
  
  try {
    const runs = await listRunsWithHistory();
    for (const r of runs.slice(0, 20)) {
      logs.push({
        at: r.startedAt,
        level: "info",
        message: `Forge run ${r.id.substring(0, 8)} started (ticket: ${r.ticketId}, stage: ${r.stage})`
      });
      if (r.finishedAt) {
        logs.push({
          at: r.finishedAt,
          level: r.status === "failed" ? "error" : r.status === "interrupted" ? "warn" : "info",
          message: `Forge run ${r.id.substring(0, 8)} settled (ticket: ${r.ticketId}, status: ${r.status})`
        });
      }
    }
  } catch (e) {
    // Ignore error if runs cannot be listed
  }
  
  return logs.sort((a, b) => b.at.localeCompare(a.at)).slice(0, 50);
}

// perTicketLimit widened only by tests: fixture tickets can never crack the
// real top-10 in the shared accumulating DB.
export async function getAiUsage(perTicketLimit = 10) {
  const usageStats = await db.select({
    provider: aiUsageLogs.provider,
    model: aiUsageLogs.model,
    // The sums pass two billion after some months; as integer the whole page would fail then.
    tokens: sql<number>`cast(sum(${aiUsageLogs.tokens}) as double precision)`,
    cost: sql<number>`cast(sum(${aiUsageLogs.cost}) as double precision)`,
    estimatedTokens: sql<number>`cast(coalesce(sum(case when ${aiUsageLogs.exact} is true then 0 else ${aiUsageLogs.tokens} end), 0) as double precision)`
  }).from(aiUsageLogs).groupBy(aiUsageLogs.provider, aiUsageLogs.model);

  const agentStats = await db.select({
    agentName: agentSessions.agentName,
    status: agentSessions.status,
    count: sql<number>`cast(count(*) as integer)`
  }).from(agentSessions).where(gt(agentSessions.createdAt, sql`now() - interval '7 days'`)).groupBy(agentSessions.agentName, agentSessions.status);
  
  const perTicket = await db.select({
    ticketId: aiUsageLogs.ticketId,
    title: sql<string>`coalesce(${tickets.title}, cast(${aiUsageLogs.ticketId} as text))`,
    tokens: sql<number>`cast(sum(${aiUsageLogs.tokens}) as double precision)`,
    calls: sql<number>`cast(count(*) as integer)`
  })
  .from(aiUsageLogs)
  .leftJoin(tickets, eq(aiUsageLogs.ticketId, tickets.id))
  .where(isNotNull(aiUsageLogs.ticketId))
  .groupBy(aiUsageLogs.ticketId, tickets.title)
  .orderBy(desc(sql`sum(${aiUsageLogs.tokens})`))
  .limit(perTicketLimit);

  const totalCost = usageStats.reduce((acc, curr) => acc + ((curr.cost || 0) / 1e6), 0);
  const totalTokens = usageStats.reduce((acc, curr) => acc + Number(curr.tokens || 0), 0);

  return {
    overview: {
      totalTokens,
      totalCost,
      activeStrategy: "Cost-Optimized"
    },
    usage: usageStats,
    agents: agentStats,
    perTicket
  };
}

export async function getSystemStatus() {
  let dbStatus = "ok";
  try {
    await db.execute(sql`select 1`);
  } catch (e) {
    dbStatus = "error";
  }

  let embedderName = "unknown";
  try {
    embedderName = embedderTitle();
  } catch (e) {}

  let partsLeft = 0;
  try {
    partsLeft = await countOldRows();
  } catch (e) {}

  let watcherState = { status: "stopped", indexed: 0 };
  try {
    const v = await getVaultStatus();
    watcherState = {
      status: v.isRunning ? "running" : "stopped",
      indexed: v.indexedCount ?? 0,
    };
  } catch (e) {}

  let activeRuns = 0;
  try {
    activeRuns = listRuns().filter((r) => r.status === "running").length;
  } catch (e) {}

  const uptimeMs = process.uptime() * 1000;

  return {
    db: dbStatus,
    embedder: embedderName,
    // Whether questions get a vector. Until then only exact words are found.
    ...(getEmbedder().dim === VOYAGE_4.dim ? nanoState() : { search: "ready" as const }),
    partsLeft,
    watcher: watcherState,
    activeRuns,
    uptimeMs
  };
}

export async function getKnowledgeUsage() {
  const scope = sql<string>`case when ${knowledgeQueryLogs.projectId} is null then 'global' else 'project' end`;
  const byCaller = await db.select({
    caller: knowledgeQueryLogs.caller,
    scope,
    queries: sql<number>`cast(count(*) as integer)`,
    hits: sql<number>`cast(coalesce(sum(${knowledgeQueryLogs.hitCount}), 0) as integer)`,
  }).from(knowledgeQueryLogs).groupBy(knowledgeQueryLogs.caller, scope);

  const kindRes = await db.execute(sql`
    select kind, cast(count(*) as integer) as hits
    from knowledge_query_logs, jsonb_array_elements_text(hit_kinds) as kind
    group by kind order by hits desc`);
  const kindRows = (Array.isArray(kindRes) ? kindRes : (kindRes as { rows: unknown[] }).rows) as any[];

  const bySource = await db.select({
    kind: embeddings.sourceKind,
    documents: sql<number>`cast(count(distinct ${embeddings.sourceRef}) as integer)`,
    chunks: sql<number>`cast(count(*) as integer)`,
    newest: sql<string | null>`max(${embeddings.createdAt})`,
  }).from(embeddings).groupBy(embeddings.sourceKind);

  const [searchTotals] = await db.select({
    totalSearches: sql<number>`cast(count(*) as integer)`,
    zeroHitSearches: sql<number>`cast(count(*) filter (where ${knowledgeQueryLogs.hitCount} = 0) as integer)`,
  }).from(knowledgeQueryLogs);

  return {
    byCaller,
    byKind: kindRows.map((r: any) => ({ kind: r.kind, hits: Number(r.hits) })),
    bySource: bySource.map((r) => ({
      kind: r.kind,
      documents: Number(r.documents),
      chunks: Number(r.chunks),
      newest: r.newest == null ? null : new Date(r.newest).toISOString(),
    })),
    totalSearches: Number(searchTotals.totalSearches),
    zeroHitSearches: Number(searchTotals.zeroHitSearches),
  };
}

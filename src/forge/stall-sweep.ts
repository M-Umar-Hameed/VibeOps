import { readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { treeCpuReader } from "../runtime/proc-tree-cpu.js";
import { killTree, killPidTree } from "../relay/invoke.js";
import { forgeCommit, sandboxPath } from "./sandbox.js";
import { getTicket } from "../services/history.js";
import { listActors } from "../services/actors.js";
import { getSetting } from "../services/settings.js";
import { errorReason } from "../services/errors.js";
import { activeRuns, setCause, settle, bounce, append } from "./run-state.js";
import { isLocalAgent, loadRelayConfig, type RelayAgent } from "../relay/config.js";
import { laneKind } from "../relay/accounts.js";

// Server-side stall detector. Silence in the log, in process-tree CPU and (work
// stage) in the sandbox worktree or the worker's Claude Code transcript is the signal. Tree CPU misses commands started
// through Git Bash on Windows (its fork leaves a dead pid in the parent chain);
// the worktree fingerprint covers edit-and-test loops. A run whose log file has not grown and whose process tree used no
// CPU for its stall window is wedged (agent alive but blocked, typically on a child `npm
// test` that never exits), while a legitimately long stage narrates or runs tests
// so its clock keeps resetting. Work-stage runs use the lane's `stallWindowMs` if
// set, else 20 minutes for local lanes, else the global `forge.stallWindowMs`
// (30-minute default); plan and review stages always use the global window.
// The per-child setTimeout in invoke.ts cannot
// cover this — it dies with the API process on restart and is never re-armed for
// a reattached run (tailUntilExit only polls pidAlive), so a wedged survivor runs
// forever. Settle such runs FAILED with a reason naming the stall, save WIP
// work in the sandbox, NOT interrupted (interrupted offers resume as if nothing
// were wrong).
const DEFAULT_STALL_WINDOW_MS = 30 * 60_000;
const LOCAL_STALL_WINDOW_MS = 20 * 60_000;

export function resolveStallWindowMs(setting: string | null): number {
  const n = parseInt(setting ?? "", 10);
  return Number.isInteger(n) && n >= 1 ? n : DEFAULT_STALL_WINDOW_MS;
}

export function resolveRunStallWindowMs(
  run: { stage: string; agents: { work: string } },
  globalMs: number,
  agents?: Record<string, RelayAgent>,
): number {
  if (run.stage !== "work") return globalMs;
  const name = run.agents.work;
  const idx = name.indexOf(":");
  const bare = idx >= 0 ? name.slice(0, idx) : name;
  const own = agents && Object.hasOwn(agents, bare) ? agents[bare].stallWindowMs : undefined;
  if (own !== undefined) return own;
  return isLocalAgent(name, agents) ? LOCAL_STALL_WINDOW_MS : globalMs;
}

// Injectable so tests drive size growth without a real file. ponytail: statSync
// on the path — size, not mtime (NTFS lazily updates mtime for an open append
// handle, which the live tail's own fstatSync(size) path already works around).
export const logSizeReader = {
  read(logPath: string): number | null {
    try { return statSync(logPath).size; } catch { return null; }
  },
};

// Third activity signal: a work stage that changes its sandbox worktree is not stalled.
// Covers workers whose log stays silent until the session ends and whose commands
// escape the tree-CPU walk (Git Bash on Windows leaves a dead pid in the parent chain).
// Fingerprint = count + newest mtime of modified/untracked, non-ignored files.
// ponytail: an edit that restores a file's exact count and mtime is missed; the
// count catches deletions. Upgrade path: hash the path list if that ever matters.
export const worktreeFingerprintReader = {
  read(ticketId: string): Promise<string | null> {
    return new Promise((resolve) => {
      let cwd: string;
      try { cwd = sandboxPath(ticketId); } catch { resolve(null); return; }
      execFile("git", ["ls-files", "-m", "-o", "--exclude-standard", "-z"],
        { cwd, windowsHide: true, timeout: 10_000, maxBuffer: 16 * 1024 * 1024 },
        (err, stdout) => {
          if (err) { resolve(null); return; }
          const files = stdout.split("\0").filter(Boolean);
          let max = 0;
          for (const f of files) {
            try { max = Math.max(max, statSync(join(cwd, f)).mtimeMs); } catch { /* deleted: count still changes */ }
          }
          resolve(`${files.length}:${max}`);
        });
    });
  },
};

export function claudeProjectDirName(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/g, "-");
}

export function workerTranscriptDir(
  run: { ticketId: string; accounts?: { work?: string }; agents: { work: string } },
  agents?: Record<string, RelayAgent>,
): string {
  const name = run.agents.work;
  const idx = name.indexOf(":");
  const bare = idx >= 0 ? name.slice(0, idx) : name;
  const agent = agents && Object.hasOwn(agents, bare) ? agents[bare] : undefined;
  const kind = agent ? laneKind(agent) : undefined;
  const acct = (kind === "claude" || kind === "claude-sdk") && run.accounts?.work
    ? agent?.accounts?.find((a) => a.id === run.accounts?.work)?.configDir
    : undefined;
  const cwd = sandboxPath(run.ticketId);
  const envDir = agent?.env?.CLAUDE_CONFIG_DIR?.replace(/\{workdir\}/g, cwd);
  const configDir = acct || envDir || join(homedir(), ".claude");
  return join(configDir, "projects", claudeProjectDirName(cwd));
}

// Fourth activity signal: Claude Code appends to *.jsonl in its project dir on every tool call.
// ponytail: exact-name dir only, no Claude long-path hash truncation (sandbox paths are ~60 chars)
// and no nested subagent dirs.
export const transcriptReader = {
  read(dir: string): { size: number; mtimeMs: number } | null {
    let entries: string[];
    try { entries = readdirSync(dir); } catch { return null; }
    let size = 0;
    let mtimeMs = 0;
    let count = 0;
    for (const name of entries) {
      if (!name.endsWith(".jsonl")) continue;
      try {
        const st = statSync(join(dir, name));
        size += st.size;
        if (st.mtimeMs > mtimeMs) mtimeMs = st.mtimeMs;
        count++;
      } catch { /* deleted mid-sweep */ }
    }
    return count > 0 ? { size, mtimeMs } : null;
  },
};

// At least 1s of tree CPU since the previous sweep (60s cadence in server.ts,
// so about 1.7% of one core) counts as activity. An idle agent blocked on a
// wedged child stays under it.
const BUSY_CPU_MS = 1000;

export async function sweepStalledRuns(now: number, windowMs: number, agents?: Record<string, RelayAgent>): Promise<string[]> {
  const stalled: string[] = [];
  for (const run of activeRuns()) {
    try {
      if (run.stallReason) { setCause(run, "stall", run.stallReason); settle(run, "failed"); continue; } // pipeline never resumed after the kill (child refused to die): force terminal
      if (run.checksChild) { run.lastActivityAt = now; continue; } // checks own the run while they execute; their silence is not a stall
      const size = logSizeReader.read(run.logPath);
      if (size === null) { run.lastActivityAt ??= now; continue; }
      const cpu = run.pid != null ? treeCpuReader.read(run.pid) : null;
      const grew = run.lastLogSize === undefined || size > run.lastLogSize;
      const busy = cpu !== null && (run.lastCpuMs === undefined || cpu - run.lastCpuMs >= BUSY_CPU_MS);
      const fp = run.stage === "work" ? await worktreeFingerprintReader.read(run.ticketId).catch(() => null) : null;
      const edited = fp !== null && fp !== run.lastWorktreeFp;
      const tr = run.stage === "work" ? transcriptReader.read(workerTranscriptDir(run, agents)) : null;
      const talked = tr !== null && run.lastTranscriptSize !== undefined
        && (tr.size > run.lastTranscriptSize || tr.mtimeMs > (run.lastTranscriptMtimeMs ?? 0));
      run.lastLogSize = size;
      if (cpu !== null) run.lastCpuMs = cpu;
      if (fp !== null) run.lastWorktreeFp = fp;
      if (tr !== null) { run.lastTranscriptSize = tr.size; run.lastTranscriptMtimeMs = tr.mtimeMs; }
      if (grew || busy || edited || talked) { run.lastActivityAt = now; continue; }
      const since = run.lastActivityAt ?? now;
      const win = resolveRunStallWindowMs(run, windowMs, agents);
      if (now - since <= win) continue;
      const mins = Math.round((now - since) / 60_000);
      const iso = new Date(since).toISOString().replace(/\.\d{3}Z$/, "Z");
      const reason = `stopped by the stall timer after ${mins} minutes without activity in ${run.stage} stage (last activity ${iso})`;
      const pid = run.pid;
      const child = run.child ?? run.checksChild;
      run.stallReason = reason;
      if (child) {
        // In-process pipeline awaits this child: it WIP-commits, reports and settles (bounce lands inside the run window).
        await killTree(child);
        if (run.checksChild && run.checksChild !== child) await killTree(run.checksChild);
      } else {
        // Reattached survivor: no pipeline left to save its work. tailUntilExit holds off settling while stallReason is set.
        try {
          if (pid) await killPidTree(pid);
          let note = "";
          if (run.stage === "work" && await forgeCommit(run.ticketId, `WIP (stalled) ${(await getTicket(run.ticketId)).title}`)) note = "\n\n[forge: uncommitted work was saved to the sandbox branch as a WIP commit; promote or discard after review]";
          const admin = (await listActors()).find((a) => a.role === "admin");
          if (admin) await bounce(run, admin.id, reason, note);
          else append(run, `\nforge: ${reason}\n`);
        } finally { setCause(run, "stall", reason); settle(run, "failed"); }
      }
      stalled.push(run.id);
    } catch (e) {
      // One run's failure must never abort the sweep and starve every other run of
      // judgement (root cause of incident 6e3dcc32: a throwing sweep body under the
      // .catch(()=>{}) in server.ts made a wedged run immortal). Surface and continue.
      console.warn(`forge: stall sweep skipped run ${run.id}: ${errorReason(e)}`);
    }
  }
  return stalled;
}

// Production entry: read the configured window and sweep once. Wired to a server
// interval (see src/api/server.ts).
export async function sweepStalledRunsWithConfig(now = Date.now()): Promise<string[]> {
  const windowMs = resolveStallWindowMs(await getSetting("forge.stallWindowMs"));
  let agents: Record<string, RelayAgent> | undefined;
  try { agents = loadRelayConfig().agents; } catch { /* no relay.json: legacy local-name fallback, global window */ }
  return sweepStalledRuns(now, windowMs, agents);
}

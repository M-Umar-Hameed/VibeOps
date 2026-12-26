import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { like } from "drizzle-orm";
import { db } from "../db/client.js";
import { settings } from "../db/schema.js";
import { deleteSetting, setSetting } from "../services/settings.js";
import { endLeftOver, startTimeReader } from "../runtime/proc-start.js";
import { emitEvent } from "../api/events.js";
import { errorReason } from "../services/errors.js";
import { turnEnv } from "./agent.js";
import { dropTestHome } from "../relay/invoke.js";
import { newTestHome } from "../runtime/test-home.js";
import { killProcessTree, resolveRunShell, type LoopTool } from "./file-tools.js";
import { decide, type Decision } from "./gate.js";
import { portHeldByTree } from "./port-owner.js";

const MAX_PER_CHAT = 3;
const MAX_TOTAL = 8;
const OUTPUT_CAP = 200 * 1024;
const OUTPUT_LINES = 200;
const START_WAIT_MS = 5_000;
const START_ADDR_DRAIN_MS = 50;
const IDLE_LIMIT_MS = 60 * 60_000;
const SWEEP_INTERVAL_MS = 60_000;
const SETTINGS_PREFIX = "chat.program.";
const ADDRESS_RE = /https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0):(\d+)/gi;

type ProgramEntry = {
  id: string;
  sessionId: string;
  name: string;
  command: string;
  child: ChildProcess;
  state: "running" | "exited";
  exitCode: number | null;
  startedAt: number;
  output: string;
  addresses: string[];
  settingsKey: string;
  done: Promise<void>;
};

export type ChatProgramInfo = {
  name: string;
  command: string;
  state: "running" | "exited";
  startedAt: number;
  exitCode?: number | null;
  address?: string;
};

export type ProgramCtx = {
  sessionId: string;
  turnId: string;
  copyDir: string;
  ask?: (tool: string, input: unknown) => Promise<Decision>;
};

type SavedProgram = { pid: number; at: number; start: string | null };

const sessions = new Map<string, Map<string, ProgramEntry>>();
const lastTurnAt = new Map<string, number>();
let sweepTimer: NodeJS.Timeout | undefined;

function ensureSweepTimer() {
  if (sweepTimer) return;
  sweepTimer = setInterval(() => {
    void sweepPrograms().catch((e) => console.warn(`chat: program sweep failed: ${errorReason(e)}`));
  }, SWEEP_INTERVAL_MS);
  sweepTimer.unref();
}

function isObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function extractAddresses(text: string): string[] {
  return [...new Set([...text.matchAll(ADDRESS_RE)].map((m) => `http://localhost:${m[1]}`))];
}

function lastLines(text: string, n: number): string {
  if (!text) return "";
  const lines = text.replace(/\r?\n$/, "").split(/\r?\n/);
  return lines.slice(-n).join("\n");
}

function formatDuration(startedAt: number, now = Date.now()): string {
  const s = Math.max(0, Math.floor((now - startedAt) / 1000));
  const m = Math.floor(s / 60);
  return m > 0 ? `${m}m ${s % 60}s` : `${s}s`;
}

function defaultName(command: string, existing: Map<string, ProgramEntry>): string {
  const base = command
    .trim()
    .replace(/\s+/g, " ")
    .replace(/[/\\?#%]+/g, "-")
    .slice(0, 24)
    .replace(/^-+|-+$/g, "") || "program";
  if (!existing.has(base)) return base;
  for (let i = 2; ; i++) {
    const candidate = `${base}-${i}`;
    if (!existing.has(candidate)) return candidate;
  }
}

function countRunning(sessionId?: string): number {
  if (sessionId !== undefined) {
    const map = sessions.get(sessionId);
    if (!map) return 0;
    let n = 0;
    for (const e of map.values()) if (e.state === "running") n++;
    return n;
  }
  let n = 0;
  for (const map of sessions.values()) {
    for (const e of map.values()) if (e.state === "running") n++;
  }
  return n;
}

function notify(sessionId: string) {
  emitEvent("chat.changed", { id: sessionId });
}

function entryInfo(e: ProgramEntry): ChatProgramInfo {
  return {
    name: e.name,
    command: e.command,
    state: e.state,
    startedAt: e.startedAt,
    ...(e.state === "exited" ? { exitCode: e.exitCode } : {}),
    ...(e.addresses.length ? { address: e.addresses[0] } : {}),
  };
}

function formatStartReply(e: ProgramEntry): string {
  const head = [
    `program "${e.name}" ${e.state === "running" ? "running" : `exited ${e.exitCode ?? "unknown"}`}`,
    e.addresses.length ? `addresses: ${e.addresses.join(", ")}` : "",
  ].filter(Boolean).join(" | ");
  const out = lastLines(e.output, OUTPUT_LINES);
  return out ? `${head}\n${out}` : head;
}

function formatList(sessionId: string): string {
  const list = listPrograms(sessionId);
  if (!list.length) return "no programs in this chat";
  const now = Date.now();
  return list.map((p) => {
    const state = p.state === "running" ? "running" : `exited ${p.exitCode ?? "unknown"}`;
    const parts = [p.name, state, formatDuration(p.startedAt, now)];
    if (p.address) parts.push(p.address);
    return parts.join(" | ");
  }).join("\n");
}

function removeEntry(entry: ProgramEntry) {
  const map = sessions.get(entry.sessionId);
  if (!map) return;
  if (map.get(entry.name) === entry) map.delete(entry.name);
  if (!map.size) sessions.delete(entry.sessionId);
}

/** Is `origin` (http://localhost:<port> or 127.0.0.1) a port of a running program that this chat started? "unknown": ask the owner. */
export async function ownProgramOrigin(sessionId: string, origin: string): Promise<"yes" | "no" | "unknown"> {
  let url: URL;
  try { url = new URL(origin); } catch { return "no"; }
  if (url.protocol !== "http:" || !url.port || url.origin !== origin || !["localhost", "127.0.0.1"].includes(url.hostname)) return "no";
  const port = Number(url.port);
  let unknown = false;
  for (const e of sessions.get(sessionId)?.values() ?? []) {
    if (e.state !== "running" || !e.child.pid) continue;
    if (![...e.output.matchAll(ADDRESS_RE)].some((m) => Number(m[1]) === port)) continue;
    const held = await portHeldByTree(e.child.pid, port);
    if (held === "yes") return "yes";
    if (held === "unknown") unknown = true;
  }
  return unknown ? "unknown" : "no";
}

export function touchPrograms(sessionId: string, now = Date.now()): void {
  lastTurnAt.set(sessionId, now);
}

export function listPrograms(sessionId: string): ChatProgramInfo[] {
  const map = sessions.get(sessionId);
  if (!map) return [];
  return [...map.values()].map(entryInfo);
}

export function programOutput(sessionId: string, name: string): string | undefined {
  const entry = sessions.get(sessionId)?.get(name);
  if (!entry) return undefined;
  return lastLines(entry.output, OUTPUT_LINES);
}

export async function stopProgram(sessionId: string, name: string): Promise<boolean> {
  const entry = sessions.get(sessionId)?.get(name);
  if (!entry) return false;
  await killProcessTree(entry.child);
  await entry.done;
  removeEntry(entry);
  await deleteSetting(entry.settingsKey).catch(() => {});
  notify(sessionId);
  return true;
}

export async function stopSessionPrograms(sessionId: string): Promise<void> {
  const map = sessions.get(sessionId);
  if (!map) {
    lastTurnAt.delete(sessionId);
    return;
  }
  const entries = [...map.values()];
  sessions.delete(sessionId);
  lastTurnAt.delete(sessionId);
  await Promise.all(entries.map(async (entry) => {
    await killProcessTree(entry.child);
    await entry.done;
    await deleteSetting(entry.settingsKey).catch(() => {});
  }));
  notify(sessionId);
}

export async function stopAllPrograms(): Promise<void> {
  const ids = [...sessions.keys()];
  await Promise.all(ids.map((id) => stopSessionPrograms(id)));
}

export async function sweepPrograms(now = Date.now()): Promise<number> {
  const stale: string[] = [];
  for (const [sid, map] of sessions) {
    let earliest = Infinity;
    let hasRunning = false;
    for (const e of map.values()) {
      if (e.state === "running") {
        hasRunning = true;
        if (e.startedAt < earliest) earliest = e.startedAt;
      }
    }
    if (!hasRunning) continue;
    const touched = lastTurnAt.get(sid) ?? earliest;
    if (now - touched >= IDLE_LIMIT_MS) stale.push(sid);
  }
  for (const sid of stale) await stopSessionPrograms(sid);
  return stale.length;
}

// Crash recovery: settings rows under chat.program.* hold pid/start time because
// meta.proc on a message row only holds one pair and is cleared when a turn ends.
export async function endLeftOverPrograms(): Promise<number> {
  const rows = await db.select({ key: settings.key, value: settings.value }).from(settings)
    .where(like(settings.key, `${SETTINGS_PREFIX}%`));
  let ended = 0;
  for (const row of rows) {
    try {
      const saved = JSON.parse(row.value) as SavedProgram;
      if (saved && Number.isInteger(saved.pid) && saved.pid > 0) {
        if (process.platform === "win32") {
          ended += await endLeftOver(saved.pid, saved.at);
        } else if (saved.start && startTimeReader.read(saved.pid) === saved.start) {
          try {
            process.kill(-saved.pid, "SIGKILL");
            ended++;
          } catch {}
        }
      }
    } catch (e) {
      console.warn(`chat: could not end left over program (${row.key}): ${errorReason(e)}`);
    }
    await deleteSetting(row.key).catch(() => {});
  }
  return ended;
}

async function startProgram(ctx: ProgramCtx, command: string, requestedName?: string): Promise<string> {
  const shell = resolveRunShell();
  const ask = ctx.ask ?? ((tool, input) => decide({ sessionId: ctx.sessionId, turnId: ctx.turnId, tool, input }));
  const d = await ask(shell.gateTool, { command });
  if (d.kind === "refuse") return d.text;

  if (countRunning(ctx.sessionId) >= MAX_PER_CHAT) {
    return `refused: at most ${MAX_PER_CHAT} programs can run per chat; stop one first`;
  }
  if (countRunning() >= MAX_TOTAL) {
    return `refused: at most ${MAX_TOTAL} programs can run in total; stop one first`;
  }

  let map = sessions.get(ctx.sessionId);
  if (!map) {
    map = new Map();
    sessions.set(ctx.sessionId, map);
  }

  let name: string;
  if (requestedName !== undefined) {
    const trimmed = requestedName.trim();
    if (!trimmed || /[/\\?#%]/.test(trimmed)) {
      return "invalid name: must be non-empty and must not contain /, \\, ?, # or %";
    }
    if (map.get(trimmed)?.state === "running") {
      return `refused: program "${trimmed}" is already running in this chat`;
    }
    name = trimmed;
  } else {
    name = defaultName(command, map);
  }

  // A program outlives its turn, so it keeps its own home until it is ended.
  const home = newTestHome();
  let child: ChildProcess;
  try {
    const env = turnEnv(ctx.copyDir, false, home);
    if (env.VIBEOPS_OWN_TMP) mkdirSync(env.VIBEOPS_OWN_TMP, { recursive: true });
    child = spawn(shell.bin, shell.args(command), {
      cwd: ctx.copyDir,
      env,
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (e) {
    dropTestHome(home);
    return `failed: could not start program: ${(e as Error).message}`;
  }

  const id = randomUUID();
  const startedAt = Date.now();
  const settingsKey = `${SETTINGS_PREFIX}${id}`;
  const startMark = child.pid ? startTimeReader.read(child.pid) : null;
  if (child.pid) {
    const saved: SavedProgram = { pid: child.pid, at: startedAt, start: startMark };
    await setSetting(settingsKey, JSON.stringify(saved)).catch((e) => {
      console.warn(`chat: could not persist program pid: ${errorReason(e)}`);
    });
  }

  let resolveDone!: () => void;
  const done = new Promise<void>((r) => { resolveDone = r; });

  const entry: ProgramEntry = {
    id,
    sessionId: ctx.sessionId,
    name,
    command,
    child,
    state: "running",
    exitCode: null,
    startedAt,
    output: "",
    addresses: [],
    settingsKey,
    done,
  };

  map.set(name, entry);
  touchPrograms(ctx.sessionId, startedAt);
  ensureSweepTimer();
  notify(ctx.sessionId);

  let settledWait = false;
  let settleWait!: () => void;
  let waitTimer: NodeJS.Timeout | undefined;
  let addrTimer: NodeJS.Timeout | undefined;
  const waitDone = new Promise<void>((resolve) => {
    settleWait = () => {
      if (settledWait) return;
      settledWait = true;
      if (waitTimer) clearTimeout(waitTimer);
      if (addrTimer) clearTimeout(addrTimer);
      resolve();
    };
    waitTimer = setTimeout(settleWait, START_WAIT_MS);
    waitTimer.unref();
  });

  const onChunk = (chunk: Buffer) => {
    const text = chunk.toString("utf8");
    entry.output += text;
    if (entry.output.length > OUTPUT_CAP) {
      entry.output = entry.output.slice(-OUTPUT_CAP);
    }
    const found = extractAddresses(entry.output.slice(-Math.max(text.length + 64, 256)));
    let added = false;
    for (const addr of found) {
      if (!entry.addresses.includes(addr)) {
        entry.addresses.push(addr);
        added = true;
      }
    }
    if (added) {
      notify(ctx.sessionId);
      if (!settledWait && !addrTimer) {
        addrTimer = setTimeout(settleWait, START_ADDR_DRAIN_MS);
        addrTimer.unref();
      }
    }
  };

  const finish = (code: number | null) => {
    if (entry.state === "exited") return;
    entry.state = "exited";
    entry.exitCode = code;
    dropTestHome(home);
    void deleteSetting(entry.settingsKey).catch(() => {});
    notify(ctx.sessionId);
    settleWait();
    resolveDone();
  };

  child.stdout?.on("data", onChunk);
  child.stderr?.on("data", onChunk);
  child.on("error", (e) => {
    entry.output += `\n${e.message}`;
    if (entry.output.length > OUTPUT_CAP) entry.output = entry.output.slice(-OUTPUT_CAP);
    finish(null);
  });
  child.on("close", (code) => finish(code));
  child.on("exit", (code) => {
    // Allow brief drain so stdout/stderr trailing bytes arrive before resolving.
    setTimeout(() => finish(code), START_ADDR_DRAIN_MS).unref();
  });

  await waitDone;
  return formatStartReply(entry);
}

export async function runProgram(ctx: ProgramCtx, args: unknown): Promise<string> {
  if (!isObj(args) || typeof args.action !== "string") {
    return "program needs {action: 'start'|'output'|'stop'|'list', command?, name?}";
  }
  switch (args.action) {
    case "start": {
      if (typeof args.command !== "string" || !args.command.trim()) {
        return "program start needs {action: 'start', command, name?}";
      }
      const name = typeof args.name === "string" ? args.name : undefined;
      return startProgram(ctx, args.command, name);
    }
    case "output": {
      if (typeof args.name !== "string" || !args.name.trim()) {
        return "program output needs {action: 'output', name}";
      }
      const out = programOutput(ctx.sessionId, args.name.trim());
      if (out === undefined) return `no program "${args.name.trim()}" in this chat`;
      return out || "(no output yet)";
    }
    case "stop": {
      if (typeof args.name !== "string" || !args.name.trim()) {
        return "program stop needs {action: 'stop', name}";
      }
      const ok = await stopProgram(ctx.sessionId, args.name.trim());
      if (!ok) return `no program "${args.name.trim()}" in this chat`;
      return `stopped "${args.name.trim()}"`;
    }
    case "list":
      return formatList(ctx.sessionId);
    default:
      return "program needs {action: 'start'|'output'|'stop'|'list', command?, name?}";
  }
}

export function buildProgramTool(opts: ProgramCtx): LoopTool {
  return {
    name: "program",
    description: "Start, read output of, list, or stop a long-running program (dev server, watcher) in the chat's copy.",
    gated: true,
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["start", "output", "stop", "list"] },
        command: { type: "string" },
        name: { type: "string" },
      },
      required: ["action"],
    },
    run: (args) => runProgram(opts, args),
  };
}

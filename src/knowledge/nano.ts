// The server side of nano-worker.ts: one child process, one text at a time, questions before documents.
import { fork, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { constants, setPriority } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";

type Kind = "query" | "document";
type Job = { text: string; as: Kind; resolve: (v: number[]) => void; reject: (e: Error) => void };
type Reply = { ready?: true; vec?: Float32Array; error?: string };

const IDLE_MS = 30 * 60_000;
// Below the 3 s after which scripts/recall-hook.mjs gives up: it still gets the rules and the exact words.
const WAIT_MS = 2_500;
const PATIENCE_MS = 10_000;
const jobs: Job[] = [];
let child: ChildProcess | null = null;
let current: Job | null = null;
let starting = false;
let stopped = false;
let idle: NodeJS.Timeout | undefined;
let patience: NodeJS.Timeout | undefined;
let waitMs = WAIT_MS;
let idleMs = IDLE_MS;
let patienceMs = PATIENCE_MS;
let workerFile: string | undefined;

// For the status page. The first load can be a download of 243 MB.
type NanoState = { search: "loading" | "ready" | "failed"; searchError?: string };
let state: NanoState = { search: "loading" };
export const nanoState = (): NanoState => state;

export function resolveEmbedThreads(raw: string | null): number {
  const n = Math.floor(Number(raw));
  return raw !== null && Number.isFinite(n) ? Math.min(6, Math.max(1, n)) : 2;
}

async function threadSetting(): Promise<number> {
  try {
    const { getSetting } = await import("../services/settings.js");
    return resolveEmbedThreads(await getSetting("knowledge.embedThreads"));
  } catch {
    return resolveEmbedThreads(null);
  }
}

// Documents step back for a game or a build. While all cores are busy Windows gives such a process no time at all, so
// a question, what is in its way and a document that takes long run like every other program.
function setUrgent(on: boolean): void {
  const { PRIORITY_NORMAL, PRIORITY_BELOW_NORMAL } = constants.priority;
  try { if (child?.pid) setPriority(child.pid, on ? PRIORITY_NORMAL : PRIORITY_BELOW_NORMAL); } catch { /* it stays as it is */ }
}

// Packaged: nano-worker.mjs sits next to server.mjs (scripts/build-server.mjs). Source: the .ts under the tsx loader.
function start(threads: number): void {
  let file = workerFile ?? fileURLToPath(new URL("./nano-worker.mjs", import.meta.url));
  if (!existsSync(file)) file = fileURLToPath(new URL("./nano-worker.ts", import.meta.url));
  // Not an object literal in the call: the types of fork lack windowsHide, which it hands to spawn.
  const options = {
    execArgv: file.endsWith(".ts") ? ["--import", pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href] : [],
    serialization: "advanced" as const,
    windowsHide: true,
    stdio: ["ignore", "inherit", "inherit", "ipc"] as ("ignore" | "inherit" | "ipc")[],
    env: { ...process.env, VIBEOPS_EMBED_THREADS: String(threads) },
  };
  const c = fork(file, [], options);
  child = c;
  let loaded = false;
  const ended = (why: string | number) => {
    if (c !== child) return;
    child = null;
    if (!loaded) state = { search: "failed", searchError: `the process of the model ended (${why})` };
    current?.reject(new Error(`local embedding process ended (${why})`));
    current = null;
    void next();
  };
  c.on("exit", (code, signal) => ended(code ?? signal ?? "unknown"));
  c.on("error", (e) => ended(e.message));
  c.on("message", ({ ready: isReady, vec, error }: Reply) => {
    if (c !== child) return;
    if (isReady) { loaded = true; state = { search: "ready" }; return; }
    if (error && !loaded) state = { search: "failed", searchError: error };
    if (vec) current?.resolve(Array.from(vec));
    else current?.reject(new Error(`local embedding failed: ${error}`));
    current = null;
    void next();
  });
}

// An idle child must not keep a command line run alive.
function hold(busy: boolean): void {
  if (busy) { child?.ref(); child?.channel?.ref(); }
  else { child?.unref(); child?.channel?.unref(); }
}

async function next(): Promise<void> {
  if (current || starting) return;
  clearTimeout(idle);
  clearTimeout(patience);
  if (!jobs.length) {
    hold(false);
    if (child) idle = setTimeout(kill, idleMs).unref();
    return;
  }
  if (!child) {
    starting = true;
    const threads = await threadSetting();
    starting = false;
    // The wait time or stopNano can have emptied the list meanwhile.
    if (jobs.length && !child) {
      try { start(threads); }
      catch (e) { jobs.shift()!.reject(new Error(`local embedding process did not start: ${(e as Error).message}`)); }
    }
    return next();
  }
  const question = jobs.findIndex((j) => j.as === "query");
  [current] = jobs.splice(Math.max(question, 0), 1);
  hold(true);
  setUrgent(current.as === "query");
  patience = setTimeout(() => setUrgent(true), patienceMs).unref();
  // A send that fails is followed by the exit of the child.
  child.send({ text: current.text, as: current.as }, () => {});
}

function kill(): void {
  clearTimeout(idle);
  clearTimeout(patience);
  const c = child;
  child = null;
  c?.ref();
  c?.kill();
}

export function embedNano(text: string, as: Kind, ms = waitMs): Promise<number[]> {
  return new Promise((resolve, reject) => {
    if (stopped) return reject(new Error("local embedding stopped"));
    const job: Job = {
      text,
      as,
      resolve: (v) => { clearTimeout(timer); resolve(v); },
      reject: (e) => { clearTimeout(timer); reject(e); },
    };
    // Only a question has a time limit: a document waits for the download or load, and a failed one comes back as an error.
    const timer = as !== "query" ? undefined : setTimeout(() => {
      const i = jobs.indexOf(job);
      if (i >= 0) jobs.splice(i, 1);
      job.reject(new Error("the local embedding model is not ready"));
    }, ms).unref();
    jobs.push(job);
    if (as === "query") setUrgent(true);
    void next();
  });
}

// Resolves when the child is gone: the updater must be able to replace node.exe.
export async function stopNano(): Promise<void> {
  stopped = true;
  for (const job of [...jobs.splice(0), ...(current ? [current] : [])]) job.reject(new Error("local embedding stopped"));
  current = null;
  const c = child;
  const gone = c && c.exitCode === null && c.signalCode === null ? new Promise((r) => c.once("exit", r)) : null;
  kill();
  await gone;
}

export function configureNanoForTest(opts: { worker?: string; waitMs?: number; idleMs?: number; patienceMs?: number } = {}): void {
  void stopNano();
  stopped = false;
  state = { search: "loading" };
  workerFile = opts.worker;
  waitMs = opts.waitMs ?? WAIT_MS;
  idleMs = opts.idleMs ?? IDLE_MS;
  patienceMs = opts.patienceMs ?? PATIENCE_MS;
}

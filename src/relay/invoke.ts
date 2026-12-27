import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeFile, unlink, rm } from "node:fs/promises";
import { existsSync, mkdirSync, openSync, readSync, fstatSync, closeSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join, dirname } from "node:path";
import type { RelayAgent, PromptDelivery } from "./config.js";
import { endsCollector, keepEnds } from "./output.js";
import { pidAlive } from "../db/lifecycle.js";
import { winCommand } from "./win-bin.js";
import { workRoleRefusal } from "./doctor.js";
import { loadWall, wallCmd, denyOnlyCmd, agyDenyCmd, agyFirewallHookCommand, ALLOW_COMMAND_ENV } from "./wall.js";
import { withAgyHook, needsAgyHook, type AgyHookOptions } from "../forge/agy-hook.js";
import { registerEnvSecrets } from "../forge/redact.js";
import { chooseAccount, allExhaustedResult, settleAccountResult, laneKind, noLogins } from "./accounts.js";
import { agentBaseEnv, preferLogin } from "./provider-keys.js";
import { dropNotice, parseUsageJson } from "./usage-json.js";
import { claudeProjectDirName, followSession } from "./claude-session.js";
import { guard } from "./risk.js";
import { killBelow } from "./process-tree.js";
import { localServerUrl } from "../runtime/port.js";
import { homeTemp, newTestHome, releaseTestHome } from "../runtime/test-home.js";

const OUTPUT_CAP = 100_000;
const DEFAULT_TIMEOUT_MS = 30 * 60_000;
// Local models read prompts at a few hundred tokens/s, so one step can run past 30 minutes; the stall sweep still kills a silent one.
const LOCAL_TIMEOUT_MS = 2 * 60 * 60_000;

export function agentTimeoutMs(agent: RelayAgent): number {
  return agent.timeoutMs ?? (agent.local ? LOCAL_TIMEOUT_MS : DEFAULT_TIMEOUT_MS);
}

// Not awaited: a process that outlives its stage can hold a file in there, and that must not delay the result.
// Retries multiply per folder level, so one is enough. Pass only a path made here, never env.VIBEOPS_HOME.
// A file still held is tried again after 1, 5, 30 and 120 seconds; the sweep of leftovers gets what is still there after that.
const DROP_RETRY_MS = [1_000, 5_000, 30_000, 120_000];
export function dropTestHome(dir: string, attempt = 0): void {
  if (attempt === 0) releaseTestHome(dir);
  void rm(dir, { recursive: true, force: true }).catch((e) => {
    if (attempt >= DROP_RETRY_MS.length) {
      console.warn(`test home not removed: ${dir} (${(e as Error).message})`);
      return;
    }
    setTimeout(() => dropTestHome(dir, attempt + 1), DROP_RETRY_MS[attempt]).unref();
  });
}
const KILL_TIMEOUT_MS = 10_000;
const EXIT_DRAIN_MS = 2_000;
// Windows caps a full command line near 32767 chars; a {prompt} arg past that
// makes spawn throw ENAMETOOLONG (measured: ok at 32000, throws at 40000). Keep
// headroom for the exe path and per-arg quoting. POSIX limits are far higher, so
// this only triggers the stdin fallback earlier there, which is harmless.
const ARGV_SAFE_LIMIT = 30_000;
// ponytail: conservative estimate for quotes re-escaped when hosted; only effect is an earlier stdin fallback.
const cmdLineLength = (argv: string[]): number => argv.reduce((n, x) => n + x.length + 3 + 4 * (x.split('"').length - 1), 0);
// How long the liveness poll waits for Node to reap a vanished child and report
// its exit status before declaring failure. Generous: a wrong "failed" on a
// successful run is worse than settling a truly-lost child a second later.
const EXIT_REAP_GRACE_MS = 5_000;

// Incident 2026-10-14: on Windows 11 with Windows Terminal as default terminal,
// detached children with inherited fd stdio receive no console from libuv. Every
// console child the agent spawns gets a new console that svchost hands to Windows
// Terminal, flashing windows and leaking OpenConsole.exe / conhost.exe (~1,650
// leaked in 50 min until desktop heap exhaustion and 0xc0000142 failures).
// Spawning the agent under a small detached host via pipes + windowsHide gives
// the agent CREATE_NO_WINDOW — a single hidden console that all its children share.
const CONSOLE_HOST_JS =
  `const{spawn}=require("child_process");const[,f,file,...args]=process.argv;` +
  `const c=spawn(file,args,{stdio:[f[1]==="1"?"pipe":"ignore","pipe","pipe"],windowsHide:true,windowsVerbatimArguments:f[0]==="1"});` +
  `if(c.stdin){c.stdin.on("error",()=>{});process.stdin.pipe(c.stdin);}` +
  `c.stdout.on("data",(d)=>process.stdout.write(d));c.stderr.on("data",(d)=>process.stderr.write(d));` +
  `c.on("error",(e)=>{process.stderr.write("\\n[forge: agent could not be started: "+e.message+"]\\n");process.exit(1);});` +
  `c.on("exit",(code)=>setTimeout(()=>process.exit(code??1),${EXIT_DRAIN_MS}).unref());` +
  `c.on("close",(code)=>process.exit(code??1));`;

// exitCode/signal/stderrTail say WHY a failed stage died; ok and output are unchanged.
export type AgentResult = { ok: boolean; output: string; usage?: { tokens: number; cost: number }; account?: string; limit?: { until: string }; exitCode?: number | null; signal?: string | null; stderrTail?: string; timedOut?: boolean };

export type TimeoutExtension = {
  windowMs: number;
  capMs: number;
  sample: () => Promise<string | null>;
  progressed: (sampled: string | null) => Promise<boolean>;
  onExtend: (info: { grantMs: number; totalMs: number }) => void;
};

// The time limit of a stage. It follows the progress of the work when the caller says how to see it. Returns its end.
export function startTimeLimit(agent: RelayAgent, onTimeout: (elapsedMs: number) => void): () => void {
  const timeoutMs = agentTimeoutMs(agent);
  const extend = (agent as RelayAgent & { extendTimeout?: TimeoutExtension }).extendTimeout;
  let over = false;
  let timer: NodeJS.Timeout | undefined;
  let sampleTimer: NodeJS.Timeout | undefined;
  if (!extend || extend.windowMs <= 0) {
    timer = setTimeout(() => onTimeout(timeoutMs), timeoutMs);
  } else {
    const start = Date.now();
    let deadline = timeoutMs;
    let sampled: string | null = null;
    let sampling: Promise<void> | undefined;
    const arm = () => {
      const now = Date.now() - start;
      sampling = undefined;
      sampleTimer = setTimeout(() => {
        sampling = Promise.resolve().then(() => extend.sample()).then((v) => { sampled = v; }, () => { sampled = null; });
      }, Math.max(0, deadline - extend.windowMs - now));
      timer = setTimeout(async () => {
        if (over) return;
        if (sampling) await sampling;
        if (over) return;
        let ok = false;
        try { ok = await extend.progressed(sampled); } catch { ok = false; }
        if (over) return;
        const elapsed = Date.now() - start;
        const remaining = extend.capMs - elapsed;
        if (ok && remaining > 0) {
          const grantMs = Math.min(extend.windowMs, remaining);
          deadline += grantMs;
          extend.onExtend({ grantMs, totalMs: deadline });
          arm();
        } else {
          onTimeout(elapsed);
        }
      }, Math.max(0, deadline - now));
    };
    arm();
  }
  return () => {
    over = true;
    clearTimeout(timer);
    clearTimeout(sampleTimer);
  };
}

// Pure: only replaces placeholders present as keys in `vars`; anything else
// in the cmd array passes through untouched.
export function substituteCmd(cmd: string[], vars: Record<string, string>): string[] {
  return cmd.map((part) =>
    Object.entries(vars).reduce((acc, [key, value]) => acc.split(`{${key}}`).join(value), part),
  );
}

// Resolves only once the process has actually exited, so callers can await
// termination before deleting files the tree still holds open (Windows EPERM).
// Bound lives HERE, in the kill path: a process that refuses to die logs and
// releases the awaiter instead of hanging the run forever. Common case resolves
// on the "exit" event, not the timer — the deadline is not a disguised sleep.
export function killTree(child: ChildProcess): Promise<void> {
  if (!child.pid) return Promise.resolve();
  // Already dead: "exit" will never fire again, so awaiting it would hang.
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  if (process.platform === "win32") {
    spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
  } else {
    killBelow(child.pid);
    child.kill("SIGKILL");
  }
  return new Promise((resolve) => {
    const done = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => {
      console.warn(`forge: killTree pid ${child.pid} did not exit within ${KILL_TIMEOUT_MS}ms`);
      done();
    }, KILL_TIMEOUT_MS);
    timer.unref();
    child.once("exit", done);
  });
}

// Kills an adopted process tree by PID (used when reattached runs have no ChildProcess handle).
// Confirms death by polling pidAlive rather than waiting for an exit event that will never fire.
export async function killPidTree(pid: number, timeoutMs = KILL_TIMEOUT_MS): Promise<void> {
  if (!pidAlive(pid)) return;
  if (process.platform === "win32") {
    spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true });
  } else {
    killBelow(pid);
    try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
  }
  const start = Date.now();
  while (pidAlive(pid)) {
    if (Date.now() - start > timeoutMs) {
      console.warn(`forge: killPidTree pid ${pid} did not exit within ${timeoutMs}ms`);
      break;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
}

export function filterClaudeStderr(text: string): string {
  const lines = text.split(/\r?\n/);
  const kept: string[] = [];
  for (const line of lines) {
    const t = line.trim();
    if (!t) continue;
    if (/^Warning:/i.test(t)) continue;
    if (/^Permission (?:deny|allow) rule/i.test(t)) continue;
    if (/has a :\* that is not at the end/i.test(t)) continue;
    if (/no stdin data received/i.test(t)) continue;
    if (/telemetry/i.test(t)) continue;
    kept.push(line);
  }
  return kept.length > 0 ? kept.join("\n") + "\n" : "";
}

export function buildLocalBaseEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) {
    if (/^(CLAUDE|ANTHROPIC)/i.test(k)) continue;
    out[k] = v;
  }
  // Small models ignore "read only what you need" and pull 100 KB files whole, which thrashes autocompact.
  // Over this cap Claude Code's Read refuses and tells the model to use offset/limit; a lane's own env can override it.
  out.CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS = "8000";
  return out;
}

export type ChatRunOptions = {
  env: Record<string, string>;
  hook?: AgyHookOptions;
  hookCommand?: () => string;
  promptFile?: string;
};

// Every agy run gets the firewall hook here, so no caller can skip it. The existsSync guard keeps the install from creating a missing workdir; runAgentInner still reports that case.
export async function runAgent(
  agent: RelayAgent, prompt: string, workdir: string,
  onData?: (chunk: string) => void,
  onSpawn?: (child: ChildProcess) => void,
  logPath?: string,
  chat?: ChatRunOptions,
): Promise<AgentResult> {
  if (!needsAgyHook(agent.cmd) || !existsSync(workdir)) return runAgentInner(agent, prompt, workdir, onData, onSpawn, logPath, chat);
  return withAgyHook(
    agent.cmd,
    workdir,
    chat?.hookCommand ?? agyFirewallHookCommand,
    () => runAgentInner(agent, prompt, workdir, onData, onSpawn, logPath, chat),
    chat?.hook,
  );
}

async function runAgentInner(
  agent: RelayAgent, prompt: string, workdir: string,
  onData?: (chunk: string) => void,
  onSpawn?: (child: ChildProcess) => void,
  logPath?: string,
  chat?: ChatRunOptions,
): Promise<AgentResult> {
  // Windows reports a missing cwd as "spawn <exe> ENOENT", which blames the binary
  // (incident: council 118ebebf). Name the real cause instead.
  if (!existsSync(workdir)) {
    const msg = `\n[forge: agent could not be started: working folder does not exist: ${workdir}]\n`;
    onData?.(msg);
    return { ok: false, output: msg };
  }

  const refused = agent.write === true ? workRoleRefusal(agent.cmd[0]) : undefined;
  if (refused) {
    const msg = `\n[forge: ${refused}]\n`;
    onData?.(msg);
    return { ok: false, output: msg };
  }

  const wall = await loadWall(agent.projectId, agent.write === true, workdir);
  let cmd = wall.on ? wallCmd(agent.cmd, wall.allowed, agent.write === true, agent.addDirs, agent.liftedRules) : denyOnlyCmd(agent.cmd, agent.liftedRules);
  cmd = agyDenyCmd(cmd, agent.liftedRules);
  const kind = laneKind(agent);
  const exact = agent.usage === "exact";
  if (exact && (kind === "claude" || kind === "agy") && !cmd.includes("--output-format")) cmd = [...cmd, "--output-format", "json"];

  const promptFile = chat?.promptFile ?? join(tmpdir(), `vibeops-relay-${randomUUID()}.txt`);
  // Declared delivery wins while the cmd still carries its placeholder. The wall
  // strips {prompt}/{promptFile} from claude, and a declared delivery left with
  // no placeholder would send the prompt nowhere, so it falls through. Undeclared
  // falls back to the placeholders the cmd carries, which is what every
  // pre-existing config relies on.
  const carries = (tok: string) => cmd.some((p) => p.includes(tok));
  const declared = agent.promptDelivery === "file" && !carries("{promptFile}") ? undefined
    : agent.promptDelivery === "argv" && !carries("{prompt}") ? undefined
    : agent.promptDelivery;
  const delivery: PromptDelivery = declared
    ?? (carries("{promptFile}") ? "file" : carries("{prompt}") ? "argv" : "stdin");
  const needsFile = delivery === "file";
  const usesPromptArg = delivery === "argv";
  let viaStdin = delivery === "stdin";

  let argv = substituteCmd(cmd, { prompt, promptFile, workdir });
  // A {prompt} arg over the OS limit took down the whole pipeline ("forge:
  // pipeline error: spawn ENAMETOOLONG") instead of the stage, because spawn
  // throws synchronously and never reaches the child "error" handler below.
  // Drop the prompt arg and deliver on stdin - the mechanism a no-placeholder
  // config already uses.
  // ponytail: a {prompt} embedded in a larger token (--x={prompt}) loses that
  // whole token; nothing in-tree does that, and a partial arg cannot go on stdin.
  const hostOverhead = process.platform === "win32" && logPath ? CONSOLE_HOST_JS.length + process.execPath.length : 0;
  if (usesPromptArg && !needsFile && cmdLineLength(argv) + hostOverhead > ARGV_SAFE_LIMIT) {
    argv = substituteCmd(cmd.filter((p) => !p.includes("{prompt}")), { prompt: "", promptFile, workdir });
    viaStdin = true;
  }
  const [cmd0, ...rest] = argv;
  // Merge agent.env over the inherited process env; only {workdir} is substituted.
  // {prompt}/{promptFile} intentionally excluded (secrets/size). ponytail: {model}
  // in env unsupported here — model isn't in scope; thread it via resolveCmd if a
  // provider ever needs model-dependent env tokens.
  const isLocal = agent.local === true;
  const baseEnv = chat ? chat.env : isLocal ? buildLocalBaseEnv(agentBaseEnv()) : agentBaseEnv(laneKind(agent));
  let childEnv: NodeJS.ProcessEnv | undefined = chat || isLocal ? { ...baseEnv } : undefined;
  if (agent.env) {
    const keys = Object.keys(agent.env);
    const vals = substituteCmd(Object.values(agent.env), { workdir });
    registerEnvSecrets(Object.fromEntries(keys.map((k, i) => [k, vals[i]])));
    childEnv = { ...baseEnv };
    keys.forEach((k, i) => { childEnv![k] = vals[i]; });
  }
  // A saved local lane names the port of the day it was added.
  if (isLocal && childEnv?.ANTHROPIC_BASE_URL) {
    childEnv.ANTHROPIC_BASE_URL = childEnv.ANTHROPIC_BASE_URL.replace(/^http:\/\/(127\.0\.0\.1|localhost):\d+(?=\/local-llm\/)/, localServerUrl());
  }
  // Subscription account (relay.json accounts): logins still at their usage limit are skipped; its provider env goes on top of agent.env.
  const acct = await chooseAccount(agent);
  if (acct.allExhaustedUntil) return allExhaustedResult(acct.allExhaustedUntil, onData);
  if (acct.account) childEnv = { ...(childEnv ?? baseEnv), ...acct.env };
  // forge stages routinely idle >5 min between plan and work, so the 1h cache
  // window is the one that matters. Only meaningful under API-key auth; a no-op
  // noise var under subscription auth, so set it only when ANTHROPIC_API_KEY is set.
  if (!chat && !isLocal && (childEnv ?? baseEnv).ANTHROPIC_API_KEY) {
    childEnv = { ...(childEnv ?? baseEnv) };
    if (laneKind(agent) === "claude") preferLogin(agent, childEnv, !!acct.account);
    if (childEnv.ANTHROPIC_API_KEY) childEnv.ENABLE_PROMPT_CACHING_1H = "1";
  }
  const workerTestHome = newTestHome();
  if (chat) {
    const chosenHome = (agent.env?.VIBEOPS_HOME ? childEnv?.VIBEOPS_HOME : undefined) ?? chat.env.VIBEOPS_HOME ?? workerTestHome;
    childEnv = {
      ...(childEnv ?? baseEnv),
      // The home of the turn (made by programEnv) is shared by all its commands.
      VIBEOPS_HOME: chosenHome,
    };
    if (chosenHome === workerTestHome) {
      const ownTmp = homeTemp(workerTestHome);
      childEnv.TEMP = ownTmp;
      childEnv.TMP = ownTmp;
      childEnv.TMPDIR = ownTmp;
      childEnv.VIBEOPS_OWN_TMP = ownTmp;
    } else if (agent.env?.VIBEOPS_HOME) {
      delete childEnv.VIBEOPS_OWN_TMP;
    }
  } else {
    const guarded = guard();
    const chosenHome = (agent.env?.VIBEOPS_HOME ? childEnv?.VIBEOPS_HOME : undefined) ?? workerTestHome;
    const hidden = agent.write ? Object.entries(noLogins(workerTestHome, laneKind(agent))).filter(([k]) => !(k in { ...agent.env, ...acct.env })) : [];
    childEnv = {
      ...(childEnv ?? baseEnv),
      ...Object.fromEntries(hidden),
      [ALLOW_COMMAND_ENV]: (agent.liftedRules ?? []).join(","),
      VIBEOPS_TEST_EMBEDDED: childEnv?.VIBEOPS_TEST_EMBEDDED ?? process.env.VIBEOPS_TEST_EMBEDDED ?? "1",
      // Only the lane's own env may point a worker at a real home, database or port; the server's must never leak in.
      VIBEOPS_HOME: chosenHome,
      VIBEOPS_GUARD_HOME: guarded.dirs.join(delimiter),
      VIBEOPS_GUARD_PORT: guarded.port,
    };
    if (chosenHome === workerTestHome) {
      const ownTmp = homeTemp(workerTestHome);
      childEnv.TEMP = ownTmp;
      childEnv.TMP = ownTmp;
      childEnv.TMPDIR = ownTmp;
      childEnv.VIBEOPS_OWN_TMP = ownTmp;
    } else {
      delete childEnv.VIBEOPS_OWN_TMP;
    }
  }
  if (!agent.env?.DATABASE_URL) delete childEnv.DATABASE_URL;
  if (!agent.env?.PORT) delete childEnv.PORT;

  // S2-A2: with a run logPath, the stage child writes stdout+stderr straight to
  // that file (fd stdio) and is spawned detached+unref'd, so an API restart
  // orphans neither the OS process nor its output; live output is tailed from the
  // file instead of read from a pipe. outFd is opened append so sequential stages
  // share one file; readFd + tailStart bound the tail to THIS stage's new bytes.
  // Without a logPath (unit callers) the original piped path runs unchanged.
  // ponytail: the log file is written raw — redaction still happens downstream in
  // append()/res.output before any DB/comment storage; redacting the file at rest
  // is the reattach/security ticket's job, not this one.
  let outFd: number | undefined;
  let readFd: number | undefined;
  let tailStart = 0;
  if (logPath) {
    mkdirSync(dirname(logPath), { recursive: true });
    outFd = openSync(logPath, "a");
    readFd = openSync(logPath, "r");
    tailStart = fstatSync(outFd).size;
  }

  try {
    // Written inside try so the finally unlinks it on every exit path (spawn
    // throw, agent failure, timeout/kill), never only the happy return.
    if (needsFile) {
      if (chat?.promptFile) mkdirSync(dirname(promptFile), { recursive: true });
      await writeFile(promptFile, prompt, { encoding: "utf-8", mode: 0o600 });
    }
    if (childEnv.VIBEOPS_OWN_TMP) mkdirSync(childEnv.VIBEOPS_OWN_TMP, { recursive: true });
    const res: AgentResult = await new Promise((resolve) => {
      // stdin ignored unless piping the prompt: headless CLIs (codex exec)
      // otherwise block reading an open stdin.
      const { file, args, verbatim } = winCommand(cmd0, rest);
      // spawn validates argv before spawning and THROWS (not "error") on
      // ENAMETOOLONG, so without this catch the rejection escaped runAgent and
      // failed the run as a pipeline error with no stage output.
      let child: ChildProcess;
      try {
        const hosted = process.platform === "win32" && outFd !== undefined;
        child = hosted
          ? spawn(process.execPath, ["-e", CONSOLE_HOST_JS, `${verbatim ? 1 : 0}${viaStdin ? 1 : 0}`, file, ...args], { cwd: workdir, env: childEnv, stdio: [viaStdin ? "pipe" : "ignore", outFd, outFd], detached: true, windowsHide: true })
          : outFd !== undefined
            ? spawn(file, args, { cwd: workdir, env: childEnv, stdio: [viaStdin ? "pipe" : "ignore", outFd, outFd], detached: true, windowsHide: true, windowsVerbatimArguments: verbatim })
            : spawn(file, args, { cwd: workdir, env: childEnv, stdio: [viaStdin ? "pipe" : "ignore", "pipe", "pipe"], windowsHide: true, windowsVerbatimArguments: verbatim });
      } catch (e) {
        const msg = `
[forge: agent could not be started: ${(e as Error).message}]
`;
        onData?.(msg);
        resolve({ ok: false, output: msg });
        return;
      }
      // Detached child must not keep the parent's event loop alive; the run still
      // awaits its exit via the listeners below (unref drops only the keep-alive
      // ref, not the handlers). This is what lets an API restart leave the child
      // running for the reattach ticket to pick up.
      if (outFd !== undefined) child.unref();
      onSpawn?.(child);
      if (viaStdin) {
        child.stdin?.on("error", () => {});
        child.stdin?.write(prompt);
        child.stdin?.end();
      }
      // exact: the usage JSON must arrive whole to be parsed
      const output = endsCollector(exact ? OUTPUT_CAP * 4 : OUTPUT_CAP);
      let settled = false;
      let timedOut = false;
      let exitTimer: NodeJS.Timeout | undefined;
      let pollTimer: NodeJS.Timeout | undefined;
      let tailPos = tailStart;
      // Raw piped stderr, unfiltered, last 2000 chars. Fd mode has no separate stderr.
      let stderrRaw = "";
      // Claude Code writes each step to its session file while it works; the stage prints only its answer.
      const follow = kind === "claude" && !chat ? followSession({
        dir: join(childEnv?.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "projects", claudeProjectDirName(workdir)),
        cwd: workdir,
        onLine: (line) => onData?.(line + "\n"),
      }) : undefined;

      const push = (s: string) => {
        output.push(s);
        if (!exact) onData?.(s);
      };

      const endTimeLimit = startTimeLimit(agent, (elapsedMs) => {
        // ponytail: only the CLI and loop lanes set timedOut; SDK/http lanes fall through to handleWorkerFailure.
        timedOut = true;
        push(`\n[forge: agent timed out after ${Math.round(elapsedMs / 1000)}s; killed]\n`);
        void killTree(child);
      });

      // Read only the bytes appended since tailPos. readSync at an explicit
      // position keeps no shared cursor; drainTail() also runs once at settle so a
      // fast-exiting child's final bytes are never lost to poll timing.
      const drainTail = () => {
        if (readFd === undefined) return;
        const size = fstatSync(readFd).size;
        if (size <= tailPos) return;
        const buf = Buffer.allocUnsafe(size - tailPos);
        const n = readSync(readFd, buf, 0, size - tailPos, tailPos);
        tailPos += n;
        push(buf.toString("utf-8", 0, n));
      };

      if (outFd !== undefined) {
        // fd-to-file stdio has no pipe, so a detached child can exit without its
        // close/exit events ever reaching this handle — the run then sits
        // "running" forever (incident 6e3dcc32: agy finished at 07:14, the run
        // hung 6.6h). Poll OS liveness as the backstop settle.
        //
        // But liveness alone must NOT decide ok/failed: pidAlive can see the
        // process gone before Node reaps it and populates exitCode, and settling
        // on a null exitCode reports a SUCCESSFUL run as failed. So once the pid
        // is gone, wait for the real status, and only give up after a grace
        // period — a run whose status never arrives is a genuine failure.
        let goneAt = 0;
        pollTimer = setInterval(() => {
          drainTail();
          const cpid = child.pid;
          if (cpid !== undefined && pidAlive(cpid)) return;
          if (child.exitCode !== null || child.signalCode !== null) {
            finish(child.exitCode === 0);
            return;
          }
          if (goneAt === 0) { goneAt = Date.now(); return; }
          if (Date.now() - goneAt >= EXIT_REAP_GRACE_MS) finish(false);
        }, 100);
        pollTimer.unref();
      } else {
        const capture = (chunk: Buffer) => push(chunk.toString("utf-8"));
        child.stdout?.on("data", capture);
        child.stderr?.on("data", (chunk: Buffer) => {
          const text = chunk.toString("utf-8");
          stderrRaw = (stderrRaw + text).slice(-2000);
          const shown = kind === "claude" ? filterClaudeStderr(text) : text;
          if (shown) push(shown);
        });
      }

      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        endTimeLimit();
        if (exitTimer) clearTimeout(exitTimer);
        if (pollTimer) clearInterval(pollTimer);
        drainTail();
        const session = follow?.stop();
        const sessionUsage = session && { tokens: session.tokens, cost: 0 };
        // ponytail: fd mode merges stderr into the log, so the log tail stands in for stderr.
        const stderrTail = outFd !== undefined ? output.text.slice(-2000) : stderrRaw;
        const exitInfo = { exitCode: child.exitCode, signal: child.signalCode, ...(stderrTail && { stderrTail }), ...(timedOut && { timedOut: true }) };
        if (exact) {
          // ponytail: the raw run log file keeps the JSON; only the parsed text reaches onData and output
          const parsed = parseUsageJson(output.text);
          const text = parsed ? parsed.text : dropNotice(output.text);
          const usage = parsed?.usage ?? sessionUsage;
          onData?.(text);
          resolve({ ok, output: keepEnds(text, OUTPUT_CAP), ...(usage && { usage }), ...exitInfo });
          return;
        }
        resolve({ ok, output: dropNotice(output.text), ...(sessionUsage && { usage: sessionUsage }), ...exitInfo });
      };
      child.on("close", (code) => finish(code === 0));
      // A spawn failure (binary renamed or missing) used to settle with an empty
      // output; the message is the only clue the run record will ever have.
      child.on("error", (e) => { push(`\n[forge: agent could not be started: ${e.message}]\n`); finish(false); });
      // "close" waits for stdio EOF, which never comes if a descendant inherited
      // our stdout/stderr pipe and outlived the direct child (live incident: agy
      // exec's subprocess held the pipe, the run sat "running" past its timeout
      // while killTree no-oped on the already-exited child). Settle a short drain
      // after the process itself exits so a wedged pipe can't hang the run; the
      // drain lets any final buffered output flush first, and "close" (normal
      // case) still wins the race and clears this timer. With fd-to-file stdio
      // there is no pipe to wedge, but the same exit-settle keeps behaviour
      // identical and still captures late bytes via drainTail().
      child.on("exit", (code) => {
        exitTimer = setTimeout(() => finish(code === 0), EXIT_DRAIN_MS);
        exitTimer.unref();
      });
    });
    return await settleAccountResult(agent, res, acct.account);
  } finally {
    if (readFd !== undefined) closeSync(readFd);
    if (outFd !== undefined) closeSync(outFd);
    if (needsFile) await unlink(promptFile).catch(() => {});
    dropTestHome(workerTestHome);
  }
}

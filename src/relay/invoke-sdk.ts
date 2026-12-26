import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { RelayAgent } from "./config.js";
import type { AgentResult } from "./invoke.js";
import { substituteCmd, dropTestHome } from "./invoke.js";
import { homeTemp, newTestHome } from "../runtime/test-home.js";
import { query, type PermissionResult, type HookCallback } from "@anthropic-ai/claude-agent-sdk";
import { loadWall, allowRules, DENY_RULES } from "./wall.js";
import { registerEnvSecrets } from "../forge/redact.js";
import { commandRisk, guard } from "./risk.js";
import { endsCollector } from "./output.js";
import { chooseAccount, allExhaustedResult, settleAccountResult } from "./accounts.js";
import type { EffortLevel } from "./effort.js";

const OUTPUT_CAP = 100_000;
const DEFAULT_TIMEOUT_MS = 30 * 60_000;
const READ_ONLY = new Set(["Read", "Grep", "Glob"]);
const WRITE_TOOLS = new Set(["Edit", "Write"]);
const BASH_TIMEOUT_MS = "1200000";
const NO_BACKGROUND_TOOLS = ["SlashCommand", "Skill", "Task", "Agent", "BashOutput", "TaskOutput", "KillShell"];
const SDK_TRANSPORT_CODES = new Set(["EPIPE", "ECONNRESET", "ERR_STREAM_DESTROYED", "ERR_STREAM_WRITE_AFTER_END"]);
const STDERR_CAP = 4000;

// Realpath the nearest existing ancestor, then rejoin the missing tail, so a
// not-yet-created Write target and any symlinked ancestor both resolve
// truthfully before the sandbox prefix check.
function realBoundary(p: string, realpath: (p: string) => string = realpathSync): string {
  let cur = path.resolve(p);
  const tail: string[] = [];
  while (!existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    tail.unshift(path.basename(cur));
    cur = parent;
  }
  const real = realpath(cur);
  return tail.length ? path.join(real, ...tail) : real;
}

// The path a read-only tool would open inside the VibeOps folder, if any.
function guardedRead(toolName: string, input: Record<string, unknown>, sandbox: string): string | undefined {
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  const base = str(toolName === "Read" ? input.file_path : input.path);
  const asked = [base];
  // The literal head of a Glob pattern, absolute or relative to its path.
  if (toolName === "Glob") asked.push(path.resolve(sandbox, base, str(input.pattern).split(/[*?[{]/)[0]));
  const real = (p: string) => realBoundary(p, realpathSync.native);
  const fold = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
  const under = (p: string, dirs: string[]) =>
    dirs.some((d) => fold(p) === fold(d) || fold(p).startsWith(fold(d.endsWith(path.sep) ? d : d + path.sep)));
  const guarded = guard();
  const { allow } = guarded;
  const dirs = guarded.dirs.flatMap((d) => [path.resolve(d), real(d)]);
  return asked.find((p) => {
    const given = path.resolve(sandbox, p.replace(/^~(?=$|[/\\])/, homedir()));
    const target = real(given);
    if (!under(given, dirs) && !under(target, dirs)) return false;
    return !under(given, [path.resolve(sandbox)]) && !under(target, [sandbox, ...allow].map(real));
  });
}

// EXPORTED for unit tests. The load-bearing sandbox-write guard.
export function checkToolPermission(
  toolName: string, input: Record<string, unknown>, sandbox: string,
  onData?: (chunk: string) => void,
  walled = false,
): PermissionResult {
  if (READ_ONLY.has(toolName)) {
    const hit = guardedRead(toolName, input, sandbox);
    if (hit === undefined) return { behavior: "allow", updatedInput: input };
    onData?.(`\n[forge: permission-denied ${toolName} ${hit}]\n`);
    return { behavior: "deny", message: `reading the VibeOps folder is not permitted: ${hit}` };
  }
  // Bash runs with cwd = sandbox. We do NOT parse shell strings for paths; a
  // `cd /elsewhere && ...` is out of scope for Phase 1 (documented limitation).
  if (toolName === "Bash") {
    if (!walled) return { behavior: "allow", updatedInput: input };
    onData?.(`\n[forge: permission-denied Bash ${String(input.command ?? "").slice(0, 120)}]\n`);
    return { behavior: "deny", message: "command not in forge.allowedCommands" };
  }
  if (WRITE_TOOLS.has(toolName)) {
    const raw = typeof input.file_path === "string" ? input.file_path : "";
    const target = realBoundary(path.resolve(sandbox, raw));
    const realSandbox = realpathSync(sandbox);
    // Trailing separator so /sandbox-evil never satisfies a /sandbox prefix.
    const inside = target === realSandbox || target.startsWith(realSandbox + path.sep);
    if (inside) return { behavior: "allow", updatedInput: input };
    onData?.(`\n[forge: permission-denied ${toolName} ${raw}]\n`);
    return { behavior: "deny", message: `write outside the sandbox denied: ${raw}` };
  }
  onData?.(`\n[forge: permission-denied ${toolName} ${JSON.stringify(input).slice(0, 120)}]\n`);
  return { behavior: "deny", message: `tool ${toolName} is not permitted in the forge sandbox` };
}

// ponytail: env token OR the CLI login file. macOS Keychain-only logins aren't
// file-checkable here and fall through to the SDK auth error at run time.
export function hasCredentials(configDir = path.join(homedir(), ".claude")): boolean {
  if (process.env.CLAUDE_CODE_OAUTH_TOKEN) return true;
  return existsSync(path.join(configDir, ".credentials.json"));
}

// Merge order matches invoke.ts: process.env < agent.env ({workdir} substituted) < account env.
export function sdkEnv(
  agent: RelayAgent, workdir: string, acctEnv: Record<string, string>,
  testHome = newTestHome(),
): Record<string, string> {
  let laneEnv: Record<string, string> = {};
  if (agent.env) {
    const keys = Object.keys(agent.env);
    const vals = substituteCmd(Object.values(agent.env), { workdir });
    laneEnv = Object.fromEntries(keys.map((k, i) => [k, vals[i]]));
    registerEnvSecrets(laneEnv);
  }
  // Only the lane or account may point a worker at a real home, database or port; the server's must never leak in.
  const { VIBEOPS_HOME: _home, VIBEOPS_OWN_TMP: _ownTmp, DATABASE_URL: _db, PORT: _port, ...serverEnv } = process.env;
  const env = Object.fromEntries(Object.entries({ ...serverEnv, ...laneEnv, ...acctEnv })
    .filter((e): e is [string, string] => e[1] !== undefined));
  env.BASH_DEFAULT_TIMEOUT_MS ??= BASH_TIMEOUT_MS;
  env.BASH_MAX_TIMEOUT_MS ??= BASH_TIMEOUT_MS;
  env.VIBEOPS_TEST_EMBEDDED ??= "1";
  env.VIBEOPS_HOME ||= testHome;
  if (env.VIBEOPS_HOME === testHome) {
    const ownTmp = homeTemp(testHome);
    env.TEMP = ownTmp;
    env.TMP = ownTmp;
    env.TMPDIR = ownTmp;
    env.VIBEOPS_OWN_TMP = ownTmp;
  }
  return env;
}

// allowedTools approves before canUseTool, so background runs are blocked by a hook.
export const denyBackground: HookCallback = async (input) => {
  const i = input as { tool_name?: string; tool_input?: { run_in_background?: unknown } };
  if ((i.tool_name === "Bash" || i.tool_name === "PowerShell") && i.tool_input?.run_in_background === true) {
    return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "background commands are not supported here; run it in the foreground" } };
  }
  return {};
};

export function riskHook(workdir: string, lifted: readonly string[], onData?: (chunk: string) => void, own: readonly string[] = []): HookCallback {
  return async (input) => {
    const i = input as { tool_name?: string; tool_input?: { command?: unknown } };
    if ((i.tool_name !== "Bash" && i.tool_name !== "PowerShell") || typeof i.tool_input?.command !== "string") return {};
    const hit = commandRisk(i.tool_input.command, workdir, lifted, i.tool_name === "PowerShell" ? "powershell" : "posix", own);
    if (!hit) return {};
    onData?.(`\n[forge: permission-denied Bash ${i.tool_input.command.slice(0, 120)} (${hit.id})]\n`);
    return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: `blocked by the forge deny list (${hit.id}): ${hit.reason}` } };
  };
}

// allow rules in a user's settings approve before canUseTool, so reads are checked in a hook too.
function readHook(workdir: string, onData?: (chunk: string) => void): HookCallback {
  return async (input) => {
    const i = input as { tool_name?: string; tool_input?: Record<string, unknown> };
    if (!READ_ONLY.has(i.tool_name ?? "")) return {};
    const r = checkToolPermission(i.tool_name!, i.tool_input ?? {}, workdir, onData);
    return r.behavior === "deny" ? { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: r.message } } : {};
  };
}

export function buildSdkOptions(
  env: Record<string, string>, workdir: string, wallOn: boolean, allowed: string[],
  onData?: (chunk: string) => void, model?: string,
  agentOrLifted?: Pick<RelayAgent, "executable" | "liftedRules"> | readonly string[],
  maybeAgent?: Pick<RelayAgent, "executable" | "liftedRules">,
) {
  let agent: Pick<RelayAgent, "executable" | "liftedRules"> | undefined;
  let lifted: readonly string[] = [];
  if (Array.isArray(agentOrLifted as unknown)) {
    lifted = agentOrLifted as readonly string[];
    agent = maybeAgent;
  } else if (agentOrLifted) {
    agent = agentOrLifted as Pick<RelayAgent, "executable" | "liftedRules">;
    lifted = agent.liftedRules ?? [];
  }
  const exe = agent?.executable;
  let stderrLeft = STDERR_CAP;
  return {
    cwd: workdir,
    ...(model ? { model } : {}),
    ...(exe && existsSync(exe) ? { pathToClaudeCodeExecutable: exe } : {}),
    env,
    ...(wallOn ? { settingSources: [], allowedTools: allowRules(allowed) } : {}),
    disallowedTools: [...DENY_RULES, ...NO_BACKGROUND_TOOLS],
    hooks: {
      PreToolUse: [
        { matcher: "Bash|PowerShell", hooks: [denyBackground, riskHook(workdir, lifted, onData, env.VIBEOPS_OWN_TMP ? [env.VIBEOPS_OWN_TMP] : [])] },
        { matcher: "Read|Grep|Glob", hooks: [readHook(workdir, onData)] },
      ],
    },
    stderr: (data: string) => {
      if (stderrLeft <= 0) return;
      const s = data.slice(0, stderrLeft);
      stderrLeft -= s.length;
      onData?.(`[sdk stderr] ${s}`);
    },
    canUseTool: async (toolName: string, toolInput: Record<string, unknown>) =>
      checkToolPermission(toolName, toolInput, workdir, onData, wallOn),
  };
}

export async function runAgentSdk(
  agent: RelayAgent, prompt: string, workdir: string,
  onData?: (chunk: string) => void,
  onAbort?: (abort: () => void) => void,
  model?: string,
  effort?: EffortLevel,
): Promise<AgentResult> {
  const acct = await chooseAccount(agent);
  if (acct.allExhaustedUntil) return allExhaustedResult(acct.allExhaustedUntil, onData);
  const testHome = newTestHome();
  const env = sdkEnv(agent, workdir, acct.env, testHome);
  if (effort) env.CLAUDE_CODE_EFFORT_LEVEL = effort;
  if (!env.CLAUDE_CODE_OAUTH_TOKEN && !hasCredentials(env.CLAUDE_CONFIG_DIR)) {
    const msg = "\n[forge: SDK lane has no Claude credentials on this machine. Run `claude setup-token` (or `claude login`) and retry.]\n";
    onData?.(msg);
    return { ok: false, output: msg };
  }

  const wall = await loadWall(agent.projectId, agent.write === true, workdir);
  if (env.VIBEOPS_OWN_TMP) mkdirSync(env.VIBEOPS_OWN_TMP, { recursive: true });
  const controller = new AbortController();
  onAbort?.(() => controller.abort());
  const timer = setTimeout(() => controller.abort(), agent.timeoutMs ?? DEFAULT_TIMEOUT_MS);

  const output = endsCollector(OUTPUT_CAP);
  const append = (s: string) => { output.push(s); onData?.(s); };
  let usage: { tokens: number; cost: number } | undefined;
  let ok = false;
  let cliVersion = "unknown";
  try {
    const response = query({
      prompt,
      options: { ...buildSdkOptions(env, workdir, wall.on, wall.allowed, onData, model, agent), abortController: controller },
    });
    for await (const message of response) {
      if (message.type === "assistant") {
        for (const block of message.message.content) {
          if (block.type === "text") append(block.text);
        }
      } else if (message.type === "system" && message.subtype === "init") {
        cliVersion = message.claude_code_version;
      } else if (message.type === "result") {
        ok = message.subtype === "success" && !message.is_error;
        const u = message.usage;
        const tokens = (u?.input_tokens ?? 0) + (u?.output_tokens ?? 0)
          + (u?.cache_creation_input_tokens ?? 0) + (u?.cache_read_input_tokens ?? 0);
        usage = { tokens, cost: Math.round((message.total_cost_usd ?? 0) * 1e6) };
        if (message.subtype !== "success") {
          const errs = message.errors.length ? message.errors.join("; ") : "(none reported)";
          const denied = message.permission_denials.length
            ? message.permission_denials.map((d) => d.tool_name).join(",") : "(none)";
          append(`\n[forge: sdk result ${message.subtype} is_error=${message.is_error} cli=${cliVersion}]\n`);
          append(`[forge: sdk errors: ${errs}]\n`);
          append(`[forge: sdk permission_denials: ${denied}]\n`);
        }
      }
    }
  } catch (e) {
    append(`\n[forge: sdk error: ${(e as Error).message} cli=${cliVersion}]\n`);
    ok = false;
  } finally {
    clearTimeout(timer);
    dropTestHome(testHome);
  }
  return settleAccountResult(agent, { ok, output: output.text, usage }, acct.account);
}

// The SDK answers a permission request of a worker that has already ended. Its own checks throw without a code.
export function isSdkTransportClosedError(err: unknown): boolean {
  const e = err as { code?: unknown; stack?: unknown } | null | undefined;
  return typeof e?.stack === "string" && e.stack.includes("claude-agent-sdk")
    && ((typeof e.code === "string" && SDK_TRANSPORT_CODES.has(e.code)) || e.stack.includes("ProcessTransport.write"));
}

type GuardProc = {
  on: (event: "uncaughtException", listener: (err: Error) => void) => unknown;
  exit: (code: number) => unknown;
};

export function installSdkTransportGuard(proc: GuardProc = process): void {
  proc.on("uncaughtException", (err: Error) => {
    if (isSdkTransportClosedError(err)) {
      console.warn(`sdk transport closed: ${(err as NodeJS.ErrnoException).code || err.message}`);
      return;
    }
    console.error(err);
    proc.exit(1);
  });
}

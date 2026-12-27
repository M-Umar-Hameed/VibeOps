import { closeSync, existsSync, mkdirSync, openSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { loadRelayConfig, type RelayAgent } from "./config.js";
import { applyEffort } from "./effort.js";
import { startTimeLimit, dropTestHome, type AgentResult } from "./invoke.js";
import { homeTemp, newTestHome } from "../runtime/test-home.js";
import { keepEnds } from "./output.js";
import { commandRisk } from "./risk.js";
import { loadWall } from "./wall.js";
import { buildFileTools } from "../chat/file-tools.js";
import { checkPathLimits, isSecretFile, type Decision } from "../chat/gate.js";
import { fetchCatalog, type CatalogModel } from "../chat/catalog.js";
import {
  DEFAULT_CONTEXT_TOKENS,
  FORGE_INSTRUCTIONS,
  findContextWindow,
  runAgentLoop,
} from "../chat/loop.js";
import { getSetting } from "../services/settings.js";
import { formatStepSummary } from "../chat/work.js";
import { engine, EngineUnavailable } from "../local-llm/engine.js";
import { readEngineLane } from "../local-llm/engine-config.js";
import type { ToolDef } from "../chat/http-lane.js";
import type { StageScope } from "./stage-tools.js";

const OUTPUT_CAP = 100_000;
// A local model takes many small steps. The time limit of the stage and the guard against repeats end a stage that leads nowhere.
const MAX_ROUNDS = 400;
const ALLOWED_LIST_CAP = 200;
const activeLoops = new Map<string, Set<() => void>>();

export type LoopAgentOpts = {
  name?: string;
  model?: string;
  onData?: (chunk: string) => void;
  onAbort?: (abort: () => void) => void;
  logPath?: string;
};

export function abortLoopAgent(logPath: string): void {
  const set = activeLoops.get(logPath);
  if (!set) return;
  for (const abort of set) abort();
}

// The stage hands over the lane's settings without its name. Several lanes can share one address, so the models tell them apart.
function resolveLaneName(agent: RelayAgent, explicit?: string): string | undefined {
  if (explicit) return explicit;
  const models = JSON.stringify(agent.models ?? []);
  try {
    const cfg = loadRelayConfig(process.env.VIBEOPS_RELAY_CONFIG);
    for (const [name, def] of Object.entries(cfg.agents)) {
      if ((def.local === true || def.type === "http") && def.baseUrl && def.baseUrl === agent.baseUrl && JSON.stringify(def.models ?? []) === models) return name;
    }
  } catch { /* no relay config file in direct unit calls */ }
  return undefined;
}

function formatAllowed(allowed: string[]): string {
  const full = allowed.join(", ");
  if (full.length <= ALLOWED_LIST_CAP) return full;
  const cut = full.slice(0, ALLOWED_LIST_CAP - 3).replace(/,\s*[^,]*$/, "");
  return `${cut || full.slice(0, ALLOWED_LIST_CAP - 3)}...`;
}

// Commands that only read, and only below the folder: every model pipes its output through one of them.
const READING = /^(cd|ls|cat|head|tail|grep|wc|echo|pwd|git (status|diff|log|show))(\s|$)/;
// The quoted text that grep looks for is no path ("/api/x"); -f would read it as one.
const GREP_TEXT = /^(grep(?:\s+-(?!\S*f)[A-Za-z]+(?:\s*\d+)?)*\s+)(?:"[^"$]*"|'[^']*')(?=\s|$)/;
const LEAVES_FOLDER = /(^|[\s="'])(~|\/|[A-Za-z]:|\.\.(\/|\\|\s|$))/;

// A quoted text is one word: `grep "a\|b" file` has no pipe. With a backslash before a quote the shells
// disagree about where the text ends, so then nothing is taken for quoted, and every separator counts.
function commandParts(cmd: string): string[] {
  const bare = /\\["']/.test(cmd) ? cmd : cmd.replace(/"[^"]*"|'[^']*'/g, (q) => q.replace(/[|;&]/g, " "));
  const parts: string[] = [];
  let from = 0;
  for (const m of bare.matchAll(/&&|\|\||[;|]/g)) {
    parts.push(cmd.slice(from, m.index));
    from = m.index + m[0].length;
  }
  return [...parts, cmd.slice(from)].map((part) => part.trim());
}

// The first part of a command that is not allowed, or undefined. Parts are joined with &&, ||, ; or a pipe.
export function refusedPart(command: string, allowed: string[], own: readonly string[] = []): string | undefined {
  const cmd = command.replace(/\s*2>&1(?=\s|$)/g, "").replace(/\s*2>\s*\/dev\/null(?=\s|$)/g, "").trim();
  if (/[<>`\r\n]|\$\(|(^|[^&])&([^&]|$)/.test(cmd)) return cmd;
  const fold = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
  const ownNorm = own.filter(Boolean).map((d) => fold(d.replace(/\\/g, "/").replace(/\/+$/, "")));
  const inOwn = (tok: string) => {
    const t = fold(tok.replace(/\\/g, "/"));
    return !/(^|\/)\.\.(\/|$)/.test(t) && ownNorm.some((d) => t === d || t.startsWith(`${d}/`));
  };
  return commandParts(cmd).find((part) => {
    if (allowed.some((entry) => part === entry || part.startsWith(`${entry} `))) return false;
    const paths = part.replace(GREP_TEXT, "$1text");
    const toks = paths.split(/[\s="']+/).filter(Boolean);
    if (toks.some(isSecretFile)) return true;
    const check = ownNorm.length ? toks.filter((t) => !inOwn(t)).join(" ") : paths;
    return !READING.test(part) || LEAVES_FOLDER.test(check);
  });
}

type StageTools = { tools: ToolDef[]; close: () => Promise<void> };

// The stage's read tools in the process: a server built with the stage scope lists only the seven and
// defaults project searches to the ticket's project. Imports are dynamic to keep the server out of this file's import circle.
async function openStageTools(scope: StageScope, writeLine: (line: string) => void): Promise<StageTools> {
  const opened: { close: () => Promise<void> }[] = [];
  const close = async () => {
    for (const x of opened.splice(0).reverse()) await x.close().catch(() => {});
  };
  try {
    const { buildServer } = await import("../mcp/server.js");
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const { formatCallResult, RESULT_CAP } = await import("../chat/mcp-client.js");
    const server = await buildServer("", undefined, undefined, scope);
    opened.push(server);
    const [c, s] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "forge-stage", version: "0.0.0" });
    opened.push(client);
    await Promise.all([server.connect(s), client.connect(c)]);
    const { tools: listed } = await client.listTools();
    const tools: ToolDef[] = listed.map((t) => ({
      name: t.name,
      description: t.description ?? "",
      parameters: t.inputSchema,
      run: async (args) => {
        try {
          const raw = await client.callTool({
            name: t.name,
            arguments: args && typeof args === "object" && !Array.isArray(args) ? args as Record<string, unknown> : {},
          });
          const { text, isError } = formatCallResult(raw);
          const body = text.slice(0, RESULT_CAP);
          return isError ? `tool returned an error:\n${body}` : body;
        } catch (err) {
          return `error: ${(err instanceof Error ? err.message : String(err)).slice(0, 300)}`;
        }
      },
    }));
    return { tools, close };
  } catch {
    writeLine("[forge: knowledge tools unavailable; stage runs without them]\n");
    await close();
    return { tools: [], close };
  }
}

export async function runLoopAgent(
  agent: RelayAgent,
  prompt: string,
  workdir: string,
  opts: LoopAgentOpts = {},
): Promise<AgentResult> {
  let outFd: number | undefined;
  let atLineStart = true;
  if (opts.logPath) {
    try {
      mkdirSync(dirname(opts.logPath), { recursive: true });
      outFd = openSync(opts.logPath, "a");
    } catch { /* best effort: onData still streams */ }
  }

  const writeRaw = (chunk: string) => {
    if (!chunk) return;
    if (outFd !== undefined) {
      try { writeSync(outFd, chunk); } catch {}
    }
    opts.onData?.(chunk);
    atLineStart = chunk.endsWith("\n");
  };

  const writeLine = (line: string) => {
    writeRaw(atLineStart ? line : `\n${line}`);
  };

  const stageHome = newTestHome(); // one for all commands of the stage
  const ac = new AbortController();
  const abort = () => ac.abort();
  opts.onAbort?.(abort);
  if (opts.logPath) {
    let set = activeLoops.get(opts.logPath);
    if (!set) {
      set = new Set();
      activeLoops.set(opts.logPath, set);
    }
    set.add(abort);
  }

  let timedOut = false;
  const endTimeLimit = startTimeLimit(agent, (elapsedMs) => {
    timedOut = true;
    writeLine(`[forge: agent timed out after ${Math.round(elapsedMs / 1000)}s; stopped]\n`);
    ac.abort();
  });

  let releaseEngine: (() => void) | null = null;
  const releaseOnce = () => {
    const fn = releaseEngine;
    releaseEngine = null;
    fn?.();
  };
  let stageTools: StageTools | undefined;

  try {
    if (!existsSync(workdir)) {
      const msg = `\n[forge: agent could not be started: working folder does not exist: ${workdir}]\n`;
      writeRaw(msg);
      return { ok: false, output: msg };
    }

    const baseUrl = agent.baseUrl!.replace(/\/+$/, "");
    const laneName = resolveLaneName(agent, opts.name);
    const lane = laneName ?? "unnamed";
    // The stage ends before any request: one line that names the lane and where to repair it.
    const stop = (text: string): AgentResult => {
      writeLine(`[forge: ${text}]\n`);
      return { ok: false, output: `[forge: ${text}]` };
    };
    const applied = applyEffort(agent, laneName ?? "local", opts.model, agent.cmd ?? []);
    const defaultEffort = applied.effort ?? (agent.stage === "plan" ? "medium" : undefined);
    const useModel = applied.model || agent.models?.[0]?.name || "";
    if (!useModel) return stop(`lane "${lane}" has no model chosen. Pick one under Settings, AI models, Agents.`);

    // A local server can ask for a key too, one on another machine for example.
    const key = (agent.keySetting ? await getSetting(agent.keySetting) : null) ?? "";
    let catalogEntry: CatalogModel | undefined;
    if (agent.type === "http") {
      if (!key) return stop(`lane "${lane}" has no API key saved. Add it under Settings, AI models (${agent.keySetting}).`);
      catalogEntry = (await fetchCatalog(baseUrl, key)).find((m) => m.id === useModel);
      if (catalogEntry?.tools === false) return stop(`model ${useModel} on lane "${lane}" cannot use tools. Choose another one under Settings, AI models, Agents.`);
    }
    const local = agent.local === true;

    if (local && laneName && (await readEngineLane(laneName))) {
      try {
        releaseEngine = await engine.acquire(laneName);
      } catch (err) {
        if (err instanceof EngineUnavailable) {
          const msg = `local model ${laneName} unavailable: ${err.message}`;
          writeLine(`[forge: ${msg}]\n`);
          return { ok: false, output: msg };
        }
        throw err;
      }
    }

    if (ac.signal.aborted) {
      return { ok: false, output: "" };
    }

    const own = [homeTemp(stageHome)];
    const write = agent.write === true;
    const wall = await loadWall(agent.projectId, write, workdir);
    const allow = async (tool: string, input: unknown): Promise<Decision> => {
      const lower = tool.trim().toLowerCase();
      const o = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
      if (lower === "bash" || lower === "powershell") {
        const cmd = typeof o.command === "string" ? o.command.trim() : "";
        if (!cmd) return { kind: "refuse", text: "refused: empty command" };
        const dialect = lower === "powershell" ? "powershell" : "posix";
        const hit = commandRisk(cmd, workdir, agent.liftedRules ?? [], dialect, own);
        if (hit) return { kind: "refuse", text: `refused by command firewall (${hit.id}): ${hit.reason}` };
        if (wall.on) {
          const part = refusedPart(cmd, wall.allowed, own);
          if (part !== undefined) {
            return { kind: "refuse", text: `refused: "${part.replace(/\s+/g, " ").slice(0, 80)}" may not run here. Only these commands may run here: ${formatAllowed(wall.allowed)}; reading ones (ls, cat, head, tail, grep, wc) after && or |. Change files with edit_file and write_file.` };
          }
        }
        return { kind: "allow" };
      }
      const isWrite = lower === "edit_file" || lower === "write_file";
      if (isWrite && !write) {
        return { kind: "refuse", text: `refused: ${tool} is not allowed in read-only stages` };
      }
      const raw = typeof o.path === "string" ? o.path : "";
      if (!raw) return { kind: "refuse", text: `refused: ${tool} names no file` };
      const refusal = checkPathLimits(raw, workdir, null, isWrite, own);
      return refusal ? { kind: "refuse", text: refusal } : { kind: "allow" };
    };

    const allTools = buildFileTools({ allow, copyDir: workdir, signal: ac.signal, home: stageHome });
    const tools = write
      ? allTools.filter((t) => t.name !== "todo")
      : allTools.filter((t) => t.name !== "edit_file" && t.name !== "write_file" && t.name !== "todo");
    if (agent.stageScope && !write) stageTools = await openStageTools(agent.stageScope, writeLine);

    const contextTokens = (await findContextWindow(agent, baseUrl, key, useModel, catalogEntry?.context)) ?? DEFAULT_CONTEXT_TOKENS;
    const maxTokens = local ? (agent.maxTurnTokens ?? Math.min(16_384, Math.floor(contextTokens / 3))) : undefined;
    let changed = false;

    const runOnce = (message: string) => runAgentLoop({
      baseUrl,
      apiKey: key,
      model: useModel,
      effort: defaultEffort,
      local,
      maxTokens,
      system: FORGE_INSTRUCTIONS,
      messages: [{ role: "user", content: message }],
      tools,
      extraTools: stageTools?.tools ?? [],
      contextTokens,
      maxRounds: MAX_ROUNDS,
      noProgressGuard: write,
      signal: ac.signal,
      onData: writeRaw,
      onThinking: (s) => writeLine(`[thinking ${s.length} chars]\n`),
      onStep: (name, input) => (done) => {
        if ((name === "edit_file" && done.result?.startsWith("edited "))
          || (name === "write_file" && done.result?.startsWith("wrote "))) {
          changed = true;
        }
        writeLine(`> ${name} ${formatStepSummary(name, input, done)}\n`);
      },
    });

    let res = await runOnce(prompt);
    if (write && res.ended === "repeat" && !changed && !ac.signal.aborted) {
      writeLine("[forge: no progress in last attempt; restarting step once with empty history]\n");
      res = await runOnce(`You made no change in the last attempt. Make the first change now. ${prompt}`);
    }

    // "failed" in the line makes the Forge take it as the failure line of the stage (failureLine).
    const laneError = res.error ? `lane "${lane}" failed: ${res.error}` : undefined;
    const rawOut = res.ok
      ? res.text
      : (laneError ? `${res.text}${res.text ? "\n" : ""}[forge: ${laneError}]` : res.text);
    if (!res.ok && laneError) writeLine(`[forge: ${laneError}]\n`);
    return {
      ok: res.ok,
      output: keepEnds(rawOut, OUTPUT_CAP),
      ...(res.usage ? { usage: res.usage } : {}),
      ...(timedOut ? { timedOut: true } : {}),
    };
  } finally {
    await stageTools?.close();
    dropTestHome(stageHome);
    endTimeLimit();
    releaseOnce();
    if (opts.logPath) {
      const set = activeLoops.get(opts.logPath);
      if (set) {
        set.delete(abort);
        if (!set.size) activeLoops.delete(opts.logPath);
      }
    }
    if (outFd !== undefined) closeSync(outFd);
  }
}

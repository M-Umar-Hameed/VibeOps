import { existsSync, mkdirSync, realpathSync } from "node:fs";
import path from "node:path";
import { query, createSdkMcpServer, type McpServerConfig, type SdkMcpToolDefinition, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { guard } from "../relay/risk.js";
import { DENY_RULES, SECRET_FILE_RULES } from "../relay/wall.js";
import { denyBackground, hasCredentials, sdkEnv } from "../relay/invoke-sdk.js";
import { noLogins } from "../relay/accounts.js";
import { newTestHome } from "../runtime/test-home.js";
import { findExecutable } from "../relay/win-bin.js";
import type { RelayAgent } from "../relay/config.js";
import type { EffortLevel } from "../relay/effort.js";
import type { ChatFreedom, Meta } from "../db/schema.js";
import { isOwnMcp, isSecretFile } from "./gate.js";

const OUTPUT_CAP = 300_000;
const DEFAULT_CHAT_MAX_ROUNDS = 200;
export const READ_TOOLS = ["Read", "Grep", "Glob"];

export function chatTools(level: ChatFreedom): string[] {
  if (level === "read") return [...READ_TOOLS, "WebSearch"];
  return [
    ...READ_TOOLS,
    "WebSearch",
    "Edit",
    "Write",
    "Bash",
    ...(process.platform === "win32" ? ["PowerShell"] : []),
    "TodoWrite",
    "Task",
  ];
}

// Links and junctions resolved, also for a path whose last parts do not exist yet.
function realPath(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    const up = path.dirname(p);
    return up === p ? p : path.join(realPath(up), path.basename(p));
  }
}

const within = (child: string, parent: string) => {
  const rel = path.relative(parent, child);
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
};

// Why a file tool call of a chat is refused, or null. The VibeOps folder is what the relay's wall protects.
export function fileToolRefusal(folder: string, tool: string, input: unknown): string | null {
  if (!READ_TOOLS.includes(tool)) return `${tool} is not available in chat`;
  const args = (input ?? {}) as { file_path?: string; path?: string; pattern?: string };
  const given = args.file_path ?? args.path ?? ".";
  // NTFS: "name::$DATA" and "name:stream" open the same file past the rules for its name.
  const colon = (p = "") => process.platform === "win32" && p.replace(/^[a-zA-Z]:/, "").includes(":");
  if (colon(given) || (tool === "Glob" && colon(args.pattern))) return "file names with a colon are not allowed";
  if (given.startsWith("~") || (tool === "Glob" && (path.isAbsolute(args.pattern ?? "") || /(^|[\\/])\.\.([\\/]|$)|^~/.test(args.pattern ?? "")))) {
    return "only paths inside the project folder are allowed";
  }
  const root = realPath(path.resolve(folder));
  const target = realPath(path.resolve(folder, given));
  if (!within(target, root)) return "only paths inside the project folder are allowed";
  const { dirs, allow } = guard();
  if (isSecretFile(given) || isSecretFile(target) || (tool === "Glob" && !!args.pattern && isSecretFile(args.pattern))) {
    return "secret files are not readable in chat";
  }
  if (allow.some((a) => within(target, realPath(path.resolve(a))))) return null;
  for (const hidden of dirs.map((d) => realPath(path.resolve(d)))) {
    if (within(root, hidden)) continue; // the project folder is a sandbox inside it
    if (within(target, hidden)) return "the VibeOps folder is protected";
    if (tool !== "Read" && within(hidden, target)) return "this search includes the VibeOps folder; search a subfolder";
  }
  return null;
}

const CLAUDE_LOGIN = new Set(["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"]);
const TEST_HOME = new Set(["VIBEOPS_HOME", "VIBEOPS_OWN_TMP", "VIBEOPS_TEST_EMBEDDED"]);
const SERVER_SECRET_RE = /^VIBEOPS_|KEY|TOKEN|SECRET|PASSWORD|DATABASE_URL/i;

function filterEnv(env: Record<string, string>, keep: ReadonlySet<string>, login = true): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter(([k]) =>
    TEST_HOME.has(k) || keep.has(k) || (login && CLAUDE_LOGIN.has(k)) || !SERVER_SECRET_RE.test(k)));
}

// The commands of a turn inherit this: no key or setting of the server, never its live home, database or port.
// Claude itself needs its login; a local or API model never does.
// `home` is the one test home of the turn (a name; the folder is made by what writes there). Without it each call names a new one.
export function turnEnv(folder: string, login = true, home = newTestHome()): Record<string, string> {
  return { ...filterEnv(sdkEnv({ type: "sdk", roles: [], cmd: [] }, folder, {}, home), new Set(), login), ...(login ? {} : noLogins(home)) };
}

// Program lanes (codex, agy) get the filtered turn environment plus the names the lane sets itself.
export function programEnv(folder: string, laneVars: Record<string, string> = {}, home?: string): Record<string, string> {
  return filterEnv(sdkEnv({ type: "sdk", roles: [], cmd: [], env: laneVars }, folder, {}, home), new Set(Object.keys(laneVars)), false);
}

function laneEnv(agent: RelayAgent | undefined, folder: string, accountEnv: Record<string, string>, home?: string): Record<string, string> {
  const keep = new Set([...Object.keys(agent?.env ?? {}), ...Object.keys(accountEnv)]);
  return filterEnv(sdkEnv(agent ?? { type: "sdk", roles: [], cmd: [] }, folder, accountEnv, home), keep, true);
}

export type ChatTurnResult = {
  ok: boolean;
  text: string;
  error?: string;
  sessionId?: string;
  usage?: { tokens: number; cost: number };
  use?: Meta["use"];
  windowReported?: number;
};

export type ToolDone = (done: { state: "ok" | "failed"; summary: string; result?: string }) => void;

// cwd: where the shell of the session stands now.
export type GateDecide = (tool: string, input: unknown, cwd?: string) => Promise<{ kind: "allow" } | { kind: "refuse"; text: string }>;

const URL_RE = /https?:\/\/[^\s"'<>)\]]+/g;

function extractUrls(value: unknown): string[] {
  const urls = new Set<string>();
  const walk = (v: unknown) => {
    if (typeof v === "string") {
      for (const m of v.matchAll(URL_RE)) urls.add(m[0].replace(/[.,;:!?]+$/, ""));
    } else if (Array.isArray(v)) {
      for (const item of v) walk(item);
    } else if (v && typeof v === "object") {
      const obj = v as Record<string, unknown>;
      if (typeof obj.url === "string" && /^https?:\/\//.test(obj.url)) urls.add(obj.url);
      for (const val of Object.values(obj)) walk(val);
    }
  };
  walk(value);
  return [...urls];
}

export async function runChatTurn(params: {
  userBody: string;
  tools: SdkMcpToolDefinition<any>[];
  mcpServers?: Record<string, McpServerConfig>;
  model: string; // "sonnet" | "opus"
  effort?: EffortLevel;
  agent?: RelayAgent;
  accountEnv?: Record<string, string>;
  systemPrompt?: string;
  resume?: string;
  images?: { mediaType: string; data: string }[];
  folder?: string;
  level?: ChatFreedom;
  maxRounds?: number;
  decide?: GateDecide;
  onWebSearch?: (urls: string[]) => Promise<void>;
  onData?: (s: string) => void;
  onTool?: (name: string, input: unknown, parentToolUseId?: string | null, toolUseId?: string) => ToolDone;
  onAbort?: (abort: () => void) => void;
  onSession?: (id: string) => void;
  ephemeral?: boolean; // no transcript on disk
  turnStart?: number;
  home?: string; // the test home of the turn
}): Promise<ChatTurnResult> {
  const agent = params.agent;
  const isCliLane = !!agent && agent.type !== "sdk" && !!agent.cmd?.[0];
  const executable = isCliLane
    ? findExecutable(agent.cmd[0])
    : agent?.executable && existsSync(agent.executable) ? agent.executable : undefined;
  if (isCliLane && !executable) {
    return {
      ok: false,
      text: "",
      error: `Claude Code was not found: ${agent.cmd[0]}. Install it or set the full path of the program in the lane.`,
    };
  }

  const folder = params.folder;
  const env: Record<string, string> = { ...laneEnv(agent, folder ?? "", params.accountEnv ?? {}, params.home), ...(params.effort ? { CLAUDE_CODE_EFFORT_LEVEL: params.effort } : {}) };
  if (!env.CLAUDE_CODE_OAUTH_TOKEN && !env.ANTHROPIC_API_KEY && !env.ANTHROPIC_AUTH_TOKEN && !hasCredentials(env.CLAUDE_CONFIG_DIR)) {
    return { ok: false, text: "", error: "SDK lane has no Claude credentials on this machine. Run `claude setup-token` (or `claude login`) and retry." };
  }
  if (env.VIBEOPS_OWN_TMP) mkdirSync(env.VIBEOPS_OWN_TMP, { recursive: true });

  const controller = new AbortController();
  params.onAbort?.(() => controller.abort());

  const images = params.images;
  async function* withImages(): AsyncGenerator<SDKUserMessage> {
    yield {
      type: "user",
      session_id: "",
      parent_tool_use_id: null,
      message: {
        role: "user",
        content: [
          { type: "text", text: params.userBody },
          ...images!.map((i) => ({ type: "image" as const, source: { type: "base64" as const, media_type: i.mediaType, data: i.data } })),
        ],
      },
    };
  }
  const prompt = images?.length ? withImages() : params.userBody;

  const server = createSdkMcpServer({ name: "chat", tools: params.tools });
  const level: ChatFreedom = params.level ?? "read";
  // Memoize per tool_use_id so PreToolUse and canUseTool do not ask the owner twice for one call.
  const decided = new Map<string, Promise<string | null>>();
  const evaluate = async (name: string, input: unknown, cwd?: string): Promise<string | null> => {
    if (isOwnMcp(name) || name === "WebSearch") return null;
    if (READ_TOOLS.includes(name)) return folder ? fileToolRefusal(folder, name, input) : `${name} is not available in chat`;
    if (!params.decide) return `${name} is not available in chat`;
    const d = await params.decide(name, input, cwd);
    return d.kind === "allow" ? null : d.text;
  };
  const refusal = (name: string, input: unknown, toolUseId?: string, cwd?: string): Promise<string | null> => {
    if (!toolUseId) return evaluate(name, input, cwd);
    let p = decided.get(toolUseId);
    if (!p) {
      p = evaluate(name, input, cwd);
      decided.set(toolUseId, p);
    }
    return p;
  };
  let text = "";
  let error: string | undefined;
  let sessionId: string | undefined;
  let usage: { tokens: number; cost: number } | undefined;
  let windowReported: number | undefined;
  let ok = false;
  let streamed = false;
  let gap = false;
  const open = new Map<string, ToolDone>();
  const turnStart = params.turnStart ?? Date.now();
  let firstMs: number | undefined;
  let genMs: number | undefined;
  const callFirst = new Map<string, number>();
  const callId = new Map<string, string | undefined>();
  let ownModel: string | undefined;
  const callUsage: { in: number; out: number; cached?: number; own: boolean }[] = [];
  const callIndex = new Map<string, number>();

  const append = (s: string) => {
    if (gap) s = `\n\n${s}`;
    gap = false;
    if (text.length < OUTPUT_CAP) text += s;
    params.onData?.(s);
  };

  const maxTurns = params.maxRounds ?? DEFAULT_CHAT_MAX_ROUNDS;

  try {
    const response = query({
      prompt,
      options: {
        tools: folder ? chatTools(level) : ["WebSearch"],
        ...(folder ? { cwd: folder } : {}),
        settingSources: [], // a project folder's own settings and hooks never run here
        mcpServers: { chat: server, ...params.mcpServers },
        canUseTool: async (name, input, opts) => {
          const why = await refusal(name, input, opts?.toolUseID);
          return why ? { behavior: "deny", message: why } : { behavior: "allow", updatedInput: input };
        },
        // Reads inside cwd are allowed without asking canUseTool, and helper agents run the same hooks.
        hooks: {
          PreToolUse: [
            { matcher: "Bash|PowerShell", hooks: [denyBackground] },
            { hooks: [async (h: any) => {
              const why = await refusal(h.tool_name, h.tool_input, h.tool_use_id, h.cwd);
              return why ? { hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision: "deny" as const, permissionDecisionReason: why } } : {};
            }] },
          ],
          ...(params.onWebSearch
            ? {
                PostToolUse: [
                  {
                    matcher: "WebSearch",
                    hooks: [async (h: any) => {
                      await params.onWebSearch!(extractUrls(h.tool_response));
                      return {};
                    }],
                  },
                ],
              }
            : {}),
        },
        disallowedTools: [...SECRET_FILE_RULES, ...DENY_RULES, "WebFetch"],
        ...(params.ephemeral ? { persistSession: false } : {}),
        includePartialMessages: true,
        maxTurns,
        ...(params.model ? { model: params.model } : {}),
        ...(executable ? { pathToClaudeCodeExecutable: executable } : {}),
        env,
        ...(params.systemPrompt
          ? {
              systemPrompt: folder
                ? { type: "preset" as const, preset: "claude_code" as const, append: params.systemPrompt }
                : params.systemPrompt,
            }
          : {}),
        ...(params.resume ? { resume: params.resume } : {}),
        abortController: controller,
      },
    });

    for await (const message of response) {
      // Known from the first message: a stopped turn has no result message.
      if (message.type === "system" && message.subtype === "init") params.onSession?.(message.session_id);
      if (message.type === "stream_event") {
        const e = message.event as any;
        const key = message.parent_tool_use_id ?? "";
        if (e.type === "message_start") {
          gap = !!text;
          callFirst.set(key, Date.now()); // not the first piece: the input of a tool comes in one piece at the end
          callId.set(key, e.message?.id);
          if (key === "") ownModel = e.message?.model ?? ownModel;
        } else if (e.type === "content_block_start") {
          // Many turns begin with a step and not with a word: the first sign of either counts.
          if (key === "" && firstMs === undefined) firstMs = Math.max(0, Date.now() - turnStart);
        } else if (e.type === "content_block_delta") {
          if (key === "" && firstMs === undefined) firstMs = Math.max(0, Date.now() - turnStart);
          if (e.delta?.type === "text_delta") {
            streamed = true;
            append(e.delta.text);
          }
        } else if (e.type === "message_delta" || e.type === "message_stop") {
          // Only this event has the final count; the message itself carries the one from its start.
          const written = callIndex.get(callId.get(key) ?? "");
          if (written !== undefined && typeof e.usage?.output_tokens === "number") callUsage[written].out = e.usage.output_tokens;
          const startedAt = callFirst.get(key);
          if (startedAt !== undefined) {
            callFirst.delete(key);
            const dt = Date.now() - startedAt;
            if (dt > 0) genMs = (genMs ?? 0) + dt;
          }
        }
      } else if (message.type === "assistant") {
        const parentId = message.parent_tool_use_id ?? null;
        const u = (message.message as { usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number } })?.usage;
        if (u) {
          const callIn = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
          const callOut = u.output_tokens ?? 0;
          const callCached = typeof u.cache_read_input_tokens === "number" && u.cache_read_input_tokens > 0 ? u.cache_read_input_tokens : undefined;
          const entry = { in: callIn, out: callOut, cached: callCached, own: parentId === null };
          const id = typeof message.message?.id === "string" && message.message.id ? message.message.id : undefined;
          if (id !== undefined && callIndex.has(id)) {
            entry.out = Math.max(entry.out, callUsage[callIndex.get(id)!].out);
            callUsage[callIndex.get(id)!] = entry;
          } else {
            if (id !== undefined) callIndex.set(id, callUsage.length);
            callUsage.push(entry);
          }
        }
        for (const block of message.message.content) {
          if (block.type === "text" && !streamed) {
            gap = !!text;
            append(block.text);
          } else if (block.type === "tool_use" && !isOwnMcp(block.name)) {
            const done = params.onTool?.(block.name, block.input, parentId, block.id);
            if (done) open.set(block.id, done);
          }
        }
        streamed = false;
      } else if (message.type === "user") {
        const content = (message.message as any).content;
        for (const block of Array.isArray(content) ? content : []) {
          if (block.type !== "tool_result") continue;
          const result = typeof block.content === "string" ? block.content
            : (block.content ?? []).map((c: any) => c.text ?? "").join("\n");
          open.get(block.tool_use_id)?.({ state: block.is_error ? "failed" : "ok", summary: block.is_error ? result.slice(0, 120) : "ok", result });
          open.delete(block.tool_use_id);
        }
      } else if (message.type === "result") {
        ok = message.subtype === "success" && !message.is_error;
        sessionId = message.session_id;
        const u = message.usage;
        const tokens =
          (u?.input_tokens ?? 0) +
          (u?.output_tokens ?? 0) +
          (u?.cache_creation_input_tokens ?? 0) +
          (u?.cache_read_input_tokens ?? 0);
        usage = { tokens, cost: Math.round((message.total_cost_usd ?? 0) * 1e6) };
        const mu = (message as { modelUsage?: Record<string, { contextWindow?: unknown }> }).modelUsage;
        // A turn may use a second, smaller model for side work: the window of the chat's own model counts.
        const cw = Number((mu?.[ownModel ?? ""] ?? Object.values(mu ?? {})[0])?.contextWindow);
        if (Number.isFinite(cw) && cw > 0) windowReported = Math.floor(cw);
        if (message.subtype !== "success") {
          error = message.subtype === "error_max_turns"
            ? `Stopped after ${maxTurns} rounds`
            : `sdk result ${message.subtype}`;
        }
      }
    }
  } catch (e) {
    error = `sdk error: ${(e as Error).message}`;
    ok = false;
  }

  let use: Meta["use"];
  if (callUsage.length) {
    let totalIn = 0;
    let totalOut = 0;
    let totalCached: number | undefined;
    let context: number | undefined;
    for (const c of callUsage) {
      totalIn += c.in;
      totalOut += c.out;
      if (c.cached !== undefined) totalCached = (totalCached ?? 0) + c.cached;
      if (c.own) context = c.in + (c.cached ?? 0) + c.out;
    }
    use = {
      in: totalIn,
      out: totalOut,
      ...(totalCached !== undefined ? { cached: totalCached } : {}),
      ...(firstMs !== undefined ? { firstMs } : {}),
      ...(genMs !== undefined ? { genMs } : {}),
      ...(context !== undefined ? { context } : {}),
    };
  }

  return { ok, text, error, sessionId, usage, ...(use ? { use } : {}), ...(windowReported !== undefined ? { windowReported } : {}) };
}

type AgentFn = (p: Parameters<typeof runChatTurn>[0]) => Promise<ChatTurnResult>;

// ponytail: test seam only
let agentImpl: AgentFn = runChatTurn;
export function setChatAgent(fn: AgentFn) {
  agentImpl = fn;
}
export function callChatAgent(p: Parameters<typeof runChatTurn>[0]): Promise<ChatTurnResult> {
  return agentImpl(p);
}

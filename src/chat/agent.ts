import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { query, createSdkMcpServer, type SdkMcpToolDefinition, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { guard } from "../relay/risk.js";
import { DENY_RULES, SECRET_FILE_RULES } from "../relay/wall.js";
import { denyBackground, sdkEnv } from "../relay/invoke-sdk.js";
import type { EffortLevel } from "../relay/effort.js";
import type { ChatFreedom } from "../db/schema.js";

const OUTPUT_CAP = 300_000;
const MAX_TURNS = 40;
export const READ_TOOLS = ["Read", "Grep", "Glob"];

export function chatTools(level: ChatFreedom): string[] {
  if (level === "read") return [...READ_TOOLS];
  return [
    ...READ_TOOLS,
    "Edit",
    "Write",
    "Bash",
    ...(process.platform === "win32" ? ["PowerShell"] : []),
    "TodoWrite",
    "Task",
  ];
}

// Credential check copied from invoke-sdk.ts — env token OR the CLI login file.
function hasCredentials(): boolean {
  if (process.env.CLAUDE_CODE_OAUTH_TOKEN) return true;
  return existsSync(path.join(homedir(), ".claude", ".credentials.json"));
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
  if (allow.some((a) => within(target, realPath(path.resolve(a))))) return null;
  for (const hidden of dirs.map((d) => realPath(path.resolve(d)))) {
    if (within(root, hidden)) continue; // the project folder is a sandbox inside it
    if (within(target, hidden)) return "the VibeOps folder is protected";
    if (tool !== "Read" && within(hidden, target)) return "this search includes the VibeOps folder; search a subfolder";
  }
  return null;
}

const CLAUDE_LOGIN = new Set(["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"]);
const TEST_HOME = new Set(["VIBEOPS_HOME", "VIBEOPS_TEST_EMBEDDED"]);

// The commands of a turn inherit this: no key or setting of the server, never its live home, database or port.
// Claude itself needs its login; a local or API model never does.
export function turnEnv(folder: string, login = true): Record<string, string> {
  const env = sdkEnv({ type: "sdk", roles: [], cmd: [] }, folder, {});
  return Object.fromEntries(Object.entries(env).filter(([k]) =>
    TEST_HOME.has(k) || (login && CLAUDE_LOGIN.has(k)) || !/^VIBEOPS_|KEY|TOKEN|SECRET|PASSWORD|DATABASE_URL/i.test(k)));
}

export type ChatTurnResult = {
  ok: boolean;
  text: string;
  error?: string;
  sessionId?: string;
  usage?: { tokens: number; cost: number };
};

export type ToolDone = (done: { state: "ok" | "failed"; summary: string; result?: string }) => void;

export type GateDecide = (tool: string, input: unknown) => Promise<{ kind: "allow" } | { kind: "refuse"; text: string }>;

export async function runChatTurn(params: {
  userBody: string;
  tools: SdkMcpToolDefinition<any>[];
  model: string; // "sonnet" | "opus"
  effort?: EffortLevel;
  systemPrompt?: string;
  resume?: string;
  images?: { mediaType: string; data: string }[];
  folder?: string;
  level?: ChatFreedom;
  decide?: GateDecide;
  onData?: (s: string) => void;
  onTool?: (name: string, input: unknown, parentToolUseId?: string | null, toolUseId?: string) => ToolDone;
  onAbort?: (abort: () => void) => void;
  onSession?: (id: string) => void;
  ephemeral?: boolean; // no transcript on disk
}): Promise<ChatTurnResult> {
  if (!hasCredentials()) {
    return { ok: false, text: "", error: "SDK lane has no Claude credentials on this machine. Run `claude setup-token` (or `claude login`) and retry." };
  }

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
  const folder = params.folder;
  const level: ChatFreedom = params.level ?? "read";
  // Memoize per tool_use_id so PreToolUse and canUseTool do not ask the owner twice for one call.
  const decided = new Map<string, Promise<string | null>>();
  const evaluate = async (name: string, input: unknown): Promise<string | null> => {
    if (name.startsWith("mcp__chat__")) return null;
    if (READ_TOOLS.includes(name)) return folder ? fileToolRefusal(folder, name, input) : `${name} is not available in chat`;
    if (!params.decide) return `${name} is not available in chat`;
    const d = await params.decide(name, input);
    return d.kind === "allow" ? null : d.text;
  };
  const refusal = (name: string, input: unknown, toolUseId?: string): Promise<string | null> => {
    if (!toolUseId) return evaluate(name, input);
    let p = decided.get(toolUseId);
    if (!p) {
      p = evaluate(name, input);
      decided.set(toolUseId, p);
    }
    return p;
  };
  let text = "";
  let error: string | undefined;
  let sessionId: string | undefined;
  let usage: { tokens: number; cost: number } | undefined;
  let ok = false;
  let streamed = false;
  let gap = false;
  const open = new Map<string, ToolDone>();

  const append = (s: string) => {
    if (gap) s = `\n\n${s}`;
    gap = false;
    if (text.length < OUTPUT_CAP) text += s;
    params.onData?.(s);
  };

  try {
    const response = query({
      prompt,
      options: {
        tools: folder ? chatTools(level) : [],
        ...(folder ? { cwd: folder } : {}),
        settingSources: [], // a project folder's own settings and hooks never run here
        mcpServers: { chat: server },
        canUseTool: async (name, input, opts) => {
          const why = await refusal(name, input, opts?.toolUseID);
          return why ? { behavior: "deny", message: why } : { behavior: "allow", updatedInput: input };
        },
        // Reads inside cwd are allowed without asking canUseTool, and helper agents run the same hooks.
        hooks: {
          PreToolUse: [
            { matcher: "Bash|PowerShell", hooks: [denyBackground] },
            { hooks: [async (h: any) => {
              const why = await refusal(h.tool_name, h.tool_input, h.tool_use_id);
              return why ? { hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision: "deny" as const, permissionDecisionReason: why } } : {};
            }] },
          ],
        },
        disallowedTools: [...SECRET_FILE_RULES, ...DENY_RULES],
        ...(params.ephemeral ? { persistSession: false } : {}),
        includePartialMessages: true,
        maxTurns: MAX_TURNS,
        model: params.model,
        env: { ...turnEnv(folder ?? ""), ...(params.effort ? { CLAUDE_CODE_EFFORT_LEVEL: params.effort } : {}) },
        ...(params.systemPrompt ? { systemPrompt: params.systemPrompt } : {}),
        ...(params.resume ? { resume: params.resume } : {}),
        abortController: controller,
      },
    });

    for await (const message of response) {
      // Known from the first message: a stopped turn has no result message.
      if (message.type === "system" && message.subtype === "init") params.onSession?.(message.session_id);
      if (message.type === "stream_event") {
        const e = message.event as any;
        if (e.type === "message_start") gap = !!text;
        else if (e.type === "content_block_delta" && e.delta?.type === "text_delta") {
          streamed = true;
          append(e.delta.text);
        }
      } else if (message.type === "assistant") {
        const parentId = message.parent_tool_use_id ?? null;
        for (const block of message.message.content) {
          if (block.type === "text" && !streamed) {
            gap = !!text;
            append(block.text);
          } else if (block.type === "tool_use" && !block.name.startsWith("mcp__")) {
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
        if (message.subtype !== "success") error = `sdk result ${message.subtype}`;
      }
    }
  } catch (e) {
    error = `sdk error: ${(e as Error).message}`;
    ok = false;
  }

  return { ok, text, error, sessionId, usage };
}

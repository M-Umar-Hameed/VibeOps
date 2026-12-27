import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { fenceUntrusted } from "../relay/prompts.js";
import { redactSecrets } from "../forge/redact.js";
import { listMcpServers, type McpServerEntry } from "./mcp-servers.js";
import { markForeign } from "./store.js";
import type { ToolDef } from "./http-lane.js";

export const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const IDLE_CLOSE_MS = 10 * 60_000;
export const RESULT_CAP = 30_000;
const TOOL_LIST_LIMIT = 40;
const FALLBACK_LIMIT = 5;

export type McpToolEntry = {
  serverId: string;
  server: string;
  tool: string;
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  readOnly: boolean;
};

export type McpServerState = {
  id: string;
  state: "connected" | "off" | "failed";
  reason?: string;
  tools: number;
};

export type AskGateFn = (tool: string, input: unknown) => Promise<{ kind: "allow" } | { kind: "refuse"; text: string }>;

type LiveConn = {
  id: string;
  name: string;
  fingerprint: string;
  client: Client;
  tools: McpToolEntry[];
  timer: NodeJS.Timeout;
};

type ConnectResult = { ok: true; conn: LiveConn } | { ok: false; off?: boolean; reason: string };

const pool = new Map<string, LiveConn>();
const inFlight = new Map<string, Promise<ConnectResult>>();
const lastFailure = new Map<string, string>();

function fingerprintOf(entry: McpServerEntry): string {
  return JSON.stringify({
    name: entry.name,
    kind: entry.kind,
    url: entry.url ?? null,
    headers: entry.headers ?? null,
    command: entry.command ?? null,
    args: entry.args ?? null,
    env: entry.env ?? null,
  });
}

function redactEntryError(err: unknown, entry?: McpServerEntry): string {
  let msg = err instanceof Error ? err.message : String(err);
  if (entry) {
    const secrets = [
      ...Object.values(entry.headers ?? {}),
      ...Object.values(entry.env ?? {}),
    ].filter((v) => v && v.length >= 4).sort((a, b) => b.length - a.length);
    for (const s of secrets) msg = msg.split(s).join("[redacted]");
  }
  return redactSecrets(msg).slice(0, 300);
}

function resetIdleTimer(conn: LiveConn): void {
  clearTimeout(conn.timer);
  conn.timer = setTimeout(() => {
    void closeMcp(conn.id);
  }, IDLE_CLOSE_MS);
  conn.timer.unref();
}

function createTransport(entry: McpServerEntry) {
  if (entry.kind === "http") {
    const opts = entry.headers && Object.keys(entry.headers).length
      ? { requestInit: { headers: entry.headers } }
      : undefined;
    return new StreamableHTTPClientTransport(new URL(entry.url!), opts);
  }
  // Use the SDK's default safe env subset rather than leaking server secrets in process.env.
  const env = entry.env && Object.keys(entry.env).length
    ? { ...getDefaultEnvironment(), ...entry.env }
    : undefined;
  return new StdioClientTransport({
    command: entry.command!,
    args: entry.args ?? [],
    ...(env ? { env } : {}),
    stderr: "pipe",
  });
}

async function connectEntry(entry: McpServerEntry, connectTimeoutMs: number): Promise<ConnectResult> {
  const client = new Client({ name: "vibeops-chat", version: "1.0.0" });
  const transport = createTransport(entry);
  let timer: NodeJS.Timeout | undefined;
  let timedOut = false;

  const work = (async (): Promise<McpToolEntry[]> => {
    await client.connect(transport);
    const listed = await client.listTools();
    return (listed.tools ?? []).map((t) => ({
      serverId: entry.id,
      server: entry.name,
      tool: t.name,
      name: `mcp__${entry.name}__${t.name}`,
      description: t.description ?? "",
      inputSchema: (t.inputSchema && typeof t.inputSchema === "object"
        ? t.inputSchema
        : { type: "object", properties: {} }) as Record<string, unknown>,
      readOnly: t.annotations?.readOnlyHint === true,
    }));
  })();

  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(new Error(`timed out after ${connectTimeoutMs} ms`));
    }, connectTimeoutMs);
    timer.unref();
  });

  try {
    const tools = await Promise.race([work, timeout]);
    clearTimeout(timer);
    const conn: LiveConn = {
      id: entry.id,
      name: entry.name,
      fingerprint: fingerprintOf(entry),
      client,
      tools,
      timer: setTimeout(() => { void closeMcp(entry.id); }, IDLE_CLOSE_MS),
    };
    conn.timer.unref();
    pool.set(entry.id, conn);
    lastFailure.delete(entry.id);
    return { ok: true, conn };
  } catch (err) {
    clearTimeout(timer);
    // Swallow late rejections from the losing promise after a timeout.
    if (timedOut) work.catch(() => {});
    await client.close().catch(() => {});
    await transport.close().catch(() => {});
    const reason = redactEntryError(err, entry);
    lastFailure.set(entry.id, reason);
    return { ok: false, reason };
  }
}

export async function getConnected(
  id: string,
  opts: { connectTimeoutMs?: number } = {},
): Promise<ConnectResult> {
  const entry = (await listMcpServers()).find((s) => s.id === id);
  if (!entry || !entry.enabled) {
    await closeMcp(id);
    return { ok: false, off: true, reason: "disabled" };
  }
  const fp = fingerprintOf(entry);
  const existing = pool.get(id);
  if (existing && existing.fingerprint === fp) {
    resetIdleTimer(existing);
    return { ok: true, conn: existing };
  }
  if (existing) {
    await closeMcp(id);
  }
  const pending = inFlight.get(id);
  if (pending) return pending;

  const p = connectEntry(entry, opts.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS).finally(() => {
    inFlight.delete(id);
  });
  inFlight.set(id, p);
  return p;
}

export async function closeMcp(id: string): Promise<void> {
  const conn = pool.get(id);
  if (!conn) return;
  pool.delete(id);
  clearTimeout(conn.timer);
  await conn.client.close().catch(() => {});
}

export async function closeAllMcp(): Promise<void> {
  const ids = [...pool.keys()];
  await Promise.allSettled(ids.map((id) => closeMcp(id)));
  inFlight.clear();
  lastFailure.clear();
}

export async function mcpStatus(opts: { probe?: boolean; connectTimeoutMs?: number } = {}): Promise<McpServerState[]> {
  const entries = await listMcpServers();
  return Promise.all(entries.map(async (entry): Promise<McpServerState> => {
    if (!entry.enabled) {
      return { id: entry.id, state: "off", tools: 0 };
    }
    const existing = pool.get(entry.id);
    if (existing && existing.fingerprint === fingerprintOf(entry)) {
      return { id: entry.id, state: "connected", tools: existing.tools.length };
    }
    if (opts.probe) {
      const res = await getConnected(entry.id, { connectTimeoutMs: opts.connectTimeoutMs });
      if (res.ok) return { id: entry.id, state: "connected", tools: res.conn.tools.length };
      return { id: entry.id, state: "failed", reason: res.reason, tools: 0 };
    }
    const failed = lastFailure.get(entry.id);
    if (failed) return { id: entry.id, state: "failed", reason: failed, tools: 0 };
    return { id: entry.id, state: "off", tools: 0 };
  }));
}

export async function toolsForTurn(ctx: {
  sessionId: string;
  onLeftOut?: (name: string, reason: string) => void;
  connectTimeoutMs?: number;
}): Promise<McpToolEntry[]> {
  const enabled = (await listMcpServers()).filter((s) => s.enabled);
  if (!enabled.length) return [];
  const results = await Promise.all(
    enabled.map(async (entry) => {
      const res = await getConnected(entry.id, { connectTimeoutMs: ctx.connectTimeoutMs });
      if (!res.ok) {
        if (!res.off) ctx.onLeftOut?.(entry.name, res.reason);
        return [] as McpToolEntry[];
      }
      return res.conn.tools;
    }),
  );
  return results.flat();
}

export function formatCallResult(raw: unknown): { text: string; isError: boolean } {
  const r = raw as { content?: unknown; isError?: boolean } | null | undefined;
  let text = "";
  if (Array.isArray(r?.content)) {
    text = r.content
      .map((item: any) => (item && item.type === "text" && typeof item.text === "string" ? item.text : JSON.stringify(item)))
      .join("\n");
  } else {
    text = JSON.stringify(raw ?? "");
  }
  return { text, isError: Boolean(r?.isError) };
}

export async function callTool(
  entry: McpToolEntry,
  input: unknown,
  sessionId: string,
  opts: { connectTimeoutMs?: number } = {},
): Promise<string> {
  const connRes = await getConnected(entry.serverId, opts);
  if (!connRes.ok) {
    return `error: ${entry.server} unavailable (${connRes.reason})`;
  }
  const args = input && typeof input === "object" && !Array.isArray(input)
    ? (input as Record<string, unknown>)
    : {};
  try {
    const raw = await connRes.conn.client.callTool({ name: entry.tool, arguments: args });
    const { text, isError } = formatCallResult(raw);
    await markForeign(sessionId, entry.server);
    const body = text.slice(0, RESULT_CAP);
    const fenced = fenceUntrusted(entry.server, body);
    return isError ? `tool returned an error:\n${fenced}` : fenced;
  } catch (err) {
    return `error: ${redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 300)}`;
  }
}

export function needsFallback(entries: McpToolEntry[], contextTokens = 200_000): boolean {
  if (entries.length > TOOL_LIST_LIMIT) return true;
  if (!contextTokens || contextTokens <= 0) return false;
  const roughTokens = Math.ceil(
    JSON.stringify(entries.map((e) => ({ name: e.name, description: e.description, inputSchema: e.inputSchema }))).length / 4,
  );
  return roughTokens > contextTokens / 10;
}

const wordsOf = (s: string): string[] => s.toLowerCase().match(/[a-z0-9]+/g) ?? [];

export function searchTools(entries: McpToolEntry[], query: string): McpToolEntry[] {
  const qWords = [...new Set(wordsOf(query))];
  if (!qWords.length) return entries.slice(0, FALLBACK_LIMIT);
  const qLower = query.toLowerCase().trim();
  const scored = entries
    .map((entry) => {
      const hay = `${entry.name} ${entry.server} ${entry.tool} ${entry.description}`.toLowerCase();
      const hayWords = new Set(wordsOf(hay));
      let score = 0;
      for (const w of qWords) {
        if (hayWords.has(w)) score += 2;
        else if (hay.includes(w)) score += 1;
      }
      if (qLower && entry.name.toLowerCase().includes(qLower)) score += 3;
      return { entry, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || a.entry.name.localeCompare(b.entry.name));
  return scored.slice(0, FALLBACK_LIMIT).map((x) => x.entry);
}

export function fallbackTools(entries: McpToolEntry[], ask: AskGateFn, sessionId: string): ToolDef[] {
  const byName = new Map(entries.map((e) => [e.name, e]));
  return [
    {
      name: "find_tool",
      description: "Find up to 5 connected MCP tools matching a query, returning their names, descriptions, and input schemas.",
      parameters: {
        type: "object",
        properties: { query: { type: "string", description: "Keywords describing the tool you need" } },
        required: ["query"],
      },
      run: async (args) => {
        const query = typeof (args as { query?: unknown })?.query === "string" ? (args as { query: string }).query : "";
        const found = searchTools(entries, query).map((e) => ({
          name: e.name,
          description: e.description,
          inputSchema: e.inputSchema,
        }));
        return JSON.stringify(found);
      },
    },
    {
      name: "use_tool",
      description: "Call a connected MCP tool found with find_tool.",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "Full tool name (mcp__<server>__<tool>)" },
          input: { type: "object", description: "Input arguments for the tool" },
        },
        required: ["name"],
      },
      run: async (args) => {
        const o = (args && typeof args === "object" ? args : {}) as { name?: unknown; input?: unknown };
        const toolName = typeof o.name === "string" ? o.name : "";
        const entry = byName.get(toolName);
        if (!entry) return `unknown tool: ${toolName}`;
        const input = o.input ?? {};
        const decision = await ask(entry.name, input);
        if (decision.kind !== "allow") return decision.text;
        return callTool(entry, input, sessionId);
      },
    },
  ];
}

export function toLoopTools(
  entries: McpToolEntry[],
  ask: AskGateFn,
  sessionId: string,
  contextTokens?: number,
): ToolDef[] {
  if (!entries.length) return [];
  if (needsFallback(entries, contextTokens)) return fallbackTools(entries, ask, sessionId);
  return entries.map((entry) => ({
    name: entry.name,
    description: entry.description || `Tool ${entry.tool} from MCP server ${entry.server}`,
    parameters: entry.inputSchema,
    run: async (args) => {
      const input = args ?? {};
      const decision = await ask(entry.name, input);
      if (decision.kind !== "allow") return decision.text;
      return callTool(entry, input, sessionId);
    },
  }));
}

function makeProxyServer(name: string, tools: { name: string; description: string; inputSchema: Record<string, unknown>; run: (args: unknown) => Promise<string> }[]) {
  const mcp = new McpServer({ name, version: "1.0.0" }, { capabilities: { tools: {} } });
  const byName = new Map(tools.map((t) => [t.name, t]));
  mcp.server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
    })),
  }));
  mcp.server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const tool = byName.get(req.params.name);
    if (!tool) return { content: [{ type: "text" as const, text: `unknown tool: ${req.params.name}` }], isError: true };
    const text = await tool.run(req.params.arguments ?? {});
    return { content: [{ type: "text" as const, text }] };
  });
  return { type: "sdk" as const, name, instance: mcp };
}

export function toSdkServers(
  entries: McpToolEntry[],
  ask: AskGateFn,
  sessionId: string,
  contextTokens?: number,
): Record<string, { type: "sdk"; name: string; instance: McpServer }> {
  if (!entries.length) return {};
  if (needsFallback(entries, contextTokens)) {
    const defs = fallbackTools(entries, ask, sessionId);
    return {
      chat_find: makeProxyServer(
        "chat_find",
        defs.map((d) => ({
          name: d.name,
          description: d.description,
          inputSchema: d.parameters as Record<string, unknown>,
          run: d.run,
        })),
      ),
    };
  }
  const byServer = new Map<string, McpToolEntry[]>();
  for (const e of entries) {
    const list = byServer.get(e.server) ?? [];
    list.push(e);
    byServer.set(e.server, list);
  }
  const out: Record<string, { type: "sdk"; name: string; instance: McpServer }> = {};
  for (const [serverName, serverEntries] of byServer) {
    out[serverName] = makeProxyServer(
      serverName,
      serverEntries.map((e) => ({
        name: e.tool,
        description: e.description || `Tool ${e.tool} from MCP server ${e.server}`,
        inputSchema: e.inputSchema,
        run: (args) => callTool(e, args, sessionId),
      })),
    );
  }
  return out;
}

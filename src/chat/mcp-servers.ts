import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { getSetting, setSetting } from "../services/settings.js";
import { ConflictError, NotFoundError, ValidationError } from "../services/errors.js";

export const MCP_SERVERS_SETTING = "chat.mcp_servers";

const NAME_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const isReservedName = (name: string): boolean => name === "vibeops" || name.startsWith("chat");

export type McpServerEntry = {
  id: string;
  name: string;
  enabled: boolean;
  kind: "http" | "stdio";
  url?: string;
  headers?: Record<string, string>;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
};

export type PublicMcpServer = {
  id: string;
  name: string;
  enabled: boolean;
  kind: "http" | "stdio";
  url?: string;
  command?: string;
  args?: string[];
  headerNames: string[];
  envNames: string[];
};

export type ImportSource = "claude" | "project";

export type ImportCandidate = {
  source: ImportSource;
  name: string;
  kind: "http" | "stdio";
  url?: string;
  command?: string;
  args?: string[];
  headerNames: string[];
  envNames: string[];
};

export type ImportChoice = {
  source: ImportSource;
  name: string;
};

type NewServerInput = {
  name: unknown;
  kind: unknown;
  enabled?: unknown;
  url?: unknown;
  headers?: unknown;
  command?: unknown;
  args?: unknown;
  env?: unknown;
};

function cleanRecord(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = k.trim();
    if (!key) continue;
    if (typeof v !== "string") throw new ValidationError(`value for "${key}" must be a string`);
    out[key] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

function validateName(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new ValidationError("name must be 1-32 lowercase letters, digits, or single hyphens");
  }
  const name = raw.trim().toLowerCase();
  if (!NAME_RE.test(name) || name.includes("--")) {
    throw new ValidationError("name must be 1-32 lowercase letters, digits, or single hyphens");
  }
  if (isReservedName(name)) {
    throw new ValidationError(`name "${name}" is reserved`);
  }
  return name;
}

function validateHttpUrl(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new ValidationError("url is required for HTTP servers");
  }
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new ValidationError("url must be a valid http or https address");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ValidationError("url must use http or https");
  }
  return parsed.toString();
}

function buildEntry(input: NewServerInput, id = randomUUID()): McpServerEntry {
  const name = validateName(input.name);
  const enabled = input.enabled === undefined ? true : Boolean(input.enabled);
  if (input.kind === "http") {
    const url = validateHttpUrl(input.url);
    const headers = cleanRecord(input.headers);
    return { id, name, enabled, kind: "http", url, ...(headers ? { headers } : {}) };
  }
  if (input.kind === "stdio") {
    if (typeof input.command !== "string" || !input.command.trim()) {
      throw new ValidationError("command is required for stdio servers");
    }
    const command = input.command.trim();
    let args: string[] | undefined;
    if (input.args !== undefined) {
      if (!Array.isArray(input.args) || input.args.some((a) => typeof a !== "string")) {
        throw new ValidationError("args must be an array of strings");
      }
      if (input.args.length) args = input.args;
    }
    const env = cleanRecord(input.env);
    return { id, name, enabled, kind: "stdio", command, ...(args ? { args } : {}), ...(env ? { env } : {}) };
  }
  throw new ValidationError('kind must be "http" or "stdio"');
}

export function toPublic(entry: McpServerEntry): PublicMcpServer {
  return {
    id: entry.id,
    name: entry.name,
    enabled: entry.enabled,
    kind: entry.kind,
    ...(entry.kind === "http" ? { url: entry.url } : { command: entry.command, args: entry.args ?? [] }),
    headerNames: Object.keys(entry.headers ?? {}),
    envNames: Object.keys(entry.env ?? {}),
  };
}

export async function listMcpServers(): Promise<McpServerEntry[]> {
  const raw = await getSetting(MCP_SERVERS_SETTING);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as McpServerEntry[]) : [];
  } catch {
    return [];
  }
}

export async function saveMcpServers(entries: McpServerEntry[]): Promise<void> {
  await setSetting(MCP_SERVERS_SETTING, JSON.stringify(entries));
}

export async function publicList(): Promise<PublicMcpServer[]> {
  return (await listMcpServers()).map(toPublic);
}

export async function addMcpServer(input: NewServerInput): Promise<McpServerEntry> {
  const entry = buildEntry(input);
  const current = await listMcpServers();
  if (current.some((s) => s.name.toLowerCase() === entry.name.toLowerCase())) {
    throw new ConflictError(`MCP server "${entry.name}" already exists`);
  }
  await saveMcpServers([...current, entry]);
  return entry;
}

export async function setMcpServerEnabled(id: string, enabled: boolean): Promise<McpServerEntry> {
  const current = await listMcpServers();
  const idx = current.findIndex((s) => s.id === id);
  if (idx < 0) throw new NotFoundError("MCP server not found");
  const updated: McpServerEntry = { ...current[idx], enabled };
  current[idx] = updated;
  await saveMcpServers(current);
  return updated;
}

export async function deleteMcpServer(id: string): Promise<McpServerEntry> {
  const current = await listMcpServers();
  const idx = current.findIndex((s) => s.id === id);
  if (idx < 0) throw new NotFoundError("MCP server not found");
  const [removed] = current.splice(idx, 1);
  await saveMcpServers(current);
  return removed;
}

function isLoopbackMcpUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase();
    const loopback = host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
    return loopback && (u.pathname === "/mcp" || u.pathname === "/mcp/");
  } catch {
    return false;
  }
}

function sanitizeImportedName(raw: string): string | null {
  const cleaned = raw.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32).replace(/-+$/, "");
  return cleaned && NAME_RE.test(cleaned) && !cleaned.includes("--") ? cleaned : null;
}

function uniqueImportedName(base: string, used: Set<string>): string {
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  for (let n = 2; ; n++) {
    const suffix = `-${n}`;
    const candidate = `${base.slice(0, 32 - suffix.length).replace(/-+$/, "")}${suffix}`;
    if (!used.has(candidate)) {
      used.add(candidate);
      return candidate;
    }
  }
}

function parseRawEntry(
  source: ImportSource,
  rawName: string,
  raw: unknown,
  used: Set<string>,
): { candidate: ImportCandidate; entry: Omit<McpServerEntry, "id" | "enabled"> } | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const base = sanitizeImportedName(rawName);
  if (!base || isReservedName(base)) return null;
  const o = raw as Record<string, unknown>;

  const rawUrl = typeof o.url === "string" ? o.url : typeof o.httpUrl === "string" ? o.httpUrl : undefined;
  if (rawUrl) {
    if (isLoopbackMcpUrl(rawUrl)) return null;
    try {
      const url = validateHttpUrl(rawUrl);
      const headers = cleanRecord(o.headers);
      const name = uniqueImportedName(base, used);
      return {
        candidate: { source, name, kind: "http", url, headerNames: Object.keys(headers ?? {}), envNames: [] },
        entry: { name, kind: "http", url, ...(headers ? { headers } : {}) },
      };
    } catch {
      return null;
    }
  }

  if (typeof o.command === "string" && o.command.trim()) {
    const command = o.command.trim();
    const args = Array.isArray(o.args) && o.args.every((a) => typeof a === "string") ? (o.args as string[]) : [];
    let env: Record<string, string> | undefined;
    try {
      env = cleanRecord(o.env);
    } catch {
      return null;
    }
    const name = uniqueImportedName(base, used);
    return {
      candidate: { source, name, kind: "stdio", command, args, headerNames: [], envNames: Object.keys(env ?? {}) },
      entry: { name, kind: "stdio", command, ...(args.length ? { args } : {}), ...(env ? { env } : {}) },
    };
  }

  return null;
}

function readConfigServers(filePath: string, source: ImportSource, used: Set<string>) {
  if (!existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf-8")) as { mcpServers?: unknown };
    if (!parsed?.mcpServers || typeof parsed.mcpServers !== "object" || Array.isArray(parsed.mcpServers)) return [];
    const out: NonNullable<ReturnType<typeof parseRawEntry>>[] = [];
    for (const [name, raw] of Object.entries(parsed.mcpServers as Record<string, unknown>)) {
      const item = parseRawEntry(source, name, raw, used);
      if (item) out.push(item);
    }
    return out;
  } catch {
    return [];
  }
}

function collectImports(projectRepoPath?: string, home: string = homedir()) {
  const used = new Set<string>();
  const fromClaude = readConfigServers(path.join(home, ".claude.json"), "claude", used);
  const fromProject = projectRepoPath ? readConfigServers(path.join(projectRepoPath, ".mcp.json"), "project", used) : [];
  return [...fromClaude, ...fromProject];
}

export function importCandidates(projectRepoPath?: string, home: string = homedir()): ImportCandidate[] {
  return collectImports(projectRepoPath, home).map((x) => x.candidate);
}

export async function importServers(
  items: ImportChoice[],
  projectRepoPath?: string,
  home: string = homedir(),
): Promise<McpServerEntry[]> {
  if (!Array.isArray(items) || !items.length) return [];
  const available = collectImports(projectRepoPath, home);
  const current = await listMcpServers();
  const existingNames = new Set(current.map((s) => s.name.toLowerCase()));
  const added: McpServerEntry[] = [];

  for (const choice of items) {
    if (!choice || (choice.source !== "claude" && choice.source !== "project") || typeof choice.name !== "string") continue;
    const found = available.find((a) => a.candidate.source === choice.source && a.candidate.name === choice.name);
    if (!found) continue;
    const lower = found.entry.name.toLowerCase();
    if (existingNames.has(lower)) continue;
    const entry: McpServerEntry = { id: randomUUID(), enabled: true, ...found.entry };
    existingNames.add(lower);
    added.push(entry);
  }

  if (added.length) {
    await saveMcpServers([...current, ...added]);
  }
  return added;
}

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { vibeopsHome } from "../runtime/home.js";
import { ConflictError } from "../services/errors.js";
import { deleteSetting, setSetting } from "../services/settings.js";
import { relayConfigPath, writeRelayConfig } from "./bootstrap-config.js";
import type { RelayAgent } from "./config.js";
import { localServerUrl } from "../runtime/port.js";

export const LOCAL_LANE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
export const DEFAULT_LOCAL_CONTEXT_TOKENS = 65536;

export type LocalLaneInput = {
  name: string;
  baseUrl: string;
  model: string;
  contextTokens?: number;
  upstreamKey?: string;
};

const ALLOWED_KEYS = new Set(["name", "baseUrl", "model", "contextTokens", "upstreamKey"]);

export function upstreamKeySetting(name: string): string {
  return "local-lane." + name + ".upstreamKey";
}

export function localWorkerPromptPath(): string {
  const packaged = fileURLToPath(new URL("./prompts/local-worker-system.md", import.meta.url));
  if (existsSync(packaged)) return packaged;
  return fileURLToPath(new URL("../../prompts/local-worker-system.md", import.meta.url));
}

export function localLanesRoot(): string {
  return join(vibeopsHome(), ".vibeops", "local-lanes");
}

export function localLaneConfigDir(name: string): string {
  return join(localLanesRoot(), name, "claude");
}

export function newLocalLaneKey(): string {
  return "vo-local-" + randomBytes(24).toString("hex");
}

export function validateLocalLaneInput(
  body: unknown,
): { ok: true; value: LocalLaneInput } | { ok: false; error: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, error: "request body must be a JSON object" };
  }
  const obj = body as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_KEYS.has(key)) {
      return { ok: false, error: `extra field "${key}" not allowed` };
    }
  }

  if (typeof obj.name !== "string" || !LOCAL_LANE_NAME_RE.test(obj.name)) {
    return { ok: false, error: "invalid name: must match ^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$" };
  }

  if (typeof obj.baseUrl !== "string" || !obj.baseUrl.trim()) {
    return { ok: false, error: "baseUrl must be a non-empty http(s) URL" };
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(obj.baseUrl.trim());
  } catch {
    return { ok: false, error: "invalid baseUrl" };
  }
  if ((parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") || !parsedUrl.host) {
    return { ok: false, error: "baseUrl must use http or https and include a host" };
  }
  if (parsedUrl.username || parsedUrl.password) {
    return { ok: false, error: "baseUrl must not include credentials" };
  }
  const baseUrl = parsedUrl.toString().replace(/\/+$/, "");

  if (typeof obj.model !== "string" || !obj.model.trim()) {
    return { ok: false, error: "model must be a non-empty string" };
  }
  const model = obj.model.trim();

  let contextTokens: number | undefined;
  if (obj.contextTokens !== undefined) {
    if (typeof obj.contextTokens !== "number" || !Number.isInteger(obj.contextTokens) || obj.contextTokens <= 0) {
      return { ok: false, error: "contextTokens must be a positive integer" };
    }
    contextTokens = obj.contextTokens;
  }

  let upstreamKey: string | undefined;
  if (obj.upstreamKey !== undefined) {
    if (
      typeof obj.upstreamKey !== "string" ||
      obj.upstreamKey.length === 0 ||
      obj.upstreamKey.length > 512 ||
      /[\x00-\x1f\x7f]/.test(obj.upstreamKey)
    ) {
      return { ok: false, error: "upstreamKey must be a non-empty string without control characters" };
    }
    upstreamKey = obj.upstreamKey;
  }

  return {
    ok: true,
    value: {
      name: obj.name,
      baseUrl,
      model,
      ...(contextTokens !== undefined ? { contextTokens } : {}),
      ...(upstreamKey !== undefined ? { upstreamKey } : {}),
    },
  };
}

export function buildLocalLane(
  input: Omit<LocalLaneInput, "name" | "upstreamKey">,
  name: string,
  serverUrl: string,
  apiKey: string,
  keySetting?: string,
): RelayAgent {
  return {
    local: true,
    baseUrl: input.baseUrl,
    contextTokens: input.contextTokens ?? DEFAULT_LOCAL_CONTEXT_TOKENS,
    ...(keySetting ? { keySetting } : {}),
    // The own loop runs every stage; cmd stays for a lane that is switched to loop "program".
    loop: "own",
    roles: ["plan", "work", "review"],
    promptDelivery: "stdin",
    mcp: true,
    models: [{ name: input.model, tier: "free", quality: 1 }],
    cmd: ["claude", "--model", "{model}", "-p", "--disable-slash-commands", "--system-prompt-file", localWorkerPromptPath()],
    env: {
      ANTHROPIC_BASE_URL: `${serverUrl}/local-llm/${name}`,
      ANTHROPIC_API_KEY: apiKey,
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(input.contextTokens ?? DEFAULT_LOCAL_CONTEXT_TOKENS),
      CLAUDE_CODE_MAX_OUTPUT_TOKENS: "8192",
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
      // keep the prompt prefix stable across worker steps: the billing header hash changes with the first user message
      CLAUDE_CODE_ATTRIBUTION_HEADER: "0",
      // no session-title side calls: on a one-slot local server each one evicts the worker's cached conversation
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      CLAUDE_CONFIG_DIR: localLaneConfigDir(name),
    },
  };
}

export async function addLocalLane(
  body: unknown,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const parsed = validateLocalLaneInput(body);
  if (!parsed.ok) return { status: 400, body: { error: parsed.error } };
  const { name, baseUrl, model, contextTokens, upstreamKey } = parsed.value;

  const configPath = relayConfigPath();
  let raw: string;
  try {
    raw = readFileSync(configPath, "utf-8");
  } catch {
    return { status: 404, body: { error: "relay.json not found" } };
  }

  let cfg: Record<string, any>;
  try {
    cfg = JSON.parse(raw);
  } catch {
    return { status: 500, body: { error: "invalid relay.json" } };
  }

  if (!cfg.agents || typeof cfg.agents !== "object") cfg.agents = {};
  if (Object.prototype.hasOwnProperty.call(cfg.agents, name)) {
    return { status: 409, body: { error: `agent "${name}" already exists` } };
  }

  const configDir = localLaneConfigDir(name);
  const laneDir = dirname(configDir);
  const laneDirExisted = existsSync(laneDir);
  const configDirExisted = existsSync(configDir);
  mkdirSync(configDir, { recursive: true });

  const keySetting = upstreamKey !== undefined ? upstreamKeySetting(name) : undefined;
  if (keySetting && upstreamKey !== undefined) {
    await setSetting(keySetting, upstreamKey);
  }

  cfg.agents[name] = buildLocalLane(
    { baseUrl, model, contextTokens },
    name,
    localServerUrl(),
    newLocalLaneKey(),
    keySetting,
  );

  try {
    writeRelayConfig(cfg);
  } catch (e) {
    if (keySetting) await deleteSetting(keySetting).catch(() => {});
    try {
      if (!laneDirExisted) rmSync(laneDir, { recursive: true, force: true });
      else if (!configDirExisted) rmSync(configDir, { recursive: true, force: true });
    } catch {}
    if (e instanceof ConflictError) throw e;
    return { status: 400, body: { error: (e as Error).message } };
  }

  return { status: 201, body: { name, baseUrl, model } };
}

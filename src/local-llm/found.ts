import { DEFAULT_PORT } from "../runtime/port.js";
import { enginePort } from "./engine-config.js";

export type LocalProgram = "Ollama" | "LM Studio" | "llama-server" | "A model server";
export type LocalPorts = { ollama: number; lmstudio: number; llama: number };
export type LocalLaneRef = { name: string; baseUrl?: string; model?: string };
export type FoundModel = { id: string; context?: number; lane?: string };
export type FoundServer = { program: LocalProgram; baseUrl: string; models: FoundModel[] };

export const LOCAL_PORTS: LocalPorts = { ollama: 11434, lmstudio: 1234, llama: 8080 };
const PROBE_MS = 1000;
const CONTEXT_MS = 2000;
const CONTEXT_TTL_MS = 60_000;
const MAX_MODELS = 50;

async function getJson(url: string, timeoutMs: number, apiKey?: string): Promise<any> {
  try {
    const res = await fetch(url, {
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    return res.ok ? await res.json() : undefined;
  } catch {
    return undefined;
  }
}

const positive = (v: unknown): number | undefined => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
};

// A lane's address ends in /v1; the programs' own endpoints sit at the root.
export function serverRoot(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "").replace(/\/v1$/, "");
}

// Asks the program that serves baseUrl for the context the loaded model really has. Not cached.
export async function probeContext(
  baseUrl: string,
  model: string,
  apiKey?: string,
): Promise<{ program?: LocalProgram; context?: number }> {
  const root = serverRoot(baseUrl);
  const get = (path: string) => getJson(root + path, CONTEXT_MS, apiKey);
  if (typeof (await get("/api/version"))?.version === "string") {
    const ps = await get("/api/ps");
    const entry = (Array.isArray(ps?.models) ? ps.models : []).find(
      (m: any) => m?.name === model || m?.model === model,
    );
    return { program: "Ollama", context: positive(entry?.context_length) };
  }
  const lms = await get("/api/v1/models");
  if (Array.isArray(lms?.models)) {
    const entry = lms.models.find((m: any) => m?.key === model);
    return { program: "LM Studio", context: positive(entry?.loaded_instances?.[0]?.config?.context_length) };
  }
  const props = await get("/props");
  if (props?.default_generation_settings) {
    return { program: "llama-server", context: positive(props.default_generation_settings.n_ctx) };
  }
  return {};
}

const contextCache = new Map<string, { at: number; context: number | undefined }>();

export function resetServerContextCache(): void {
  contextCache.clear();
}

// The context of a local model, asked at most once a minute per address and model; undefined when the server does not say.
export async function serverContext(baseUrl: string, model: string, apiKey?: string): Promise<number | undefined> {
  const key = `${baseUrl}|${model}`;
  const hit = contextCache.get(key);
  if (hit && Date.now() - hit.at < CONTEXT_TTL_MS) return hit.context;
  // A program that unloaded the model says nothing about it; it will load it the same way again.
  const { context = hit?.context } = await probeContext(baseUrl, model, apiKey);
  contextCache.set(key, { at: Date.now(), context });
  return context;
}

// Finds the model servers that answer on this computer. Own ports (VibeOps and its engine) are left out.
export async function findLocalServers(
  opts: { ports?: LocalPorts; lanes?: LocalLaneRef[] } = {},
): Promise<FoundServer[]> {
  const ports = opts.ports ?? LOCAL_PORTS;
  const lanes = opts.lanes ?? [];
  const own = new Set([Number(process.env.PORT ?? DEFAULT_PORT), await enginePort()]);
  const roles = (Object.keys(ports) as (keyof LocalPorts)[]).filter((role) => !own.has(ports[role]));
  const found = await Promise.all(roles.map((role) => probeServer(role, ports[role], lanes)));
  return found.filter((s): s is FoundServer => s !== null);
}

async function probeServer(role: keyof LocalPorts, port: number, lanes: LocalLaneRef[]): Promise<FoundServer | null> {
  const baseUrl = `http://127.0.0.1:${port}/v1`;
  const list = await getJson(`${baseUrl}/models`, PROBE_MS);
  if (!Array.isArray(list?.data)) return null;

  const root = serverRoot(baseUrl);
  const program: LocalProgram = (await getJson(`${root}/api/version`, PROBE_MS))?.version
    ? "Ollama"
    : role === "lmstudio"
      ? "LM Studio"
      : (await getJson(`${root}/props`, PROBE_MS))?.default_generation_settings
        ? "llama-server"
        : "A model server";

  const ids: string[] = list.data
    .filter((m: any) => typeof m?.id === "string" && m.type !== "embedding" && !/embed/i.test(m.id))
    .map((m: any) => m.id as string)
    .slice(0, MAX_MODELS);
  const models = await Promise.all(
    ids.map(async (id): Promise<FoundModel> => {
      const context = await serverContext(baseUrl, id);
      const lane = lanes.find((l) => l.model === id && (l.baseUrl ?? "").replace(/\/+$/, "") === baseUrl)?.name;
      return { id, ...(context !== undefined ? { context } : {}), ...(lane ? { lane } : {}) };
    }),
  );
  return { program, baseUrl, models };
}

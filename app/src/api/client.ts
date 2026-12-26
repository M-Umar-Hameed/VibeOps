import { fetch as tauriFetch } from "@tauri-apps/plugin-http";
import { getSettings, type Settings } from "../settings.js";
import { ApiError, AuthError, DatabaseDownError, NotFoundError, StaleVersionError } from "./errors.js";
import { hasTauri } from "../lib/tauri.js";

type FetchImpl = typeof tauriFetch;
let fetchImpl: FetchImpl = hasTauri()
  ? tauriFetch
  : (globalThis.fetch.bind(globalThis) as unknown as FetchImpl);
let settingsImpl: () => Promise<Settings> = getSettings;
export function setFetchImpl(f: FetchImpl) { fetchImpl = f; }
export function setSettingsImpl(f: () => Promise<Settings>) { settingsImpl = f; }

// Identifies app requests for honest scripts and promote attribution, not as a security boundary.
const CLIENT_HEADER = { "X-VibeOps-Client": "app" };

export async function apiFetch(
  path: string,
  init: { method?: string; body?: unknown; query?: Record<string, string | undefined>; signal?: AbortSignal } = {},
): Promise<any> {
  const { baseUrl, apiKey } = await settingsImpl();
  const qs = init.query
    ? "?" + Object.entries(init.query).filter(([, v]) => v != null)
        .map(([k, v]) => `${k}=${encodeURIComponent(v as string)}`).join("&")
    : "";
  let res: Response;
  try {
    res = await fetchImpl(`${baseUrl}${path}${qs}`, {
      method: init.method ?? "GET",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", ...CLIENT_HEADER },
      body: init.body != null ? JSON.stringify(init.body) : undefined,
      signal: init.signal,
    });
  } catch (e) {
    throw new ApiError(`cannot reach server: ${(e as Error).message}`, 0, true);
  }
  if (res.ok) {
    if (res.status === 204) return null;
    const data = await res.json();
    // The server's mark of a search that compared words only: the list itself stays the same.
    return res.headers?.get("X-Words-Only") ? Object.assign(data, { wordsOnly: true }) : data;
  }
  const body = await res.json().catch(() => null);
  const msg = body?.error ?? res.statusText;
  if (res.status === 401) throw new AuthError(msg);
  if (res.status === 404) throw new NotFoundError(msg);
  if (res.status === 409) throw Object.assign(new StaleVersionError(msg), { body });
  if (res.status === 503 && body?.code === "database_down") throw new DatabaseDownError(body.message ?? msg);
  throw new ApiError(msg, res.status);
}

export async function apiFetchBlob(path: string): Promise<Blob> {
  const { baseUrl, apiKey } = await settingsImpl();
  let res: Response;
  try {
    res = await fetchImpl(`${baseUrl}${path}`, { headers: { Authorization: `Bearer ${apiKey}`, ...CLIENT_HEADER } });
  } catch (e) {
    throw new ApiError(`cannot reach server: ${(e as Error).message}`, 0, true);
  }
  if (!res.ok) throw new ApiError(res.statusText, res.status);
  return res.blob();
}

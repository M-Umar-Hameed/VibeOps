import { load } from "@tauri-apps/plugin-store";
import { readTextFile, BaseDirectory } from "@tauri-apps/plugin-fs";
import { hasTauri } from "./lib/tauri.js";

export type Settings = { baseUrl: string; apiKey: string };
const FILE = "settings.json";

export const DEFAULT_BASE_URL = "http://localhost:41787";
// The default until December 2026, stored by older versions.
const currentUrl = (url: string) => (/^http:\/\/(localhost|127\.0\.0\.1):8787\/?$/.test(url) ? DEFAULT_BASE_URL : url);

type ReadImpl = (path: string, opts: { baseDir: number }) => Promise<string>;
let readImpl: ReadImpl = readTextFile as unknown as ReadImpl;
export function setReadTextFileImpl(fn: ReadImpl) { readImpl = fn; }

// Read server-written first-run credentials; null when absent/unreadable/malformed.
export async function detectLocalNode(): Promise<Settings | null> {
  try {
    const raw = await readImpl(".vibeops/credentials.json", { baseDir: BaseDirectory.Home });
    const parsed = JSON.parse(raw);
    if (typeof parsed.baseUrl !== "string" || typeof parsed.apiKey !== "string" || !parsed.apiKey) return null;
    return { baseUrl: currentUrl(parsed.baseUrl), apiKey: parsed.apiKey };
  } catch {
    return null;
  }
}

export async function getSettings(): Promise<Settings> {
  if (!hasTauri()) {
    return {
      baseUrl: import.meta.env.VITE_API_BASE ?? DEFAULT_BASE_URL,
      apiKey: import.meta.env.VITE_API_KEY ?? "",
    };
  }
  const store = await load(FILE, { autoSave: false, defaults: {} });
  let baseUrl = (await store.get<string>("baseUrl")) ?? DEFAULT_BASE_URL;
  // Once: an address typed later is used as it is.
  if (currentUrl(baseUrl) !== baseUrl && !(await store.get<boolean>("portMapped"))) {
    baseUrl = currentUrl(baseUrl);
    await store.set("baseUrl", baseUrl);
    await store.set("portMapped", true);
    await store.save();
  }
  const apiKey = (await store.get<string>("apiKey")) ?? "";
  // The sidecar writes credentials.json part-way through its first boot, long
  // after the webview has loaded. Re-check on every read with no key, or a
  // first launch that lost the race 401s forever with no way back.
  if (!apiKey) {
    const found = await detectLocalNode();
    if (found) {
      await saveSettings(found);
      return found;
    }
  }
  return { baseUrl, apiKey };
}

export async function saveSettings(s: Settings): Promise<void> {
  if (!hasTauri()) {
    throw new Error(
      "saveSettings is unavailable outside the desktop app; set VITE_API_BASE / VITE_API_KEY instead",
    );
  }
  const store = await load(FILE, { autoSave: false, defaults: {} });
  await store.set("baseUrl", s.baseUrl);
  await store.set("apiKey", s.apiKey);
  await store.set("portMapped", true);
  await store.save();
}

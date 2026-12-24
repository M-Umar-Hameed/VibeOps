import { afterEach, expect, test, vi } from "vitest";

const { load } = vi.hoisted(() => ({ load: vi.fn() }));
vi.mock("@tauri-apps/plugin-store", () => ({ load }));

import { DEFAULT_BASE_URL, getSettings, saveSettings, setReadTextFileImpl } from "./settings.js";

const INTERNALS = "__TAURI_INTERNALS__";

afterEach(() => {
  delete (window as any)[INTERNALS];
  load.mockReset();
  vi.unstubAllEnvs();
});

test("getSettings returns env defaults when Tauri bridge absent", async () => {
  delete (window as any)[INTERNALS];
  expect(await getSettings()).toEqual({ baseUrl: DEFAULT_BASE_URL, apiKey: "" });
  expect(load).not.toHaveBeenCalled();
});

test("getSettings honours env overrides when Tauri bridge absent", async () => {
  delete (window as any)[INTERNALS];
  vi.stubEnv("VITE_API_BASE", "http://192.168.0.9:9000");
  vi.stubEnv("VITE_API_KEY", "envkey");
  expect(await getSettings()).toEqual({ baseUrl: "http://192.168.0.9:9000", apiKey: "envkey" });
  expect(load).not.toHaveBeenCalled();
});

test("saveSettings throws (does not silently drop) when Tauri bridge absent", async () => {
  delete (window as any)[INTERNALS];
  await expect(saveSettings({ baseUrl: "http://x", apiKey: "k" })).rejects.toThrow();
  expect(load).not.toHaveBeenCalled();
});

test("getSettings uses the plugin store when Tauri bridge present", async () => {
  (window as any)[INTERNALS] = {};
  const store = {
    get: vi.fn(async (k: string) => (k === "baseUrl" ? "http://stored:1" : "storedkey")),
    set: vi.fn(),
    save: vi.fn(),
  };
  load.mockResolvedValue(store);
  expect(await getSettings()).toEqual({ baseUrl: "http://stored:1", apiKey: "storedkey" });
  expect(load).toHaveBeenCalledWith("settings.json", { autoSave: false, defaults: {} });
});

test("saveSettings writes through the plugin store when Tauri bridge present", async () => {
  (window as any)[INTERNALS] = {};
  const store = { get: vi.fn(), set: vi.fn(), save: vi.fn() };
  load.mockResolvedValue(store);
  await saveSettings({ baseUrl: "http://y", apiKey: "kk" });
  expect(store.set).toHaveBeenCalledWith("baseUrl", "http://y");
  expect(store.set).toHaveBeenCalledWith("apiKey", "kk");
  expect(store.save).toHaveBeenCalledTimes(1);
});

test("getSettings picks up the sidecar credentials file when the store has no key", async () => {
  (window as any)[INTERNALS] = {};
  const store = {
    get: vi.fn(async (k: string) => (k === "baseUrl" ? "http://localhost:8787" : "")),
    set: vi.fn(),
    save: vi.fn(),
  };
  load.mockResolvedValue(store);
  const creds = { baseUrl: "http://localhost:8787", apiKey: "k".repeat(48) };
  setReadTextFileImpl(async () => JSON.stringify(creds));
  expect(await getSettings()).toEqual({ ...creds, baseUrl: DEFAULT_BASE_URL });
  expect(store.set).toHaveBeenCalledWith("apiKey", creds.apiKey);
});

test("getSettings returns the empty key when no credentials file exists yet", async () => {
  (window as any)[INTERNALS] = {};
  const store = { get: vi.fn(async () => ""), set: vi.fn(), save: vi.fn() };
  load.mockResolvedValue(store);
  setReadTextFileImpl(async () => { throw new Error("missing"); });
  expect((await getSettings()).apiKey).toBe("");
  expect(store.set).not.toHaveBeenCalled();
});

test.each([
  ["http://localhost:8787", DEFAULT_BASE_URL],
  ["http://localhost:8787/", DEFAULT_BASE_URL],
  ["http://127.0.0.1:8787", DEFAULT_BASE_URL],
  ["http://127.0.0.1:8787/", DEFAULT_BASE_URL],
  ["http://192.168.0.9:8787", "http://192.168.0.9:8787"],
  ["http://localhost:8787/api", "http://localhost:8787/api"],
  ["http://localhost:87870", "http://localhost:87870"],
])("a stored address %s is read as %s", async (stored, used) => {
  (window as any)[INTERNALS] = {};
  load.mockResolvedValue({ get: vi.fn(async (k: string) => ({ baseUrl: stored, apiKey: "key" })[k]), set: vi.fn(), save: vi.fn() });
  expect(DEFAULT_BASE_URL).toBe("http://localhost:41787");
  expect((await getSettings()).baseUrl).toBe(used);
});

test("the old address is mapped once; an address typed later is used as it is", async () => {
  (window as any)[INTERNALS] = {};
  const data = new Map<string, unknown>([["baseUrl", "http://localhost:8787"], ["apiKey", "key"]]);
  load.mockResolvedValue({ get: async (k: string) => data.get(k), set: async (k: string, v: unknown) => { data.set(k, v); }, save: vi.fn() });
  expect((await getSettings()).baseUrl).toBe(DEFAULT_BASE_URL);
  expect(data.get("baseUrl")).toBe(DEFAULT_BASE_URL);
  await saveSettings({ baseUrl: "http://localhost:8787", apiKey: "key" });
  expect((await getSettings()).baseUrl).toBe("http://localhost:8787");
});

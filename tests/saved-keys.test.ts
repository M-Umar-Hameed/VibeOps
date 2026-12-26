import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app } from "../src/api/app.js";
import { redactSecrets } from "../src/forge/redact.js";
import { sdkEnv } from "../src/relay/invoke-sdk.js";
import { runAgent } from "../src/relay/invoke.js";
import { agentBaseEnv, keepProviderKey, preferLogin, providerKey } from "../src/relay/provider-keys.js";
import type { RelayAgent } from "../src/relay/config.js";
import { createActor } from "../src/services/actors.js";
import { deleteSetting, getSetting, isSecretSetting } from "../src/services/settings.js";

const KEYS = { "anthropic.api_key": "ANTHROPIC_API_KEY", "google.api_key": "GEMINI_API_KEY", "kimi.api_key": "MOONSHOT_API_KEY", "voyage.api_key": "VOYAGE_API_KEY" };
const fake = (n: number) => `made-up-${"value"}-${n}-wxyz`;
const dirs: string[] = [];
const dir = () => { const d = mkdtempSync(join(tmpdir(), "saved-keys-")); dirs.push(d); return d; };
const prior = process.env.VIBEOPS_RELAY_CONFIG;

afterEach(async () => {
  for (const k of [...Object.keys(KEYS), "openrouterApiKey"]) await deleteSetting(k);
  if (prior === undefined) delete process.env.VIBEOPS_RELAY_CONFIG; else process.env.VIBEOPS_RELAY_CONFIG = prior;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function admin() {
  const { apiKey } = await createActor({ name: `keys-${Date.now()}-${Math.random()}`, kind: "human", role: "admin" });
  const headers = { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
  return {
    save: (key: string, value: string) => app.request(`/settings/${key}`, { method: "PATCH", headers, body: JSON.stringify({ value }) }),
    read: async (key: string) => (await (await app.request(`/settings/${key}`, { headers })).json()).value as string | null,
  };
}

function relay(agents: Record<string, unknown> = {}): string {
  const d = dir();
  const file = join(d, "relay.json");
  writeFileSync(file, JSON.stringify({ workdir: join(d, "work"), agents: { claude: { cmd: ["claude", "-p", "{promptFile}"], roles: ["plan"] }, ...agents } }));
  process.env.VIBEOPS_RELAY_CONFIG = file;
  return file;
}

describe("saved keys stay hidden", () => {
  it("never leave the server through the settings, and what was shown is not saved back", async () => {
    relay();
    const { save, read } = await admin();
    expect((await save("kimi.api_key", fake(1))).status).toBe(200);
    expect(await read("kimi.api_key")).toBe("****wxyz");
    expect((await save("kimi.api_key", "****wxyz")).status).toBe(200);
    expect(await getSetting("kimi.api_key")).toBe(fake(1));
    expect((await save("kimi.api_key", "")).status).toBe(200);
    expect(await read("kimi.api_key")).toBe("");
    for (const k of ["chat.search.braveKey", "github.token", "local-lane.x.upstreamKey", "openrouterApiKey", "mcp.laneKey"]) expect(isSecretSetting(k), k).toBe(true);
    for (const k of ["ai.budget.perTicketTokens", "github.repo", "voyage.model", "chat.search.provider"]) expect(isSecretSetting(k), k).toBe(false);
  });

  it("are not in the environment of the server, reach only the program of their provider, and are blacked out in text", async () => {
    relay();
    const { save } = await admin();
    let n = 10;
    const before = Object.fromEntries(Object.values(KEYS).map((name) => [name, process.env[name]]));
    for (const key of Object.keys(KEYS)) await save(key, fake(n++));
    for (const name of Object.values(KEYS)) expect(process.env[name], name).toBe(before[name]);
    expect(providerKey("VOYAGE_API_KEY")).toBe(fake(13));

    const own = (kind: string) => Object.values(agentBaseEnv(kind)).filter((v) => /^made-up-value-\d+-wxyz$/.test(v ?? ""));
    expect(own("claude")).toEqual([fake(10)]);
    expect(own("agy")).toEqual([fake(11)]);
    expect(own("kimi")).toEqual([fake(12)]);
    expect(own("codex")).toEqual([]);
    expect(redactSecrets(`env shows ${fake(12)} here`)).toBe("env shows [redacted] here");

    const res = await runAgent({ cmd: [process.execPath, "-e", "console.log(JSON.stringify(Object.values(process.env).filter((v) => v.startsWith('made-up-'))))"], roles: ["work"] } as RelayAgent, "p", dir());
    expect(res.output).toContain("[]");
  });
});

describe("a login comes before a saved key", () => {
  it("drops the key for a signed-in Claude program only", () => {
    keepProviderKey("anthropic.api_key", fake(20));
    const signedIn = dir();
    writeFileSync(join(signedIn, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: "a@example.com" } }));
    const signedOut = dir();
    mkdirSync(join(signedOut, "x"));
    const env = (configDir: string, acct: Record<string, string> = {}, lane: Record<string, string> = {}) =>
      sdkEnv({ type: "sdk", roles: [], cmd: [], env: { CLAUDE_CONFIG_DIR: configDir, ...lane } }, "", acct).ANTHROPIC_API_KEY;
    expect(env(signedOut)).toBe(fake(20));
    expect(env(signedIn)).toBeUndefined();
    expect(env(signedOut, { CLAUDE_CONFIG_DIR: signedOut })).toBeUndefined(); // an account is a login
    expect(env(signedIn, {}, { ANTHROPIC_API_KEY: fake(21) })).toBe(fake(21)); // the lane's own key stays
    const other = { ANTHROPIC_API_KEY: fake(22), ANTHROPIC_BASE_URL: "http://127.0.0.1:1" };
    preferLogin({}, other, true);
    expect(other.ANTHROPIC_API_KEY).toBe(fake(22));
  });
});

describe("a saved key gets its lane", () => {
  it("adds the lane once, without roles, and leaves a lane of the owner alone", async () => {
    const file = relay({ mine: { type: "http", roles: ["plan"], baseUrl: "https://example.com/v1", keySetting: "google.api_key" } });
    const { save } = await admin();
    const agents = () => JSON.parse(readFileSync(file, "utf8")).agents;
    await save("openrouterApiKey", fake(30));
    await save("google.api_key", fake(31));
    await save("kimi.api_key", fake(32));
    expect(Object.keys(agents()).sort()).toEqual(["claude", "kimi-api", "mine", "openrouter"]);
    expect(agents().openrouter).toEqual({ type: "http", roles: [], baseUrl: "https://openrouter.ai/api/v1", keySetting: "openrouterApiKey" });
    const text = readFileSync(file, "utf8");
    await save("openrouterApiKey", fake(33));
    expect(readFileSync(file, "utf8")).toBe(text);
    expect(text).not.toContain("made-up-");
  });
});

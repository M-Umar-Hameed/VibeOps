import { afterAll, afterEach, beforeEach, expect, test, vi } from "vitest";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, statSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { ensureMcpWiring, getLaneKey } from "../src/mcp/autowire.js";
import { DEFAULT_PORT, OLD_PORT } from "../src/runtime/port.js";
import { installClientConfig } from "../src/mcp/clients.js";
import { getSetting, setSetting, deleteSetting } from "../src/services/settings.js";
import { resolveActor } from "../src/services/actors.js";

// The real `claude` CLI is on PATH in dev/CI images that have Claude Code
// installed, so a genuine `claude mcp list` spawn (MCP_CHECKS.claude) would be
// real and non-deterministic here. Route the claude basename's registration
// check to the same file this suite already writes/reads instead of spawning;
// every other basename keeps the real doctor.ts behavior.
const mockState = vi.hoisted(() => ({ claudeUnregistered: false }));
vi.mock("../src/relay/doctor.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/relay/doctor.js")>();
  const claudeHasVibeops = (homeDir: string): boolean => {
    const p = join(homeDir, ".claude.json");
    if (!existsSync(p)) return false;
    try {
      const j = JSON.parse(readFileSync(p, "utf-8")) as { mcpServers?: unknown };
      return !!j.mcpServers && typeof j.mcpServers === "object" && !Array.isArray(j.mcpServers) && "vibeops" in (j.mcpServers as object);
    } catch { return false; }
  };
  return {
    ...actual,
    mcpRegistration: async (config: any, name: string, opts: { homeDir?: string; fresh?: boolean } = {}) => {
      const cmd0 = config.agents[name]?.cmd?.[0];
      if (cmd0 && actual.binBasename(cmd0) === "claude") {
        return { registered: !mockState.claudeUnregistered && claudeHasVibeops(opts.homeDir ?? ""), addCommand: "claude mcp add ..." };
      }
      return actual.mcpRegistration(config, name, opts);
    },
  };
});

function uniq(prefix: string) {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}
const tmpDirs: string[] = [];
function mkTmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}
function writeRelay(cfg: unknown): string {
  const dir = mkTmp("autowire-relay-");
  const p = join(dir, "relay.json");
  writeFileSync(p, JSON.stringify(cfg));
  return p;
}

let priorRelayConfig: string | undefined;
beforeEach(() => {
  priorRelayConfig = process.env.VIBEOPS_RELAY_CONFIG;
});
afterEach(() => {
  if (priorRelayConfig === undefined) delete process.env.VIBEOPS_RELAY_CONFIG;
  else process.env.VIBEOPS_RELAY_CONFIG = priorRelayConfig;
});
afterAll(async () => {
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
  // Leave the shared settings table as we found it.
  await deleteSetting("mcp.laneKey");
  await deleteSetting("mcp.agy.laneKey");
  await deleteSetting("mcp.gemini.laneKey");
});

test("installs vibeops into an uninstalled agy lane and flags mcp:true", async () => {
  const home = mkTmp("autowire-home-");
  const name = uniq("agy");
  const relayPath = writeRelay({ workdir: tmpdir(), agents: { [name]: { cmd: ["agy"], roles: ["work"] } } });
  process.env.VIBEOPS_RELAY_CONFIG = relayPath;

  const { wired, failed } = await ensureMcpWiring({ homeDir: home });
  expect(failed).toEqual([]);
  expect(wired).toEqual([name]);

  const settingsPath = join(home, ".gemini", "antigravity-cli", "settings.json");
  const written = JSON.parse(readFileSync(settingsPath, "utf-8"));
  expect(written.mcpServers.vibeops.httpUrl).toBe(`http://127.0.0.1:${process.env.PORT ?? DEFAULT_PORT}/mcp`);

  const relayAfter = JSON.parse(readFileSync(relayPath, "utf-8"));
  expect(relayAfter.agents[name].mcp).toBe(true);
});

test("a second pass over the same wired state is a no-op", async () => {
  const home = mkTmp("autowire-home-");
  const name = uniq("agy");
  const relayPath = writeRelay({ workdir: tmpdir(), agents: { [name]: { cmd: ["agy"], roles: ["work"] } } });
  process.env.VIBEOPS_RELAY_CONFIG = relayPath;

  const first = await ensureMcpWiring({ homeDir: home });
  expect(first.wired).toEqual([name]);

  const settingsPath = join(home, ".gemini", "antigravity-cli", "settings.json");
  const beforeSecond = JSON.parse(readFileSync(settingsPath, "utf-8"));

  const second = await ensureMcpWiring({ homeDir: home });
  expect(second.wired).toEqual([]);
  expect(second.failed).toEqual([]);

  const afterSecond = JSON.parse(readFileSync(settingsPath, "utf-8"));
  expect(afterSecond).toEqual(beforeSecond);
});

test("a lane with an uncheckable CLI basename is left alone", async () => {
  const home = mkTmp("autowire-home-");
  const name = uniq("cursor-lane");
  // "cursor" is installable (src/mcp/clients.ts) but absent from doctor.ts's
  // MCP_CHECKS table, so mcpRegistration reports it as uncheckable.
  const relayPath = writeRelay({ workdir: tmpdir(), agents: { [name]: { cmd: ["cursor"], roles: ["work"] } } });
  process.env.VIBEOPS_RELAY_CONFIG = relayPath;

  const { wired, failed } = await ensureMcpWiring({ homeDir: home });
  expect(wired).toEqual([]);
  expect(failed).toEqual([]);

  const relayAfter = JSON.parse(readFileSync(relayPath, "utf-8"));
  expect(relayAfter.agents[name].mcp).toBeUndefined();
  expect(existsSync(join(home, ".cursor", "mcp.json"))).toBe(false);
});

test("the account folders of an agy lane get the tools too", async () => {
  const home = mkTmp("autowire-home-");
  const [first, second] = [mkTmp("autowire-acct-"), mkTmp("autowire-acct-")];
  const account = (configDir: string, priority: number) => ({ id: `a${priority}`, label: `A${priority}`, configDir, priority });
  process.env.VIBEOPS_RELAY_CONFIG = writeRelay({
    workdir: join(home, "work"), agents: { [uniq("agy")]: { cmd: ["agy"], roles: ["work"], accounts: [account(first, 1), account(second, 2)] } },
  });
  const { failed } = await ensureMcpWiring({ homeDir: home });
  expect(failed).toEqual([]);
  for (const dir of [home, first, second]) {
    const settings = JSON.parse(readFileSync(join(dir, ".gemini", "antigravity-cli", "settings.json"), "utf-8"));
    expect(settings.mcpServers.vibeops.httpUrl, dir).toMatch(/\/mcp$/);
  }
});

test("an already-registered agy lane without the mcp flag gets flagged, not reinstalled", async () => {
  const home = mkTmp("autowire-home-");
  const name = uniq("agy");
  mkdirSync(join(home, ".gemini", "antigravity-cli"), { recursive: true });
  const settingsPath = join(home, ".gemini", "antigravity-cli", "settings.json");
  // Seeded with the currently-stored lane key, so the new drift check (ceiling 2)
  // reads this entry as current, not stale, and the "registered, don't touch it"
  // path below is what's actually under test here.
  // agy now uses its own lane key; mcp.laneKey stays as the "wired before" guard.
  await setSetting("mcp.laneKey", "pre-existing");
  await setSetting("mcp.agy.laneKey", "pre-existing");
  const preSeeded = { mcpServers: { vibeops: { httpUrl: `http://127.0.0.1:${DEFAULT_PORT}/mcp`, headers: { Authorization: "Bearer pre-existing" } } } };
  writeFileSync(settingsPath, JSON.stringify(preSeeded));
  const relayPath = writeRelay({ workdir: tmpdir(), agents: { [name]: { cmd: ["agy"], roles: ["work"] } } });
  process.env.VIBEOPS_RELAY_CONFIG = relayPath;

  const { wired, failed } = await ensureMcpWiring({ homeDir: home });
  expect(wired).toEqual([]);
  expect(failed).toEqual([]);

  const relayAfter = JSON.parse(readFileSync(relayPath, "utf-8"));
  expect(relayAfter.agents[name].mcp).toBe(true);

  const settingsAfter = JSON.parse(readFileSync(settingsPath, "utf-8"));
  expect(settingsAfter).toEqual(preSeeded);
});

test("wiring two lanes in one pass mints a separate lane key per program", async () => {
  const home = mkTmp("autowire-home-");
  const agyName = uniq("agy");
  const geminiName = uniq("gemini");
  const relayPath = writeRelay({
    workdir: tmpdir(),
    agents: {
      [agyName]: { cmd: ["agy"], roles: ["work"] },
      [geminiName]: { cmd: ["gemini"], roles: ["plan"] },
    },
  });
  process.env.VIBEOPS_RELAY_CONFIG = relayPath;

  const { wired, failed } = await ensureMcpWiring({ homeDir: home });
  expect(failed).toEqual([]);
  expect(wired.sort()).toEqual([agyName, geminiName].sort());

  // Each program now gets its own key instead of sharing mcp.laneKey.
  const agyKey = await getSetting("mcp.agy.laneKey");
  const geminiKey = await getSetting("mcp.gemini.laneKey");
  expect(typeof agyKey).toBe("string");
  expect(typeof geminiKey).toBe("string");
  expect(agyKey!.length).toBeGreaterThan(0);
  expect(geminiKey!.length).toBeGreaterThan(0);
  expect(agyKey).not.toBe(geminiKey);

  const agySettings = JSON.parse(readFileSync(join(home, ".gemini", "antigravity-cli", "settings.json"), "utf-8"));
  const geminiSettings = JSON.parse(readFileSync(join(home, ".gemini", "settings.json"), "utf-8"));
  expect(agySettings.mcpServers.vibeops.headers.Authorization).toBe(`Bearer ${agyKey}`);
  expect(geminiSettings.mcpServers.vibeops.headers.Authorization).toBe(`Bearer ${geminiKey}`);
});

test("a failed install never gets flagged mcp:true", async () => {
  const home = mkTmp("autowire-home-");
  const name = uniq("agy");
  mkdirSync(join(home, ".gemini", "antigravity-cli"), { recursive: true });
  writeFileSync(join(home, ".gemini", "antigravity-cli", "settings.json"), "{ not json");
  const relayPath = writeRelay({ workdir: tmpdir(), agents: { [name]: { cmd: ["agy"], roles: ["work"] } } });
  process.env.VIBEOPS_RELAY_CONFIG = relayPath;

  const { wired, failed } = await ensureMcpWiring({ homeDir: home });
  expect(failed.length).toBe(1);
  expect(failed[0].name).toBe(name);
  expect(wired).toEqual([]);

  const relayAfter = JSON.parse(readFileSync(relayPath, "utf-8"));
  expect(relayAfter.agents[name].mcp).toBeUndefined();
});

test("a rotated lane key self-heals a drifted agy entry", async () => {
  const home = mkTmp("autowire-home-");
  const name = uniq("agy");
  mkdirSync(join(home, ".gemini", "antigravity-cli"), { recursive: true });
  const settingsPath = join(home, ".gemini", "antigravity-cli", "settings.json");
  writeFileSync(settingsPath, JSON.stringify({
    mcpServers: { vibeops: { httpUrl: `http://127.0.0.1:${process.env.PORT ?? DEFAULT_PORT}/mcp`, headers: { Authorization: "Bearer old-key" } } },
  }));
  const relayPath = writeRelay({ workdir: tmpdir(), agents: { [name]: { cmd: ["agy"], roles: ["work"] } } });
  process.env.VIBEOPS_RELAY_CONFIG = relayPath;
  // agy now uses its own lane key; mcp.laneKey stays as the "wired before" guard.
  await setSetting("mcp.laneKey", "current-key");
  await setSetting("mcp.agy.laneKey", "current-key");

  const { wired, failed } = await ensureMcpWiring({ homeDir: home });
  expect(failed).toEqual([]);
  expect(wired).toEqual([name]);

  const written = JSON.parse(readFileSync(settingsPath, "utf-8"));
  expect(written.mcpServers.vibeops.headers.Authorization).toBe("Bearer current-key");
});

test("a drifted entry with no stored lane key is left untouched", async () => {
  await deleteSetting("mcp.laneKey");
  const home = mkTmp("autowire-home-");
  const name = uniq("agy");
  mkdirSync(join(home, ".gemini", "antigravity-cli"), { recursive: true });
  const settingsPath = join(home, ".gemini", "antigravity-cli", "settings.json");
  writeFileSync(settingsPath, JSON.stringify({
    mcpServers: { vibeops: { httpUrl: `http://127.0.0.1:${process.env.PORT ?? DEFAULT_PORT}/mcp`, headers: { Authorization: "Bearer old-key" } } },
  }));
  const before = readFileSync(settingsPath, "utf-8");
  const relayPath = writeRelay({ workdir: tmpdir(), agents: { [name]: { cmd: ["agy"], roles: ["work"] } } });
  process.env.VIBEOPS_RELAY_CONFIG = relayPath;

  const { wired, failed } = await ensureMcpWiring({ homeDir: home });
  expect(failed).toEqual([]);
  expect(wired).toEqual([]);
  expect(readFileSync(settingsPath, "utf-8")).toBe(before);
});

test("a correct, current entry is left alone and not reinstalled", async () => {
  const home = mkTmp("autowire-home-");
  const name = uniq("agy");
  const url = `http://127.0.0.1:${process.env.PORT ?? DEFAULT_PORT}/mcp`;
  installClientConfig("agy", url, "current-key", home);
  const settingsPath = join(home, ".gemini", "antigravity-cli", "settings.json");
  const before = readFileSync(settingsPath, "utf-8");
  const relayPath = writeRelay({ workdir: tmpdir(), agents: { [name]: { cmd: ["agy"], roles: ["work"] } } });
  process.env.VIBEOPS_RELAY_CONFIG = relayPath;
  // agy now uses its own lane key; mcp.laneKey stays as the "wired before" guard.
  await setSetting("mcp.laneKey", "current-key");
  await setSetting("mcp.agy.laneKey", "current-key");

  const { wired, failed } = await ensureMcpWiring({ homeDir: home });
  expect(failed).toEqual([]);
  expect(wired).toEqual([]);
  expect(readFileSync(settingsPath, "utf-8")).toBe(before);

  const relayAfter = JSON.parse(readFileSync(relayPath, "utf-8"));
  expect(relayAfter.agents[name].mcp).toBe(true);
});

test("the claude lane installs into ~/.claude.json without spawning", async () => {
  const home = mkTmp("autowire-home-");
  const name = uniq("claude");
  const relayPath = writeRelay({ workdir: tmpdir(), agents: { [name]: { cmd: ["claude"], roles: ["work"] } } });
  process.env.VIBEOPS_RELAY_CONFIG = relayPath;

  const { wired, failed } = await ensureMcpWiring({ homeDir: home });
  expect(failed).toEqual([]);
  expect(wired).toEqual([name]);

  const written = JSON.parse(readFileSync(join(home, ".claude.json"), "utf-8"));
  expect(written.mcpServers.vibeops.type).toBe("http");
  expect(written.mcpServers.vibeops.url).toBe(`http://127.0.0.1:${process.env.PORT ?? DEFAULT_PORT}/mcp`);
  expect(written.mcpServers.vibeops.headers.Authorization).toMatch(/^Bearer /);
});

test("a current claude entry is not written again when `claude mcp list` does not answer", async () => {
  const home = mkTmp("autowire-home-");
  const name = uniq("claude");
  installClientConfig("claude", `http://127.0.0.1:${process.env.PORT ?? DEFAULT_PORT}/mcp`, "current-key", home);
  await setSetting("mcp.laneKey", "current-key");
  const before = statSync(join(home, ".claude.json"), { bigint: true });
  process.env.VIBEOPS_RELAY_CONFIG = writeRelay({ workdir: tmpdir(), agents: { [name]: { cmd: ["claude"], roles: ["work"] } } });
  mockState.claudeUnregistered = true;
  try {
    expect(await ensureMcpWiring({ homeDir: home })).toEqual({ wired: [], failed: [] });
  } finally {
    mockState.claudeUnregistered = false;
  }
  const after = statSync(join(home, ".claude.json"), { bigint: true });
  expect([after.ino, after.mtimeNs]).toEqual([before.ino, before.mtimeNs]);
});

test("getLaneKey returns the stored key, or mints a member key when none is stored", async () => {
  await setSetting("mcp.laneKey", "stored-key");
  expect(await getLaneKey()).toBe("stored-key");

  await deleteSetting("mcp.laneKey");
  const minted = await getLaneKey();
  expect(minted).toMatch(/^[0-9a-f]{48}$/);
  expect(await getSetting("mcp.laneKey")).toBe(minted);
  expect((await resolveActor(minted)).role).toBe("member");
});

function listen(): Promise<Server> {
  return new Promise((res) => {
    const srv = createServer((_req, r) => { r.statusCode = 200; r.end("ok"); });
    srv.listen(0, "127.0.0.1", () => res(srv));
  });
}
function agyHome(url: string, key: string): { home: string; settingsPath: string } {
  const home = mkTmp("autowire-home-");
  installClientConfig("agy", url, key, home);
  return { home, settingsPath: join(home, ".gemini", "antigravity-cli", "settings.json") };
}
function useAgyRelay(): string {
  const name = uniq("agy");
  process.env.VIBEOPS_RELAY_CONFIG = writeRelay({ workdir: tmpdir(), agents: { [name]: { cmd: ["agy"], roles: ["work"] } } });
  return name;
}

test("an entry pointing at another running server is left unchanged and reported", async () => {
  const srv = await listen();
  try {
    const foreign = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/mcp`;
    const { home, settingsPath } = agyHome(foreign, "foreign-key");
    const before = readFileSync(settingsPath, "utf-8");
    const name = useAgyRelay();
    await setSetting("mcp.laneKey", "current-key");

    const { wired, failed } = await ensureMcpWiring({ homeDir: home });
    expect(wired).toEqual([]);
    expect(failed).toEqual([{ name, error: `entry points at another running VibeOps server (${new URL(foreign).origin}); left unchanged` }]);
    expect(readFileSync(settingsPath, "utf-8")).toBe(before);
  } finally {
    srv.close();
  }
});

test("an entry pointing at a dead server is rewritten to this server", async () => {
  const srv = await listen();
  const dead = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/mcp`;
  await new Promise((r) => srv.close(r));
  const { home, settingsPath } = agyHome(dead, "dead-key");
  const name = useAgyRelay();
  await setSetting("mcp.laneKey", "current-key");

  const { wired, failed } = await ensureMcpWiring({ homeDir: home });
  expect(failed).toEqual([]);
  expect(wired).toEqual([name]);
  expect(JSON.parse(readFileSync(settingsPath, "utf-8")).mcpServers.vibeops.httpUrl)
    .toBe(`http://127.0.0.1:${process.env.PORT ?? DEFAULT_PORT}/mcp`);
});

test("an entry with this server's url and a stale key is reinstalled", async () => {
  const { home, settingsPath } = agyHome(`http://127.0.0.1:${process.env.PORT ?? DEFAULT_PORT}/mcp`, "stale-key");
  const name = useAgyRelay();
  // agy now uses its own lane key; mcp.laneKey stays as the "wired before" guard.
  await setSetting("mcp.laneKey", "current-key");
  await setSetting("mcp.agy.laneKey", "current-key");

  const { wired, failed } = await ensureMcpWiring({ homeDir: home });
  expect(failed).toEqual([]);
  expect(wired).toEqual([name]);
  expect(JSON.parse(readFileSync(settingsPath, "utf-8")).mcpServers.vibeops.headers.Authorization).toBe("Bearer current-key");
});

test("a fresh server with no stored key leaves a live foreign claude entry byte-identical", async () => {
  await deleteSetting("mcp.laneKey");
  const srv = await listen();
  mockState.claudeUnregistered = true;
  try {
    const foreign = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/mcp`;
    const home = mkTmp("autowire-home-");
    installClientConfig("claude", foreign, "foreign-key", home);
    const claudePath = join(home, ".claude.json");
    const before = readFileSync(claudePath, "utf-8");
    const name = uniq("claude");
    process.env.VIBEOPS_RELAY_CONFIG = writeRelay({ workdir: tmpdir(), agents: { [name]: { cmd: ["claude"], roles: ["work"] } } });

    const { wired, failed } = await ensureMcpWiring({ homeDir: home });
    expect(wired).toEqual([]);
    expect(failed).toEqual([{ name, error: `entry points at another running VibeOps server (${new URL(foreign).origin}); left unchanged` }]);
    expect(readFileSync(claudePath, "utf-8")).toBe(before);
  } finally {
    mockState.claudeUnregistered = false;
    srv.close();
  }
});

// fetch is stubbed: the old port answers, and no request leaves the test.
async function wireOldEntry(host: string, port?: string, entryKey?: string) {
  await deleteSetting("mcp.laneKey");
  const ownKey = await getLaneKey();
  const { home, settingsPath } = agyHome(`http://${host}:${OLD_PORT}/mcp`, entryKey ?? ownKey);
  const before = readFileSync(settingsPath, "utf-8");
  const name = useAgyRelay();
  const saved = process.env.PORT;
  if (port === undefined) delete process.env.PORT; else process.env.PORT = port;
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("ok"));
  try {
    const res = await ensureMcpWiring({ homeDir: home });
    return { ...res, name, before, after: readFileSync(settingsPath, "utf-8"), url: JSON.parse(readFileSync(settingsPath, "utf-8")).mcpServers.vibeops.httpUrl as string };
  } finally {
    fetchSpy.mockRestore();
    if (saved === undefined) delete process.env.PORT; else process.env.PORT = saved;
  }
}

test.each(["127.0.0.1", "localhost"])("an entry with the old port on %s is our own old address and is rewritten", async (host) => {
  const r = await wireOldEntry(host);
  expect(r.failed).toEqual([]);
  expect(r.wired).toEqual([r.name]);
  expect(r.url).toBe(`http://127.0.0.1:${DEFAULT_PORT}/mcp`);
});

test("another server's entry on the old port stays byte-identical", async () => {
  const r = await wireOldEntry("127.0.0.1", undefined, "foreign-key");
  expect(r.wired).toEqual([]);
  expect(r.failed).toEqual([{ name: r.name, error: `entry points at another running VibeOps server (http://127.0.0.1:${OLD_PORT}); left unchanged` }]);
  expect(r.after).toBe(r.before);
});

test("a server on its own PORT leaves a live entry on the old port alone", async () => {
  const r = await wireOldEntry("127.0.0.1", "45123");
  expect(r.wired).toEqual([]);
  expect(r.failed.length).toBe(1);
  expect(r.url).toBe(`http://127.0.0.1:${OLD_PORT}/mcp`);
});

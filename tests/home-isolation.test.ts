import { afterEach, beforeEach, expect, test } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadRelayConfig } from "../src/relay/config.js";
import { relayConfigPath } from "../src/relay/bootstrap-config.js";
import { buildMcpConfig, installClientConfig } from "../src/mcp/clients.js";
import { ensureMcpWiring } from "../src/mcp/autowire.js";
import { makeCodexSource } from "../src/ingest/sessions/codex.js";
import { makeClaudeCodeSource } from "../src/ingest/sessions/claude-code.js";
import { getSetting } from "../src/services/settings.js";

let home: string;
let priorHome: string | undefined;
let priorRelay: string | undefined;

beforeEach(async () => {
  await getSetting("mcp.laneKey"); // open the db under the lane's own home first
  home = mkdtempSync(join(tmpdir(), "iso-home-"));
  priorHome = process.env.VIBEOPS_HOME;
  priorRelay = process.env.VIBEOPS_RELAY_CONFIG;
  process.env.VIBEOPS_HOME = home;
  delete process.env.VIBEOPS_RELAY_CONFIG;
});
afterEach(() => {
  if (priorHome === undefined) delete process.env.VIBEOPS_HOME; else process.env.VIBEOPS_HOME = priorHome;
  if (priorRelay === undefined) delete process.env.VIBEOPS_RELAY_CONFIG; else process.env.VIBEOPS_RELAY_CONFIG = priorRelay;
  rmSync(home, { recursive: true, force: true });
});

function writeRelay(agents: Record<string, unknown>): void {
  mkdirSync(join(home, ".vibeops"), { recursive: true });
  writeFileSync(join(home, ".vibeops", "relay.json"), JSON.stringify({ workdir: tmpdir(), agents }));
}

test("relay config default path follows VIBEOPS_HOME", () => {
  writeRelay({ iso: { cmd: ["echo"], roles: ["plan"] } });
  expect(relayConfigPath()).toBe(join(home, ".vibeops", "relay.json"));
  expect(Object.keys(loadRelayConfig().agents)).toEqual(["iso"]);
});

test("MCP client configs default under VIBEOPS_HOME", () => {
  expect(buildMcpConfig("http://x/mcp", "k").claude.path).toBe(join(home, ".claude.json"));
  const { path } = installClientConfig("gemini", "http://x/mcp", "k");
  expect(path).toBe(join(home, ".gemini", "settings.json"));
});

test("autowire with VIBEOPS_HOME set writes only inside it and refuses kimi", async () => {
  writeRelay({ isoagy: { cmd: ["agy"], roles: ["work"] }, isokimi: { cmd: ["kimi-not-installed-x/kimi"], roles: ["plan"] } });
  const { wired, failed } = await ensureMcpWiring();
  expect(wired).toEqual(["isoagy"]);
  expect(existsSync(join(home, ".gemini", "antigravity-cli", "settings.json"))).toBe(true);
  expect(failed).toEqual([{ name: "isokimi", error: "kimi config lives outside VIBEOPS_HOME; not wired" }]);
  expect(JSON.parse(readFileSync(join(home, ".vibeops", "relay.json"), "utf-8")).agents.isoagy.mcp).toBe(true);
});

test("session ingest roots follow VIBEOPS_HOME", async () => {
  const day = join(home, ".codex", "sessions", "2026", "12", "21");
  mkdirSync(day, { recursive: true });
  writeFileSync(join(day, "rollout-iso.jsonl"), JSON.stringify({ timestamp: new Date().toISOString(), type: "event_msg", payload: { type: "user_message", message: "isolated" } }));
  const docs = await makeCodexSource().listSessionDocs(30);
  expect(docs.map((d) => d.ref)).toEqual(["rollout-iso"]);
  expect(await makeClaudeCodeSource().listSessionDocs(30)).toEqual([]);
});

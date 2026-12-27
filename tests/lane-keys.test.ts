import { afterAll, afterEach, beforeEach, expect, test, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const submitBatch = vi.fn();
vi.mock("../src/browser/channel.js", () => ({
  exists: vi.fn(() => true),
  list: () => [{ instanceId: "i1", browserChannel: "chrome", profileId: "p1", profileLabel: "Test", connectedAt: "" }],
  submitBatch: (...a: unknown[]) => submitBatch(...a),
}));

import { ensureMcpWiring, getLaneKey } from "../src/mcp/autowire.js";
import { laneActor } from "../src/chat/cli-mcp.js";
import { installClientConfig } from "../src/mcp/clients.js";
import { buildServer } from "../src/mcp/server.js";
import { resolveActor } from "../src/services/actors.js";
import { createProject } from "../src/services/projects.js";
import { deleteSetting, isSecretSetting, setSetting } from "../src/services/settings.js";
import { dumpDurable } from "../src/services/backup.js";
import { noActGrantReason } from "../src/browser/grants.js";
import { drainBrowserCalls } from "../src/browser/pending-grants.js";
import { cliSinks } from "../src/chat/proposals.js";
import * as store from "../src/chat/store.js";
import { DEFAULT_PORT } from "../src/runtime/port.js";

const uniq = (p: string) => `${p}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
const tmpDirs: string[] = [];
const mkTmp = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
};
const writeRelay = (cfg: unknown) => {
  const p = join(mkTmp("lane-keys-relay-"), "relay.json");
  writeFileSync(p, JSON.stringify(cfg));
  return p;
};

let priorRelayConfig: string | undefined;
beforeEach(() => {
  priorRelayConfig = process.env.VIBEOPS_RELAY_CONFIG;
  submitBatch.mockReset();
  submitBatch.mockResolvedValue({ results: [{ ok: true }], snapshot: { origin: "https://site.test", nodes: [] } });
  cliSinks.clear();
});
afterEach(() => {
  if (priorRelayConfig === undefined) delete process.env.VIBEOPS_RELAY_CONFIG;
  else process.env.VIBEOPS_RELAY_CONFIG = priorRelayConfig;
  cliSinks.clear();
});
afterAll(async () => {
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
  await deleteSetting("mcp.laneKey");
  await deleteSetting("mcp.agy.laneKey");
  await deleteSetting("mcp.gemini.laneKey");
  await deleteSetting("mcp.kimi.laneKey");
});

async function connect(apiKey: string) {
  const server = await buildServer(apiKey);
  const [c, s] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0.0.0" });
  await Promise.all([server.connect(s), client.connect(c)]);
  return client;
}

test("agy and Claude Code get different keys and actors", async () => {
  await deleteSetting("mcp.laneKey");
  await deleteSetting("mcp.agy.laneKey");

  const claudeKey = await getLaneKey();
  const agyKey = await getLaneKey("agy");
  expect(agyKey).not.toBe(claudeKey);

  const claudeActor = await resolveActor(claudeKey);
  const agyActor = await resolveActor(agyKey);
  expect(agyActor.id).not.toBe(claudeActor.id);
  expect(claudeActor.name).toBe("mcp-lanes");
  expect(agyActor.name).toBe("mcp-agy");
});

test("an agy entry with the shared key is written again at the next start, also in an account folder, a second start changes nothing", async () => {
  await deleteSetting("mcp.laneKey");
  await deleteSetting("mcp.agy.laneKey");
  const sharedKey = "shared-" + "lane-token";
  await setSetting("mcp.laneKey", sharedKey);

  const home = mkTmp("lane-keys-home-");
  const acct = mkTmp("lane-keys-acct-");
  const url = `http://127.0.0.1:${process.env.PORT ?? DEFAULT_PORT}/mcp`;
  installClientConfig("agy", url, sharedKey, home);
  installClientConfig("agy", url, sharedKey, acct);

  const lane = uniq("agy");
  process.env.VIBEOPS_RELAY_CONFIG = writeRelay({
    workdir: join(home, "work"),
    agents: { [lane]: { cmd: ["agy"], roles: ["work"], accounts: [{ id: "a1", label: "A1", configDir: acct, priority: 1 }] } },
  });

  const first = await ensureMcpWiring({ homeDir: home });
  expect(first.failed).toEqual([]);
  expect(first.wired).toEqual([lane]);

  const agyKey = await getLaneKey("agy");
  expect(agyKey).not.toBe(sharedKey);

  const paths = [home, acct].map((d) => join(d, ".gemini", "antigravity-cli", "settings.json"));
  const before = paths.map((p) => ({
    text: readFileSync(p, "utf-8"),
    stat: statSync(p, { bigint: true }),
    auth: JSON.parse(readFileSync(p, "utf-8")).mcpServers.vibeops.headers.Authorization as string,
  }));
  for (const b of before) expect(b.auth).toBe(`Bearer ${agyKey}`);

  const second = await ensureMcpWiring({ homeDir: home });
  expect(second).toEqual({ wired: [], failed: [] });
  paths.forEach((p, i) => {
    expect(readFileSync(p, "utf-8")).toBe(before[i].text);
    const after = statSync(p, { bigint: true });
    expect([after.ino, after.mtimeNs]).toEqual([before[i].stat.ino, before[i].stat.mtimeNs]);
  });
});

test("while an agy chat runs in read, a note with the Claude Code key is saved and a note with the agy key is refused", async () => {
  await deleteSetting("mcp.laneKey");
  await deleteSetting("mcp.agy.laneKey");
  const claudeKey = await getLaneKey();
  const agyKey = await getLaneKey("agy");
  const agyActor = await resolveActor(agyKey);

  const project = await createProject({ key: uniq("lk"), name: uniq("LaneKeys") });
  const sess = await store.createSession(uniq("agy-read"), "m", project.id, "read");
  const turn = randomUUID();
  const steps: unknown[] = [];
  cliSinks.set(turn, {
    sessionId: sess.id,
    actorId: agyActor.id,
    projectId: project.id,
    propose: () => {},
    step: (name, input) => { steps.push({ name, input }); return () => {}; },
  });

  const claudeClient = await connect(claudeKey);
  const agyClient = await connect(agyKey);
  try {
    const ok: any = await claudeClient.callTool({
      name: "save_note",
      arguments: { body: uniq("claude-note"), scope: "project", refId: project.id },
    });
    expect(ok.isError).not.toBe(true);
    expect(steps).toEqual([]);

    const refused: any = await agyClient.callTool({
      name: "save_note",
      arguments: { body: uniq("agy-note"), scope: "project", refId: project.id },
    });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain("read-only");
  } finally {
    cliSinks.delete(turn);
    await claudeClient.close();
    await agyClient.close();
  }
});

test("the browser permission of the agy chat does not count for a call with the Claude Code key", async () => {
  await deleteSetting("mcp.laneKey");
  await deleteSetting("mcp.agy.laneKey");
  const claudeKey = await getLaneKey();
  const agyKey = await getLaneKey("agy");
  const agyActor = await resolveActor(agyKey);

  const origin = `https://site-${Math.random().toString(36).slice(2)}.test`;
  const sess = await store.createSession(uniq("agy-browser"), "m", null, "ask");
  await store.addAlways(sess.id, { origin });
  const turn = randomUUID();
  cliSinks.set(turn, {
    sessionId: sess.id,
    actorId: agyActor.id,
    propose: () => {},
    step: () => () => {},
  });

  const claudeClient = await connect(claudeKey);
  const agyClient = await connect(agyKey);
  try {
    const act = {
      name: "browser_act",
      arguments: { instanceId: "i1", targetOrigin: origin, steps: [{ verb: "click", ref: "ref1" }] },
    };
    const denied: any = await claudeClient.callTool(act);
    expect(denied.content[0].text).toContain(noActGrantReason(origin));
    expect(submitBatch).not.toHaveBeenCalled();
    expect(drainBrowserCalls(sess.id)).toEqual([]);

    await agyClient.callTool(act);
    expect(submitBatch).toHaveBeenCalledTimes(1);
  } finally {
    cliSinks.delete(turn);
    await claudeClient.close();
    await agyClient.close();
  }
});

test("the per-program lane key setting is secret and not in a backup", async () => {
  await deleteSetting("mcp.agy.laneKey");
  expect(isSecretSetting("mcp.agy.laneKey")).toBe(true);
  await getLaneKey("agy");
  const dump = await dumpDurable();
  expect(dump.settings.some((s) => s.key === "mcp.agy.laneKey")).toBe(false);
});

test("only agy and gemini get keys of their own; kimi and others keep the first key", async () => {
  await deleteSetting("mcp.laneKey");
  await deleteSetting("mcp.agy.laneKey");
  await deleteSetting("mcp.gemini.laneKey");
  await deleteSetting("mcp.kimi.laneKey");

  const firstKey = await getLaneKey();
  const agyKey = await getLaneKey("agy");
  const geminiKey = await getLaneKey("gemini");
  const kimiKey = await getLaneKey("kimi");
  const otherKey = await getLaneKey("codex");

  expect(agyKey).not.toBe(firstKey);
  expect(geminiKey).not.toBe(firstKey);
  expect(geminiKey).not.toBe(agyKey);
  expect(kimiKey).toBe(firstKey);
  expect(otherKey).toBe(firstKey);

  const firstActor = await resolveActor(firstKey);
  expect(await laneActor("kimi")).toBe(firstActor.id);
});

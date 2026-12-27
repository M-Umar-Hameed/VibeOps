import { expect, test, vi } from "vitest";
import { createActor, resolveActor, revokeActor } from "../src/services/actors.js";
import { getSetting, setSetting } from "../src/services/settings.js";

// Stub the file writer so the install route never touches a real home directory.
const install = vi.hoisted(() => vi.fn((_client: string, _url: string, _key: string) => ({ path: "/unused", backedUp: false })));
vi.mock("../src/mcp/clients.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/mcp/clients.js")>()),
  installClientConfig: install,
}));

import { app } from "../src/api/app.js";

function uniq(prefix: string) {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

test("GET /mcp/config carries no key or client snippets", async () => {
  const { apiKey: adminKey } = await createActor({ name: uniq("mcp-admin"), kind: "human", role: "admin" });
  const { apiKey: memberKey } = await createActor({ name: uniq("mcp-lane"), kind: "agent" });
  await setSetting("mcp.laneKey", memberKey);
  const adminH = { Authorization: `Bearer ${adminKey}`, "Content-Type": "application/json" };

  const cfg = await (await app.request("/mcp/config", { headers: adminH })).json();
  expect(Object.keys(cfg).sort()).toEqual(["claudeCode", "url"]);
  expect(cfg.claudeCode.command).toContain("Bearer <your key>");
  expect(cfg.claudeCode.command).not.toContain(adminKey);
  expect(cfg.claudeCode.command).not.toContain(memberKey);

  const memberCfg = await (await app.request("/mcp/config", { headers: { Authorization: `Bearer ${memberKey}` } })).json();
  expect(Object.keys(memberCfg).sort()).toEqual(["claudeCode", "url"]);
  expect(memberCfg.claudeCode.command).not.toContain(memberKey);

  install.mockClear();
  const installed = async (client: string) => {
    const inst = await app.request("/mcp/install", { method: "POST", headers: adminH, body: JSON.stringify({ client }) });
    expect(inst.status).toBe(200);
    return install.mock.calls.at(-1)![2] as string;
  };
  // Only a program whose entry VibeOps keeps up to date itself has a key of its own.
  expect(await installed("cursor")).toBe(memberKey);
  const agyKey = await installed("agy");
  expect(agyKey).not.toBe(memberKey);
  expect(agyKey).toBe(await getSetting("mcp.agy.laneKey"));
  expect((await resolveActor(agyKey)).role).toBe("member");
});

test("GET /mcp/command: admin gets the full command with the member key, member gets 403", async () => {
  const { apiKey: adminKey } = await createActor({ name: uniq("mcp-cmd-admin"), kind: "human", role: "admin" });
  const { apiKey: memberKey } = await createActor({ name: uniq("mcp-cmd-member"), kind: "agent" });
  await setSetting("mcp.laneKey", memberKey);

  const ok = await app.request("/mcp/command", { headers: { Authorization: `Bearer ${adminKey}` } });
  expect(ok.status).toBe(200);
  const body = await ok.json();
  expect(body.command).toContain(`Bearer ${memberKey}`);
  expect(body.command).not.toContain(adminKey);

  const denied = await app.request("/mcp/command", { headers: { Authorization: `Bearer ${memberKey}` } });
  expect(denied.status).toBe(403);
  expect(await denied.json()).toEqual({ error: "forbidden" });
});

test("GET /mcp/extension-key: admin gets the member key, member gets 403", async () => {
  const { apiKey: adminKey } = await createActor({ name: uniq("mcp-ext-admin"), kind: "human", role: "admin" });
  const { apiKey: memberKey } = await createActor({ name: uniq("mcp-ext-member"), kind: "agent" });
  await setSetting("mcp.laneKey", memberKey);

  const ok = await app.request("/mcp/extension-key", { headers: { Authorization: `Bearer ${adminKey}` } });
  expect(ok.status).toBe(200);
  expect(await ok.json()).toEqual({ apiKey: memberKey });

  const denied = await app.request("/mcp/extension-key", { headers: { Authorization: `Bearer ${memberKey}` } });
  expect(denied.status).toBe(403);
  expect(await denied.json()).toEqual({ error: "forbidden" });
});

test("a revoked shared key is replaced and not handed out again", async () => {
  const { apiKey: adminKey } = await createActor({ name: uniq("mcp-rev-admin"), kind: "human", role: "admin" });
  const { actor, apiKey: dead } = await createActor({ name: uniq("mcp-rev-lane"), kind: "agent" });
  await setSetting("mcp.laneKey", dead);
  await revokeActor(actor.id);

  const res = await app.request("/mcp/extension-key", { headers: { Authorization: `Bearer ${adminKey}` } });
  const { apiKey } = await res.json();
  expect(apiKey).not.toBe(dead);
  const fresh = await resolveActor(apiKey);
  expect(fresh.role).toBe("member");
  expect(fresh.revoked).toBe(false);
  expect(await getSetting("mcp.laneKey")).toBe(apiKey);
});

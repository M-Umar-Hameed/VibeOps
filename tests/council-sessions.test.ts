import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { tmpdir } from "node:os";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RelayConfig } from "../src/relay/config.js";

vi.mock("../src/relay/invoke.js", () => ({
  runAgent: vi.fn(async () => ({ ok: false, output: "lane exploded" })),
  substituteCmd: vi.fn((cmd: string[]) => cmd),
  killTree: vi.fn(() => Promise.resolve()),
}));

import { restoreCouncilSessions, getCouncil, startCouncil, listCouncils } from "../src/council/runs.js";
import { loadCouncilSessions } from "../src/council/store.js";
import { app } from "../src/api/app.js";
import { createActor } from "../src/services/actors.js";

const config: RelayConfig = {
  workdir: tmpdir(),
  agents: {
    fake: {
      cmd: ["node", "unused", "--model", "{model}"],
      roles: ["plan", "work", "review"],
      models: [{ name: "fast", tier: "free", quality: 2 }],
    },
  },
};
const relayConfigPath = join(mkdtempSync(join(tmpdir(), "council-delete-relay-")), "relay.json");
let prevRelayEnv: string | undefined;
let h: Record<string, string>;
let member: Record<string, string>;
beforeAll(async () => {
  writeFileSync(relayConfigPath, JSON.stringify(config));
  prevRelayEnv = process.env.VIBEOPS_RELAY_CONFIG;
  process.env.VIBEOPS_RELAY_CONFIG = relayConfigPath;
  const admin = await createActor({ name: `council-del-${Date.now()}`, kind: "human", role: "admin" });
  h = { Authorization: `Bearer ${admin.apiKey}` };
  const m = await createActor({ name: `council-del-m-${Date.now()}`, kind: "human", role: "member" });
  member = { Authorization: `Bearer ${m.apiKey}` };
});
afterAll(() => {
  if (prevRelayEnv === undefined) delete process.env.VIBEOPS_RELAY_CONFIG;
  else process.env.VIBEOPS_RELAY_CONFIG = prevRelayEnv;
});

const seed = (id: string, status: string) => restoreCouncilSessions([{
  id, prompt: "a long enough idea prompt", status, round: 1, output: "",
  startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(),
} as any]);

async function waitFailed(id: string) {
  for (let i = 0; i < 500; i++) {
    if (getCouncil(id).status === "failed") return getCouncil(id) as any;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("never failed");
}

describe("council failure cause", () => {
  it("a failed run exposes its cause on GET /council/:id", async () => {
    const { councilId } = await startCouncil("x", config, { prompt: "a long enough idea prompt" });
    await waitFailed(councilId);
    const res = await app.request(`/council/${councilId}`, { headers: h });
    expect((await res.json()).error).toMatch(/failed: lane exploded/);
  });

  it("a session left running by a restart reports why it failed", async () => {
    const id = `restart-${Date.now()}`;
    await seed(id, "running");
    expect((getCouncil(id) as any).error).toBe("server restarted while the session was running");
  });
});

describe("DELETE /council/:id", () => {
  it("removes a finished session from memory and the store", async () => {
    for (const status of ["stopped", "failed", "consumed", "decided"]) {
      const id = `del-${status}-${Date.now()}`;
      await seed(id, status);
      const res = await app.request(`/council/${id}`, { method: "DELETE", headers: h });
      expect(res.status).toBe(200);
      expect(listCouncils().some((s) => s.id === id)).toBe(false);
      await new Promise((r) => setTimeout(r, 50));
      expect((await loadCouncilSessions()).some((s: any) => s.id === id)).toBe(false);
    }
  });

  it("refuses in-flight sessions with 409", async () => {
    const id = `del-awaiting-${Date.now()}`;
    await seed(id, "awaiting-answers");
    const res = await app.request(`/council/${id}`, { method: "DELETE", headers: h });
    expect(res.status).toBe(409);
    expect(listCouncils().some((s) => s.id === id)).toBe(true);
  });

  it("404s an unknown id and 403s a non-admin", async () => {
    expect((await app.request(`/council/nope-${Date.now()}`, { method: "DELETE", headers: h })).status).toBe(404);
    const id = `del-member-${Date.now()}`;
    await seed(id, "stopped");
    expect((await app.request(`/council/${id}`, { method: "DELETE", headers: member })).status).toBe(403);
  });
});

describe("council routes reject malformed JSON", () => {
  it.each(["/council/evaluate", "/council/x/answers", "/council/x/create-ticket"])("%s", async (path) => {
    const res = await app.request(path, { method: "POST", headers: { ...h, "Content-Type": "application/json" }, body: "{not json" });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("invalid JSON body");
  });

  it("a JSON null body reads as missing fields, not a 500", async () => {
    const res = await app.request("/council/evaluate", { method: "POST", headers: { ...h, "Content-Type": "application/json" }, body: "null" });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("prompt string required");
  });
});

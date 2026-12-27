import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createActor } from "../src/services/actors.js";
import { app } from "../src/api/app.js";
import { loadRelayConfig } from "../src/relay/config.js";
import { setRelayWriteGuard } from "../src/relay/bootstrap-config.js";

function uniq(prefix: string) {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

async function adminHeaders(): Promise<Record<string, string>> {
  const { apiKey } = await createActor({ name: uniq("lane-loop-admin"), kind: "human", role: "admin" });
  return { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
}

let tempRoot: string;
let relayConfigPath: string;
let prevHome: string | undefined;
let prevRelayConfig: string | undefined;

// A lane made before loop existed: local, with its program and no loop key.
const OLD_LOCAL = {
  local: true,
  baseUrl: "http://127.0.0.1:8080/v1",
  cmd: ["claude", "--model", "{model}", "-p"],
  roles: ["work"],
  models: [{ name: "qwen", tier: "free", quality: 1 }],
  env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:8080/local-llm/old-local", ANTHROPIC_API_KEY: "vo-" + "local-test" },
};

function seed(extraAgents: Record<string, unknown>): void {
  writeFileSync(
    relayConfigPath,
    JSON.stringify(
      {
        workdir: tempRoot,
        agents: {
          fake: { cmd: [process.execPath, "-e", "0", "{prompt}"], roles: ["plan", "work", "review"] },
          ...extraAgents,
        },
      },
      null,
      2,
    ),
    "utf-8",
  );
}

function readAgents(): Record<string, any> {
  return JSON.parse(readFileSync(relayConfigPath, "utf-8")).agents;
}

beforeEach(() => {
  prevHome = process.env.VIBEOPS_HOME;
  prevRelayConfig = process.env.VIBEOPS_RELAY_CONFIG;
  tempRoot = mkdtempSync(join(tmpdir(), "vibeops-lane-loop-"));
  const tempHome = join(tempRoot, "home");
  mkdirSync(tempHome, { recursive: true });
  relayConfigPath = join(tempRoot, "relay.json");
  process.env.VIBEOPS_HOME = tempHome;
  process.env.VIBEOPS_RELAY_CONFIG = relayConfigPath;
});

afterEach(() => {
  setRelayWriteGuard(() => false);
  if (prevHome === undefined) delete process.env.VIBEOPS_HOME;
  else process.env.VIBEOPS_HOME = prevHome;
  if (prevRelayConfig === undefined) delete process.env.VIBEOPS_RELAY_CONFIG;
  else process.env.VIBEOPS_RELAY_CONFIG = prevRelayConfig;
  rmSync(tempRoot, { recursive: true, force: true });
});

describe("the loop of a local lane", () => {
  it("GET /forge/agents hands out a local lane without loop as program, own as own, and other lanes no loop", async () => {
    seed({ "old-local": OLD_LOCAL, "new-local": { ...OLD_LOCAL, loop: "own" } });
    const h = await adminHeaders();
    const list = await (await app.request("/forge/agents", { headers: h })).json();
    const find = (n: string) => list.find((a: { name: string }) => a.name === n);
    expect(find("old-local").loop).toBe("program");
    expect(find("new-local").loop).toBe("own");
    expect(find("fake")).not.toHaveProperty("loop");
  });

  it("PATCH loop own writes it and keeps roles, models, cmd and env unchanged", async () => {
    seed({ "old-local": OLD_LOCAL });
    const h = await adminHeaders();
    const before = readAgents()["old-local"];

    const res = await app.request("/relay/agents/old-local", {
      method: "PATCH",
      headers: h,
      body: JSON.stringify({ loop: "own" }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ name: "old-local", roles: before.roles, models: before.models, loop: "own" });

    expect(readAgents()["old-local"]).toEqual({ ...before, loop: "own" });
    expect(loadRelayConfig(relayConfigPath).agents["old-local"].loop).toBe("own");
  });

  it("PATCH loop program works for a lane with a cmd", async () => {
    seed({ "own-local": { ...OLD_LOCAL, loop: "own" } });
    const h = await adminHeaders();
    const res = await app.request("/relay/agents/own-local", {
      method: "PATCH",
      headers: h,
      body: JSON.stringify({ loop: "program" }),
    });
    expect(res.status).toBe(200);
    expect((await res.json()).loop).toBe("program");
    expect(readAgents()["own-local"].loop).toBe("program");
    expect(readAgents()["own-local"].cmd).toEqual(OLD_LOCAL.cmd);
  });

  it("PATCH loop program is refused without a cmd and leaves relay.json byte for byte", async () => {
    seed({ "bare-local": { local: true, baseUrl: "http://127.0.0.1:8080/v1", roles: ["work"], loop: "own" } });
    const h = await adminHeaders();
    const before = readFileSync(relayConfigPath);

    const res = await app.request("/relay/agents/bare-local", {
      method: "PATCH",
      headers: h,
      body: JSON.stringify({ loop: "program" }),
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("this lane has no program to go back to");
    expect(readFileSync(relayConfigPath).equals(before)).toBe(true);
  });

  it("PATCH loop refuses a lane that is not local and a wrong value, and leaves relay.json byte for byte", async () => {
    seed({
      "old-local": OLD_LOCAL,
      "no-url": { local: true, cmd: ["claude", "-p"], roles: ["work"] },
    });
    const h = await adminHeaders();
    const before = readFileSync(relayConfigPath);

    const notLocal = await app.request("/relay/agents/fake", {
      method: "PATCH",
      headers: h,
      body: JSON.stringify({ loop: "own" }),
    });
    expect(notLocal.status).toBe(400);
    expect((await notLocal.json()).error).toBe("only a local lane can change its loop");

    const noUrl = await app.request("/relay/agents/no-url", {
      method: "PATCH",
      headers: h,
      body: JSON.stringify({ loop: "own" }),
    });
    expect(noUrl.status).toBe(400);
    expect((await noUrl.json()).error).toBe("only a local lane can change its loop");

    for (const loop of ["bogus", "", null]) {
      const res = await app.request("/relay/agents/old-local", {
        method: "PATCH",
        headers: h,
        body: JSON.stringify({ loop }),
      });
      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe('loop must be "own" or "program"');
    }

    expect(readFileSync(relayConfigPath).equals(before)).toBe(true);
  });

  it("PATCH with roles only still works for every lane and adds no loop to a lane that has none", async () => {
    seed({ "old-local": OLD_LOCAL });
    const h = await adminHeaders();

    const fake = await app.request("/relay/agents/fake", {
      method: "PATCH",
      headers: h,
      body: JSON.stringify({ roles: ["work"] }),
    });
    expect(fake.status).toBe(200);
    expect(await fake.json()).not.toHaveProperty("loop");

    const local = await app.request("/relay/agents/old-local", {
      method: "PATCH",
      headers: h,
      body: JSON.stringify({ roles: ["work"] }),
    });
    expect(local.status).toBe(200);
    expect((await local.json()).loop).toBe("program");

    const agents = readAgents();
    expect(agents.fake.roles).toEqual(["work"]);
    expect(agents["old-local"].roles).toEqual(["work"]);
    expect(agents["old-local"]).not.toHaveProperty("loop");
  });
});

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createActor } from "../src/services/actors.js";
import { app } from "../src/api/app.js";
import { loadRelayConfig, resolveCmd, validateRelayConfig } from "../src/relay/config.js";
import { setRelayWriteGuard } from "../src/relay/bootstrap-config.js";
import {
  buildLocalLane,
  LOCAL_LANE_NAME_RE,
  localWorkerPromptPath,
  validateLocalLaneInput,
} from "../src/relay/local-lane.js";

function uniq(prefix: string) {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

async function adminHeaders(): Promise<Record<string, string>> {
  const { apiKey } = await createActor({ name: uniq("local-lane-admin"), kind: "human", role: "admin" });
  return { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
}

let tempRoot: string;
let relayConfigPath: string;
let tempHome: string;
let prevHome: string | undefined;
let prevRelayConfig: string | undefined;

function seedRelayConfig(extraAgents: Record<string, unknown> = {}): void {
  writeFileSync(
    relayConfigPath,
    JSON.stringify(
      {
        workdir: tempRoot,
        agents: {
          fake: { cmd: [process.execPath, "-e", "0", "{prompt}"], roles: ["plan", "work", "review"] },
          deepseek: { cmd: ["claude", "--model", "{model}", "-p"], roles: ["work"] },
          ...extraAgents,
        },
      },
      null,
      2,
    ),
    "utf-8",
  );
}

beforeEach(() => {
  prevHome = process.env.VIBEOPS_HOME;
  prevRelayConfig = process.env.VIBEOPS_RELAY_CONFIG;
  tempRoot = mkdtempSync(join(tmpdir(), "vibeops-local-lane-"));
  tempHome = join(tempRoot, "home");
  mkdirSync(tempHome, { recursive: true });
  relayConfigPath = join(tempRoot, "relay.json");
  process.env.VIBEOPS_HOME = tempHome;
  process.env.VIBEOPS_RELAY_CONFIG = relayConfigPath;
  seedRelayConfig();
});

afterEach(() => {
  setRelayWriteGuard(() => false);
  if (prevHome === undefined) delete process.env.VIBEOPS_HOME;
  else process.env.VIBEOPS_HOME = prevHome;
  if (prevRelayConfig === undefined) delete process.env.VIBEOPS_RELAY_CONFIG;
  else process.env.VIBEOPS_RELAY_CONFIG = prevRelayConfig;
  rmSync(tempRoot, { recursive: true, force: true });
});

describe("local model lanes", () => {
  it("POST /relay/agents/local creates a lane with expected agent shape and env", async () => {
    const h = await adminHeaders();
    const res1 = await app.request("/relay/agents/local", {
      method: "POST",
      headers: h,
      body: JSON.stringify({
        name: "qwen-coder",
        baseUrl: "http://127.0.0.1:8080/v1/",
        model: "qwen2.5-coder:32b",
      }),
    });
    expect(res1.status).toBe(201);
    const body1 = await res1.json();
    expect(body1).toEqual({
      name: "qwen-coder",
      baseUrl: "http://127.0.0.1:8080/v1",
      model: "qwen2.5-coder:32b",
    });
    expect(body1.apiKey).toBeUndefined();
    expect(body1.ANTHROPIC_API_KEY).toBeUndefined();

    const res2 = await app.request("/relay/agents/local", {
      method: "POST",
      headers: h,
      body: JSON.stringify({
        name: "llama-local",
        baseUrl: "https://127.0.0.1:9000/v1",
        model: "llama-3.3-70b",
        contextTokens: 32768,
      }),
    });
    expect(res2.status).toBe(201);

    const saved = JSON.parse(readFileSync(relayConfigPath, "utf-8"));
    const lane1 = saved.agents["qwen-coder"];
    const lane2 = saved.agents["llama-local"];

    expect(lane1.local).toBe(true);
    expect(lane1.baseUrl).toBe("http://127.0.0.1:8080/v1");
    expect(lane1.models).toEqual([{ name: "qwen2.5-coder:32b", tier: "free", quality: 1 }]);
    expect(lane1.roles).toEqual(["work"]);
    expect(lane1.promptDelivery).toBe("stdin");
    expect(lane1.mcp).toBe(true);
    expect(lane1.cmd).toEqual([
      "claude",
      "--model",
      "{model}",
      "-p",
      "--disable-slash-commands",
      "--system-prompt-file",
      localWorkerPromptPath(),
    ]);
    expect(existsSync(lane1.cmd[lane1.cmd.length - 1])).toBe(true);

    expect(lane1.env.ANTHROPIC_BASE_URL.endsWith("/local-llm/qwen-coder")).toBe(true);
    expect(lane1.env.ANTHROPIC_API_KEY.startsWith("vo-local-")).toBe(true);
    expect(lane2.env.ANTHROPIC_API_KEY.startsWith("vo-local-")).toBe(true);
    expect(lane1.env.ANTHROPIC_API_KEY).not.toBe(lane2.env.ANTHROPIC_API_KEY);
    expect(lane1.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe("65536");
    expect(lane2.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe("32768");
    expect(lane1.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe("8192");
    expect(lane1.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe("1");
    expect(resolve(lane1.env.CLAUDE_CONFIG_DIR).startsWith(resolve(tempHome))).toBe(true);
    expect(existsSync(lane1.env.CLAUDE_CONFIG_DIR)).toBe(true);
  });

  it("POST /relay/agents/local rejects duplicate name with 409 and leaves relay.json byte-identical", async () => {
    const h = await adminHeaders();
    const first = await app.request("/relay/agents/local", {
      method: "POST",
      headers: h,
      body: JSON.stringify({ name: "my-local", baseUrl: "http://127.0.0.1:8080/v1", model: "qwen3" }),
    });
    expect(first.status).toBe(201);

    const beforeBytes = readFileSync(relayConfigPath);
    const dup = await app.request("/relay/agents/local", {
      method: "POST",
      headers: h,
      body: JSON.stringify({ name: "my-local", baseUrl: "http://127.0.0.1:8081/v1", model: "other" }),
    });
    expect(dup.status).toBe(409);
    expect(readFileSync(relayConfigPath).equals(beforeBytes)).toBe(true);
  });

  it("POST /relay/agents/local rejects bad baseUrl, name, model, contextTokens, and extra fields with 400", async () => {
    const h = await adminHeaders();
    const badPayloads = [
      { name: "ok-name", baseUrl: "ftp://x", model: "m" },
      { name: "ok-name", baseUrl: "not a url", model: "m" },
      { name: "ok-name", baseUrl: "http://u:p@h", model: "m" },
      { name: "a:b", baseUrl: "http://127.0.0.1:8080/v1", model: "m" },
      { name: "__proto__", baseUrl: "http://127.0.0.1:8080/v1", model: "m" },
      { name: "", baseUrl: "http://127.0.0.1:8080/v1", model: "m" },
      { name: "a".repeat(40), baseUrl: "http://127.0.0.1:8080/v1", model: "m" },
      { name: "ok-name", baseUrl: "http://127.0.0.1:8080/v1", model: "   " },
      { name: "ok-name", baseUrl: "http://127.0.0.1:8080/v1", model: "m", contextTokens: 0 },
      { name: "ok-name", baseUrl: "http://127.0.0.1:8080/v1", model: "m", contextTokens: 1.5 },
      { name: "ok-name", baseUrl: "http://127.0.0.1:8080/v1", model: "m", extra: true },
    ];

    for (const payload of badPayloads) {
      expect(validateLocalLaneInput(payload).ok).toBe(false);
      const res = await app.request("/relay/agents/local", {
        method: "POST",
        headers: h,
        body: JSON.stringify(payload),
      });
      expect(res.status).toBe(400);
    }

    expect(LOCAL_LANE_NAME_RE.test("__proto__")).toBe(false);
    expect(LOCAL_LANE_NAME_RE.test("valid_Name-1")).toBe(true);
  });

  it("generated config passes validateRelayConfig and loadRelayConfig, and resolveCmd substitutes the model", async () => {
    const h = await adminHeaders();
    const res = await app.request("/relay/agents/local", {
      method: "POST",
      headers: h,
      body: JSON.stringify({
        name: "local-1",
        baseUrl: "http://127.0.0.1:8080/v1",
        model: "qwen3-coder",
      }),
    });
    expect(res.status).toBe(201);

    const raw = JSON.parse(readFileSync(relayConfigPath, "utf-8"));
    const validated = validateRelayConfig(raw, relayConfigPath);
    const loaded = loadRelayConfig(relayConfigPath);
    expect(validated.agents["local-1"]).toBeDefined();
    expect(loaded.agents["local-1"].local).toBe(true);
    expect(resolveCmd(loaded.agents["local-1"], "qwen3-coder")).toEqual([
      "claude",
      "--model",
      "qwen3-coder",
      "-p",
      "--disable-slash-commands",
      "--system-prompt-file",
      localWorkerPromptPath(),
    ]);

    const direct = buildLocalLane(
      { baseUrl: "http://127.0.0.1:8080/v1", model: "m1" },
      "direct",
      "http://127.0.0.1:8787",
      "vo-local-test",
    );
    expect(resolveCmd(direct)).toContain("m1");
  });

  it("POST /relay/agents/local requires admin", async () => {
    const payload = JSON.stringify({
      name: "unauth-lane",
      baseUrl: "http://127.0.0.1:8080/v1",
      model: "qwen3",
    });

    const missingKey = await app.request("/relay/agents/local", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: payload,
    });
    expect(missingKey.status).toBe(401);

    const { apiKey } = await createActor({ name: uniq("local-lane-user"), kind: "human", role: "member" });
    const nonAdmin = await app.request("/relay/agents/local", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: payload,
    });
    expect(nonAdmin.status).toBe(403);
  });

  it("DELETE /relay/agents/local/:name refuses non-local agents with 400 and unknown agents with 404", async () => {
    const h = await adminHeaders();

    const delFake = await app.request("/relay/agents/local/fake", { method: "DELETE", headers: h });
    expect(delFake.status).toBe(400);

    const delLegacy = await app.request("/relay/agents/local/deepseek", { method: "DELETE", headers: h });
    expect(delLegacy.status).toBe(400);

    const delUnknown = await app.request("/relay/agents/local/no-such-lane", { method: "DELETE", headers: h });
    expect(delUnknown.status).toBe(404);
  });

  it("DELETE /relay/agents/local/:name removes a created lane and its config dir, and relay.json still loads", async () => {
    const h = await adminHeaders();
    const createRes = await app.request("/relay/agents/local", {
      method: "POST",
      headers: h,
      body: JSON.stringify({
        name: "temp-local",
        baseUrl: "http://127.0.0.1:8080/v1",
        model: "qwen3",
      }),
    });
    expect(createRes.status).toBe(201);

    const createdCfg = loadRelayConfig(relayConfigPath);
    const configDir = createdCfg.agents["temp-local"].env?.CLAUDE_CONFIG_DIR as string;
    const laneDir = dirname(configDir);
    expect(existsSync(configDir)).toBe(true);

    const delRes = await app.request("/relay/agents/local/temp-local", { method: "DELETE", headers: h });
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toEqual({ name: "temp-local" });

    expect(existsSync(laneDir)).toBe(false);
    const reloaded = loadRelayConfig(relayConfigPath);
    expect(reloaded.agents["temp-local"]).toBeUndefined();
    expect(reloaded.agents["fake"]).toBeDefined();
  });

  it("prompt file exists at localWorkerPromptPath() and contains no owner-specific paths", () => {
    const promptPath = localWorkerPromptPath();
    expect(existsSync(promptPath)).toBe(true);
    const content = readFileSync(promptPath, "utf-8");
    expect(content).not.toContain("F:\\");
    expect(content).not.toContain("C:\\Users");
  });
});

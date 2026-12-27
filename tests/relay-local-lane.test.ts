import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createActor } from "../src/services/actors.js";
import { deleteSetting, getSetting, setSetting } from "../src/services/settings.js";
import { app } from "../src/api/app.js";
import { loadRelayConfig, resolveCmd, validateRelayConfig } from "../src/relay/config.js";
import { setRelayWriteGuard } from "../src/relay/bootstrap-config.js";
import { runAgent } from "../src/relay/dispatch.js";
import {
  buildLocalLane,
  LOCAL_LANE_NAME_RE,
  localWorkerPromptPath,
  upstreamKeySetting,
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

describe("a new local lane runs without any program installed", () => {
  it("takes every stage in the own loop; a lane without loop still starts its command", async () => {
    const server = createServer((req, res) => {
      if (req.url?.endsWith("/models")) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream", Connection: "close" });
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "done" } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
      const lane = {
        ...buildLocalLane({ baseUrl, model: "local-test" }, "nolane", "http://127.0.0.1:1", "vo-local-test"),
        cmd: ["definitely-not-installed"],
      };
      const own = await runAgent(lane, "say done", tempRoot);
      expect(own.ok).toBe(true);
      expect(own.output).toContain("done");

      const old = await runAgent(
        { cmd: [process.execPath, "-e", "process.stdout.write('ran')", "{prompt}"], roles: ["work"], local: true, baseUrl },
        "x",
        tempRoot,
      );
      expect(old.output).toContain("ran");
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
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
    // A new lane takes every stage in the own loop (it used to be work-only, running the claude program).
    expect(lane1.loop).toBe("own");
    expect(lane1.roles).toEqual(["plan", "work", "review"]);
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
    expect(lane1.env.CLAUDE_CODE_ATTRIBUTION_HEADER).toBe("0");
    expect(lane1.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBe("1");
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

  it("POST /relay/agents/local stores upstreamKey in settings without writing it to relay.json or response", async () => {
    const h = await adminHeaders();
    const secret = "upstream-test-secret-a";
    const res = await app.request("/relay/agents/local", {
      method: "POST",
      headers: h,
      body: JSON.stringify({
        name: "vllm-lane",
        baseUrl: "http://127.0.0.1:8000/v1",
        model: "qwen3",
        upstreamKey: secret,
      }),
    });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body).toEqual({
      name: "vllm-lane",
      baseUrl: "http://127.0.0.1:8000/v1",
      model: "qwen3",
    });
    expect(JSON.stringify(body)).not.toContain(secret);

    const rawCfg = readFileSync(relayConfigPath, "utf-8");
    expect(rawCfg).not.toContain(secret);
    const saved = JSON.parse(rawCfg);
    expect(saved.agents["vllm-lane"].keySetting).toBe(upstreamKeySetting("vllm-lane"));
    expect(await getSetting(upstreamKeySetting("vllm-lane"))).toBe(secret);

    await deleteSetting(upstreamKeySetting("vllm-lane"));
  });

  it.each(["", 123, "bad\nkey", "a".repeat(513)])("POST /relay/agents/local rejects invalid upstreamKey (%p)", async (badKey) => {
    const h = await adminHeaders();
    const res = await app.request("/relay/agents/local", {
      method: "POST",
      headers: h,
      body: JSON.stringify({
        name: "bad-key-lane",
        baseUrl: "http://127.0.0.1:8000/v1",
        model: "qwen3",
        upstreamKey: badKey,
      }),
    });
    expect(res.status).toBe(400);
  });

  it("POST /relay/agents/local removes upstreamKey setting if writeRelayConfig fails", async () => {
    const h = await adminHeaders();
    setRelayWriteGuard(() => true);
    const res = await app.request("/relay/agents/local", {
      method: "POST",
      headers: h,
      body: JSON.stringify({
        name: "fail-write-lane",
        baseUrl: "http://127.0.0.1:8000/v1",
        model: "qwen3",
        upstreamKey: "sk-orphan-check",
      }),
    });
    expect(res.status).toBe(409);
    expect(await getSetting(upstreamKeySetting("fail-write-lane"))).toBeNull();
  });

  it("DELETE /relay/agents/local/:name removes managed upstreamKey setting but preserves hand-edited keySetting", async () => {
    const h = await adminHeaders();
    const createRes = await app.request("/relay/agents/local", {
      method: "POST",
      headers: h,
      body: JSON.stringify({
        name: "managed-key-lane",
        baseUrl: "http://127.0.0.1:8000/v1",
        model: "qwen3",
        upstreamKey: "sk-managed",
      }),
    });
    expect(createRes.status).toBe(201);
    expect(await getSetting(upstreamKeySetting("managed-key-lane"))).toBe("sk-managed");

    const delManaged = await app.request("/relay/agents/local/managed-key-lane", { method: "DELETE", headers: h });
    expect(delManaged.status).toBe(200);
    expect(await getSetting(upstreamKeySetting("managed-key-lane"))).toBeNull();

    const customSetting = uniq("custom.key.setting");
    await setSetting(customSetting, "keep-me");
    seedRelayConfig({
      "hand-edited-lane": {
        local: true,
        baseUrl: "http://127.0.0.1:8000/v1",
        keySetting: customSetting,
        cmd: ["claude", "-p"],
        roles: ["work"],
      },
    });
    const delCustom = await app.request("/relay/agents/local/hand-edited-lane", { method: "DELETE", headers: h });
    expect(delCustom.status).toBe(200);
    expect(await getSetting(customSetting)).toBe("keep-me");
    await deleteSetting(customSetting);
  });
});

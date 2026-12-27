import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { app } from "../src/api/app.js";
import {
  MIN_TOK_PER_S,
  runLocalCheck,
  SERVER_TIMEOUT_MS,
  SPEED_MAX_TOKENS,
  SPEED_PROMPT,
  SPEED_TIMEOUT_MS,
  TASK_PROMPT,
  TASK_TIMEOUT_MS,
  TOOLS_TIMEOUT_MS,
} from "../src/relay/local-check.js";
import { setRelayWriteGuard } from "../src/relay/bootstrap-config.js";
import { createActor } from "../src/services/actors.js";
import { getSetting } from "../src/services/settings.js";
import { clearSetting, withSetting } from "./helpers/settings.js";

function uniq(prefix: string) {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

async function adminHeaders(): Promise<Record<string, string>> {
  const { apiKey } = await createActor({ name: uniq("local-check-admin"), kind: "human", role: "admin" });
  return { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
}

async function memberHeaders(): Promise<Record<string, string>> {
  const { apiKey } = await createActor({ name: uniq("local-check-member"), kind: "human", role: "member" });
  return { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
}

function sseChunk(obj: unknown): string {
  return `data: ${JSON.stringify(obj)}\n\n`;
}

let tempRoot: string;
let relayConfigPath: string;
let tempHome: string;
let prevHome: string | undefined;
let prevRelayConfig: string | undefined;
const servers: Array<ReturnType<typeof createServer>> = [];
const createdLanes: string[] = [];

function seedRelayConfig(extraAgents: Record<string, unknown> = {}): void {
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

async function startMockServer(
  handler: (req: IncomingMessage, res: ServerResponse, body: any) => void | Promise<void>,
): Promise<string> {
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      let parsed: any = null;
      if (raw) {
        try {
          parsed = JSON.parse(raw);
        } catch {
          parsed = raw;
        }
      }
      void handler(req, res, parsed);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("unexpected server address");
  return `http://127.0.0.1:${addr.port}/v1`;
}

async function createLane(
  headers: Record<string, string>,
  name: string,
  baseUrl: string,
  model = "qwen-test",
): Promise<void> {
  createdLanes.push(name);
  const res = await app.request("/relay/agents/local", {
    method: "POST",
    headers,
    body: JSON.stringify({ name, baseUrl, model }),
  });
  expect(res.status).toBe(201);
}

const CHECK_TASK_FIXTURE = fileURLToPath(new URL("./fixtures/check-task-agent.mjs", import.meta.url));

// The fake worker is a program: a new lane runs in the own loop, which never starts cmd, so these lanes keep loop "program".
function useFakeWorker(name: string, env: Record<string, string>): void {
  const cfg = JSON.parse(readFileSync(relayConfigPath, "utf-8")) as {
    agents: Record<string, { cmd?: string[]; env?: Record<string, string>; loop?: string }>;
  };
  const agent = cfg.agents[name];
  if (!agent) throw new Error(`missing agent ${name}`);
  agent.cmd = [process.execPath, CHECK_TASK_FIXTURE];
  agent.loop = "program";
  agent.env = { ...(agent.env ?? {}), ...env };
  writeFileSync(relayConfigPath, JSON.stringify(cfg, null, 2), "utf-8");
}

function okToolsStream(res: ServerResponse, argsJson = '{"file_path":"package.json"}'): void {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  res.write(
    sseChunk({
      choices: [
        {
          delta: {
            tool_calls: [
              {
                index: 0,
                id: "call_1",
                type: "function",
                function: { name: "Read", arguments: argsJson },
              },
            ],
          },
          finish_reason: "tool_calls",
        },
      ],
    }),
  );
  res.end("data: [DONE]\n\n");
}

beforeEach(() => {
  prevHome = process.env.VIBEOPS_HOME;
  prevRelayConfig = process.env.VIBEOPS_RELAY_CONFIG;
  tempRoot = mkdtempSync(join(tmpdir(), "vibeops-local-check-"));
  tempHome = join(tempRoot, "home");
  mkdirSync(tempHome, { recursive: true });
  relayConfigPath = join(tempRoot, "relay.json");
  process.env.VIBEOPS_HOME = tempHome;
  process.env.VIBEOPS_RELAY_CONFIG = relayConfigPath;
  seedRelayConfig();
});

afterEach(async () => {
  setRelayWriteGuard(() => false);
  for (const name of createdLanes.splice(0)) {
    await clearSetting(`forge.localCheck.${name}`);
  }
  await Promise.all(
    servers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))),
  );
  if (prevHome === undefined) delete process.env.VIBEOPS_HOME;
  else process.env.VIBEOPS_HOME = prevHome;
  if (prevRelayConfig === undefined) delete process.env.VIBEOPS_RELAY_CONFIG;
  else process.env.VIBEOPS_RELAY_CONFIG = prevRelayConfig;
  rmSync(tempRoot, { recursive: true, force: true });
});

describe("local model onboarding check", () => {
  it("exports expected constants", () => {
    expect(MIN_TOK_PER_S).toBe(10);
    expect(SERVER_TIMEOUT_MS).toBe(10_000);
    expect(SPEED_MAX_TOKENS).toBe(300);
    expect(SPEED_TIMEOUT_MS).toBeGreaterThan(0);
    expect(TOOLS_TIMEOUT_MS).toBeGreaterThan(0);
    expect(TASK_TIMEOUT_MS).toBe(600_000);
    expect(SPEED_PROMPT.length).toBeGreaterThan(0);
    expect(TASK_PROMPT.length).toBeGreaterThan(0);
  });

  it("full pass with data[].id, predicted_per_second, Read tool_use, and task edit persists setting", async () => {
    const calls: string[] = [];
    const baseUrl = await startMockServer((req, res, body) => {
      calls.push(`${req.method} ${req.url} stream=${Boolean(body?.stream)}`);
      if (req.url === "/v1/models") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "qwen-test" }, { id: "other" }] }));
        return;
      }
      if (req.url === "/v1/chat/completions" && body?.stream === false) {
        expect(body.max_tokens).toBe(SPEED_MAX_TOKENS);
        expect(body.messages?.[0]?.content).toBe(SPEED_PROMPT);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ timings: { predicted_per_second: 25 } }));
        return;
      }
      if (req.url === "/v1/chat/completions" && body?.stream === true) {
        okToolsStream(res);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const h = await adminHeaders();
    await createLane(h, "lane-full", baseUrl);
    const cwdOut = join(tempRoot, "cwd-full.txt");
    const promptOut = join(tempRoot, "prompt-full.txt");
    useFakeWorker("lane-full", {
      FAKE_TASK_MODE: "fix",
      FAKE_CWD_OUT: cwdOut,
      FAKE_PROMPT_OUT: promptOut,
    });

    const res = await app.request("/relay/agents/local/lane-full/check", {
      method: "POST",
      headers: h,
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.steps).toHaveLength(5);
    expect(body.steps.map((s: any) => s.name)).toEqual(["server", "speed", "context", "tools", "task"]);
    expect(body.steps.every((s: any) => s.ok === true && typeof s.ms === "number")).toBe(true);
    expect(body.steps[0].detail).toContain('model "qwen-test" listed (2 models)');
    expect(body.steps[1].detail).toBe("25.0 tok/s");
    expect(body.steps[2].detail).toBe("the server does not tell its context size");
    expect(body.steps[3].detail).toContain("package.json");
    expect(body.steps[4].detail).toContain("turns 3");

    expect(readFileSync(promptOut, "utf-8")).toBe(TASK_PROMPT);
    expect(existsSync(readFileSync(cwdOut, "utf-8"))).toBe(false);

    // The context step asks the program endpoints of the server (none exists in this mock) once each.
    expect(calls).toEqual([
      "GET /v1/models stream=false",
      "POST /v1/chat/completions stream=false",
      "GET /api/version stream=false",
      "GET /api/v1/models stream=false",
      "GET /props stream=false",
      "POST /v1/chat/completions stream=true",
    ]);

    const rawSetting = await getSetting("forge.localCheck.lane-full");
    expect(rawSetting).not.toBeNull();
    const parsed = JSON.parse(rawSetting!);
    expect(parsed.ok).toBe(true);
    expect(Date.parse(parsed.at)).not.toBeNaN();
    expect(parsed.steps).toEqual(body.steps);
  });

  it("server passes with models[].name and speed falls back to usage.completion_tokens / elapsed", async () => {
    const baseUrl = await startMockServer(async (req, res, body) => {
      if (req.url === "/v1/models") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ models: [{ name: "qwen-test" }] }));
        return;
      }
      if (req.url === "/v1/chat/completions" && body?.stream === false) {
        await new Promise((r) => setTimeout(r, 20));
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ usage: { completion_tokens: 100 } }));
        return;
      }
      if (req.url === "/v1/chat/completions" && body?.stream === true) {
        okToolsStream(res);
      }
    });

    const h = await adminHeaders();
    await createLane(h, "lane-fallback", baseUrl);
    useFakeWorker("lane-fallback", { FAKE_TASK_MODE: "fix" });

    const res = await app.request("/relay/agents/local/lane-fallback/check", {
      method: "POST",
      headers: h,
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.steps).toHaveLength(5);
    expect(body.steps[0].detail).toContain('model "qwen-test" listed (1 models)');
    expect(body.steps[1].detail).toMatch(/^\d+\.\d tok\/s$/);
  });

  it("server fails when model is not listed and stops before speed", async () => {
    const calls: string[] = [];
    const baseUrl = await startMockServer((req, res) => {
      calls.push(`${req.method} ${req.url}`);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "alpha" }, { id: "beta" }] }));
    });

    const h = await adminHeaders();
    await createLane(h, "lane-missing-model", baseUrl);

    const res = await app.request("/relay/agents/local/lane-missing-model/check", {
      method: "POST",
      headers: h,
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(false);
    expect(body.steps).toHaveLength(1);
    expect(body.steps[0].name).toBe("server");
    expect(body.steps[0].ok).toBe(false);
    expect(body.steps[0].detail).toContain("alpha");
    expect(body.steps[0].detail).toContain("beta");
    expect(calls).toEqual(["GET /v1/models"]);
  });

  it("server fails on non-2xx response", async () => {
    const baseUrl = await startMockServer((_req, res) => {
      res.writeHead(503);
      res.end("unavailable");
    });

    const h = await adminHeaders();
    await createLane(h, "lane-503", baseUrl);

    const res = await app.request("/relay/agents/local/lane-503/check", {
      method: "POST",
      headers: h,
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(false);
    expect(body.steps).toHaveLength(1);
    expect(body.steps[0].detail).toContain("503");
  });

  it("server fails on timeout", async () => {
    const baseUrl = await startMockServer((_req, _res) => {
      // Never respond so AbortSignal.timeout fires.
    });

    const res = await runLocalCheck(
      "lane-timeout",
      {
        cmd: ["claude"],
        roles: ["work"],
        local: true,
        baseUrl,
        models: [{ name: "qwen-test", tier: "free", quality: 1 }],
      },
      (p, init) => app.request(p, init, { incoming: { socket: { remoteAddress: "127.0.0.1" } } }),
      { serverTimeoutMs: 50 },
    );
    expect(res.ok).toBe(false);
    expect(res.steps).toHaveLength(1);
    expect(res.steps[0].name).toBe("server");
    expect(res.steps[0].ok).toBe(false);
    expect(res.steps[0].detail.length).toBeGreaterThan(0);
  });

  it("server starts the engine for an engine-managed lane and reports why it could not", async () => {
    const baseUrl = await startMockServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "qwen-test" }] }));
    });
    const missingDir = join(tempRoot, "no-engine");
    const prevDir = process.env.VIBEOPS_ENGINE_DIR;
    process.env.VIBEOPS_ENGINE_DIR = missingDir;
    try {
      const res = await withSetting(
        "local-engine.lane-engine",
        JSON.stringify({ modelPath: join(tempRoot, "m.gguf"), idleMinutes: 15 }),
        () =>
          runLocalCheck(
            "lane-engine",
            {
              cmd: ["claude"],
              roles: ["work"],
              local: true,
              baseUrl,
              models: [{ name: "qwen-test", tier: "free", quality: 1 }],
            },
            (p, init) => app.request(p, init),
          ),
      );
      expect(res.ok).toBe(false);
      expect(res.steps).toHaveLength(1);
      expect(res.steps[0]).toMatchObject({ name: "server", ok: false, detail: "engine not installed at " + missingDir });
    } finally {
      if (prevDir === undefined) delete process.env.VIBEOPS_ENGINE_DIR;
      else process.env.VIBEOPS_ENGINE_DIR = prevDir;
    }
  });

  it("speed fails when predicted_per_second is below 10 and stops before tools", async () => {
    const calls: string[] = [];
    const baseUrl = await startMockServer((req, res, body) => {
      calls.push(`${req.method} ${req.url} stream=${Boolean(body?.stream)}`);
      if (req.url === "/v1/models") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "qwen-test" }] }));
        return;
      }
      if (req.url === "/v1/chat/completions") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ timings: { predicted_per_second: 4 } }));
      }
    });

    const h = await adminHeaders();
    await createLane(h, "lane-slow", baseUrl);
    const cwdOut = join(tempRoot, "cwd-slow.txt");
    useFakeWorker("lane-slow", { FAKE_TASK_MODE: "fix", FAKE_CWD_OUT: cwdOut });

    const res = await app.request("/relay/agents/local/lane-slow/check", {
      method: "POST",
      headers: h,
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(false);
    expect(body.steps).toHaveLength(2);
    expect(body.steps[0].ok).toBe(true);
    expect(body.steps[1].name).toBe("speed");
    expect(body.steps[1].ok).toBe(false);
    expect(body.steps[1].detail).toContain("too slow to finish a ticket");
    expect(calls).toEqual(["GET /v1/models stream=false", "POST /v1/chat/completions stream=false"]);
    expect(existsSync(cwdOut)).toBe(false);
  });

  it("speed fails when there is no token count in reply", async () => {
    const baseUrl = await startMockServer((req, res) => {
      if (req.url === "/v1/models") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "qwen-test" }] }));
        return;
      }
      if (req.url === "/v1/chat/completions") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message: { content: "hi" } }] }));
      }
    });

    const h = await adminHeaders();
    await createLane(h, "lane-no-tokens", baseUrl);

    const res = await app.request("/relay/agents/local/lane-no-tokens/check", {
      method: "POST",
      headers: h,
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(false);
    expect(body.steps).toHaveLength(2);
    expect(body.steps[1].name).toBe("speed");
    expect(body.steps[1].detail).toBe("no token count in reply");
  });

  it("tools fails when model returns plain text", async () => {
    const baseUrl = await startMockServer((req, res, body) => {
      if (req.url === "/v1/models") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "qwen-test" }] }));
        return;
      }
      if (req.url === "/v1/chat/completions" && body?.stream === false) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ timings: { predicted_per_second: 20 } }));
        return;
      }
      if (req.url === "/v1/chat/completions" && body?.stream === true) {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(sseChunk({ choices: [{ delta: { content: "I cannot read files" }, finish_reason: "stop" }] }));
        res.end("data: [DONE]\n\n");
      }
    });

    const h = await adminHeaders();
    await createLane(h, "lane-plain-text", baseUrl);

    const res = await app.request("/relay/agents/local/lane-plain-text/check", {
      method: "POST",
      headers: h,
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(false);
    expect(body.steps).toHaveLength(4);
    expect(body.steps[3].name).toBe("tools");
    expect(body.steps[3].ok).toBe(false);
    expect(body.steps[3].detail).toBe("no tool_use block");
  });

  it("tools fails when tool_use is missing file_path string", async () => {
    const baseUrl = await startMockServer((req, res, body) => {
      if (req.url === "/v1/models") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "qwen-test" }] }));
        return;
      }
      if (req.url === "/v1/chat/completions" && body?.stream === false) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ timings: { predicted_per_second: 20 } }));
        return;
      }
      if (req.url === "/v1/chat/completions" && body?.stream === true) {
        okToolsStream(res, '{"path":"package.json"}');
      }
    });

    const h = await adminHeaders();
    await createLane(h, "lane-no-filepath", baseUrl);

    const res = await app.request("/relay/agents/local/lane-no-filepath/check", {
      method: "POST",
      headers: h,
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(false);
    expect(body.steps).toHaveLength(4);
    expect(body.steps[3].name).toBe("tools");
    expect(body.steps[3].ok).toBe(false);
    expect(body.steps[3].detail).toBe("tool_use missing file_path string");
  });

  it("refuses non-local agent, unknown agent, unauthenticated, and non-admin callers", async () => {
    const noAuth = await app.request("/relay/agents/local/fake/check", { method: "POST" });
    expect(noAuth.status).toBe(401);

    const member = await app.request("/relay/agents/local/fake/check", {
      method: "POST",
      headers: await memberHeaders(),
    });
    expect(member.status).toBe(403);

    const h = await adminHeaders();
    const nonLocal = await app.request("/relay/agents/local/fake/check", { method: "POST", headers: h });
    expect(nonLocal.status).toBe(400);
    expect(await nonLocal.json()).toEqual({ error: "not a local lane" });

    const missing = await app.request("/relay/agents/local/does-not-exist/check", { method: "POST", headers: h });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: "agent not found" });
  });

  it("DELETE /relay/agents/local/:name clears stored check setting", async () => {
    const baseUrl = await startMockServer((req, res, body) => {
      if (req.url === "/v1/models") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "qwen-test" }] }));
        return;
      }
      if (req.url === "/v1/chat/completions" && body?.stream === false) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ timings: { predicted_per_second: 25 } }));
        return;
      }
      if (req.url === "/v1/chat/completions" && body?.stream === true) {
        okToolsStream(res);
      }
    });

    const h = await adminHeaders();
    await createLane(h, "lane-delete", baseUrl);
    useFakeWorker("lane-delete", { FAKE_TASK_MODE: "fix" });

    const checkRes = await app.request("/relay/agents/local/lane-delete/check", {
      method: "POST",
      headers: h,
    });
    expect(checkRes.status).toBe(200);
    expect(await getSetting("forge.localCheck.lane-delete")).not.toBeNull();

    const delRes = await app.request("/relay/agents/local/lane-delete", {
      method: "DELETE",
      headers: h,
    });
    expect(delRes.status).toBe(200);
    expect(await getSetting("forge.localCheck.lane-delete")).toBeNull();
    const saved = JSON.parse(readFileSync(relayConfigPath, "utf-8"));
    expect(saved.agents["lane-delete"]).toBeUndefined();
  });

  it("task fails when worker leaves the type error, preserves the steps before it, and removes temp folder", async () => {
    const baseUrl = await startMockServer((req, res, body) => {
      if (req.url === "/v1/models") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "qwen-test" }] }));
        return;
      }
      if (req.url === "/v1/chat/completions" && body?.stream === false) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ timings: { predicted_per_second: 25 } }));
        return;
      }
      if (req.url === "/v1/chat/completions" && body?.stream === true) {
        okToolsStream(res);
      }
    });

    const h = await adminHeaders();
    await createLane(h, "lane-leave", baseUrl);
    const cwdOut = join(tempRoot, "cwd-leave.txt");
    useFakeWorker("lane-leave", { FAKE_TASK_MODE: "leave", FAKE_CWD_OUT: cwdOut });

    const res = await app.request("/relay/agents/local/lane-leave/check", {
      method: "POST",
      headers: h,
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(false);
    expect(body.steps).toHaveLength(5);
    expect(body.steps.slice(0, 4).every((s: any) => s.ok === true)).toBe(true);
    expect(body.steps[4].name).toBe("task");
    expect(body.steps[4].ok).toBe(false);
    expect(body.steps[4].detail.startsWith("tsc still failing")).toBe(true);
    expect(existsSync(readFileSync(cwdOut, "utf-8"))).toBe(false);

    const rawSetting = await getSetting("forge.localCheck.lane-leave");
    expect(rawSetting).not.toBeNull();
    expect(JSON.parse(rawSetting!).steps).toEqual(body.steps);
  });

  it("task fails when worker changes the function signature and removes temp folder", async () => {
    const baseUrl = await startMockServer((req, res, body) => {
      if (req.url === "/v1/models") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "qwen-test" }] }));
        return;
      }
      if (req.url === "/v1/chat/completions" && body?.stream === false) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ timings: { predicted_per_second: 25 } }));
        return;
      }
      if (req.url === "/v1/chat/completions" && body?.stream === true) {
        okToolsStream(res);
      }
    });

    const h = await adminHeaders();
    await createLane(h, "lane-sig", baseUrl);
    const cwdOut = join(tempRoot, "cwd-sig.txt");
    useFakeWorker("lane-sig", { FAKE_TASK_MODE: "sig", FAKE_CWD_OUT: cwdOut });

    const res = await app.request("/relay/agents/local/lane-sig/check", {
      method: "POST",
      headers: h,
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(false);
    expect(body.steps).toHaveLength(5);
    expect(body.steps[4].name).toBe("task");
    expect(body.steps[4].ok).toBe(false);
    expect(body.steps[4].detail).toBe("signature changed");
    expect(existsSync(readFileSync(cwdOut, "utf-8"))).toBe(false);
  });

  it("task fails on timeout and removes temp folder", async () => {
    const baseUrl = await startMockServer((req, res, body) => {
      if (req.url === "/v1/models") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "qwen-test" }] }));
        return;
      }
      if (req.url === "/v1/chat/completions" && body?.stream === false) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ timings: { predicted_per_second: 25 } }));
        return;
      }
      if (req.url === "/v1/chat/completions" && body?.stream === true) {
        okToolsStream(res);
      }
    });

    const h = await adminHeaders();
    await createLane(h, "lane-task-timeout", baseUrl);
    const cwdOut = join(tempRoot, "cwd-timeout.txt");
    useFakeWorker("lane-task-timeout", { FAKE_TASK_MODE: "hang", FAKE_CWD_OUT: cwdOut });
    const laneAgent = JSON.parse(readFileSync(relayConfigPath, "utf-8")).agents["lane-task-timeout"];

    const res = await runLocalCheck(
      "lane-task-timeout",
      laneAgent,
      (p, init) => app.request(p, init, { incoming: { socket: { remoteAddress: "127.0.0.1" } } }),
      { taskTimeoutMs: 1500 },
    );
    expect(res.ok).toBe(false);
    expect(res.steps).toHaveLength(5);
    expect(res.steps[4].name).toBe("task");
    expect(res.steps[4].ok).toBe(false);
    expect(res.steps[4].detail).toContain("timed out");
    expect(existsSync(readFileSync(cwdOut, "utf-8"))).toBe(false);
  });

  it("sends Authorization Bearer upstreamKey on server and speed steps", async () => {
    const auths: Array<string | undefined> = [];
    const baseUrl = await startMockServer((req, res, body) => {
      auths.push(req.headers.authorization);
      if (req.url === "/v1/models") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "qwen-test" }] }));
        return;
      }
      if (req.url === "/v1/chat/completions" && body?.stream === false) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ timings: { predicted_per_second: 25 } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const res = await runLocalCheck(
      "auth-lane",
      {
        local: true,
        baseUrl,
        models: [{ name: "qwen-test", tier: "free", quality: 1 }],
        cmd: ["claude"],
        roles: ["work"],
      },
      () => new Response("not found", { status: 404 }),
      { upstreamKey: "sk-check-secret" },
    );

    // The context step's probes of the server carry the key too, so the check is the same as the chat's.
    expect(auths.length).toBeGreaterThanOrEqual(2);
    expect(auths.every((a) => a === "Bearer sk-check-secret")).toBe(true);
    expect(res.steps[0].ok).toBe(true);
    expect(res.steps[1].ok).toBe(true);
  });

  it("speed step reports model server busy on timeout", async () => {
    const baseUrl = await startMockServer((req, res, body) => {
      if (req.url === "/v1/models") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "qwen-test" }] }));
        return;
      }
      if (req.url === "/v1/chat/completions" && body?.stream === false) {
        setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ timings: { predicted_per_second: 25 } }));
          }
        }, 1000);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const res = await runLocalCheck(
      "busy-timeout-lane",
      {
        local: true,
        baseUrl,
        models: [{ name: "qwen-test", tier: "free", quality: 1 }],
        cmd: ["claude"],
        roles: ["work"],
      },
      () => new Response("not found", { status: 404 }),
      { speedTimeoutMs: 200 },
    );

    expect(res.ok).toBe(false);
    expect(res.steps).toHaveLength(2);
    expect(res.steps[1].name).toBe("speed");
    expect(res.steps[1].ok).toBe(false);
    expect(res.steps[1].detail).toMatch(/^model server busy/);
  });

  it("speed step passes and notes queue wait when predicted_per_second is fast after delay", async () => {
    const baseUrl = await startMockServer((req, res, body) => {
      if (req.url === "/v1/models") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "qwen-test" }] }));
        return;
      }
      if (req.url === "/v1/chat/completions" && body?.stream === false) {
        setTimeout(() => {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ timings: { predicted_per_second: 50 }, usage: { completion_tokens: 10 } }));
        }, 1500);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const res = await runLocalCheck(
      "queued-fast-lane",
      {
        local: true,
        baseUrl,
        models: [{ name: "qwen-test", tier: "free", quality: 1 }],
        cmd: ["claude"],
        roles: ["work"],
      },
      () => new Response("not found", { status: 404 }),
      { speedBusySlackMs: 0 },
    );

    expect(res.steps[1].name).toBe("speed");
    expect(res.steps[1].ok).toBe(true);
    expect(res.steps[1].detail).toContain("50.0 tok/s");
    expect(res.steps[1].detail).toContain("queued behind another request");
  });
});

describe("context step", () => {
  const modelOnly = (req: IncomingMessage, res: ServerResponse, body: any, extra: Record<string, unknown>): boolean => {
    if (req.url === "/v1/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "qwen-test" }] }));
      return true;
    }
    if (req.url === "/v1/chat/completions" && body?.stream === false) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ timings: { predicted_per_second: 25 } }));
      return true;
    }
    if (req.url && extra[req.url] !== undefined) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(extra[req.url]));
      return true;
    }
    return false;
  };

  it.each([
    {
      program: "Ollama",
      routes: {
        "/api/version": { version: "0.9.0" },
        "/api/ps": { models: [{ name: "qwen-test", model: "qwen-test", context_length: 4096 }] },
      },
      detail:
        "Ollama gives this model 4,096 tokens, an agent needs 16,384 at least, better 65,536. Set OLLAMA_CONTEXT_LENGTH=65536, or the slider in the settings of the Ollama app, and start Ollama again.",
    },
    {
      program: "LM Studio",
      routes: { "/api/v1/models": { models: [{ key: "qwen-test", loaded_instances: [{ config: { context_length: 4096 } }] }] } },
      detail: "LM Studio gives this model 4,096 tokens. Load the model with a larger context length in LM Studio.",
    },
    {
      program: "llama-server",
      routes: { "/props": { default_generation_settings: { n_ctx: 4096 } } },
      detail: "The server gives this model 4,096 tokens. Start the server with a larger context.",
    },
  ])("fails for $program below 16,384 with the words that say what to change, and stops before tools", async ({ routes, detail }) => {
    const baseUrl = await startMockServer((req, res, body) => {
      if (!modelOnly(req, res, body, routes)) {
        res.writeHead(404);
        res.end();
      }
    });
    const h = await adminHeaders();
    await createLane(h, "lane-ctx-small", baseUrl);
    const res = await app.request("/relay/agents/local/lane-ctx-small/check", { method: "POST", headers: h });
    const body = await res.json();
    expect(body.ok).toBe(false);
    expect(body.steps.map((s: any) => s.name)).toEqual(["server", "speed", "context"]);
    expect(body.steps[2]).toMatchObject({ ok: false, detail });
  });

  it("passes with the tokens that the Ollama model has loaded", async () => {
    const baseUrl = await startMockServer((req, res, body) => {
      if (!modelOnly(req, res, body, {
        "/api/version": { version: "0.9.0" },
        "/api/ps": { models: [{ name: "qwen-test", model: "qwen-test", context_length: 65536 }] },
      })) {
        res.writeHead(404);
        res.end();
      }
    });
    const h = await adminHeaders();
    await createLane(h, "lane-ctx-big", baseUrl);
    const res = await app.request("/relay/agents/local/lane-ctx-big/check", { method: "POST", headers: h });
    const body = await res.json();
    expect(body.steps[2]).toMatchObject({ name: "context", ok: true, detail: "65,536 tokens" });
  });
});

describe("findTsc", () => {
  const fakeTs = (root: string) => {
    mkdirSync(join(root, "node_modules", "typescript", "bin"), { recursive: true });
    writeFileSync(join(root, "node_modules", "typescript", "package.json"), JSON.stringify({ name: "typescript", version: "0.0.0" }));
    writeFileSync(join(root, "node_modules", "typescript", "bin", "tsc"), "");
  };

  it("finds typescript from the forge project folder", async () => {
    const { findTsc } = await import("../src/relay/local-check.js");
    const proj = mkdtempSync(join(tmpdir(), "find-tsc-"));
    try {
      fakeTs(proj);
      writeFileSync(join(proj, "package.json"), "{}");
      const found = findTsc(proj, pathToFileURL(join(proj, "none", "server.mjs")).href);
      expect(existsSync(found!)).toBe(true);
    } finally {
      rmSync(proj, { recursive: true, force: true });
    }
  });

  it("finds typescript shipped next to the server file when the project has none", async () => {
    const { findTsc } = await import("../src/relay/local-check.js");
    const proj = mkdtempSync(join(tmpdir(), "find-tsc-proj-"));
    const srv = mkdtempSync(join(tmpdir(), "find-tsc-srv-"));
    try {
      fakeTs(srv);
      const found = findTsc(proj, pathToFileURL(join(srv, "server.mjs")).href);
      expect(found).toContain(srv);
    } finally {
      rmSync(proj, { recursive: true, force: true });
      rmSync(srv, { recursive: true, force: true });
    }
  });

  it("returns null when neither has typescript", async () => {
    const { findTsc } = await import("../src/relay/local-check.js");
    const proj = mkdtempSync(join(tmpdir(), "find-tsc-none-"));
    try {
      expect(findTsc(proj, pathToFileURL(join(proj, "server.mjs")).href)).toBeNull();
    } finally {
      rmSync(proj, { recursive: true, force: true });
    }
  });
});

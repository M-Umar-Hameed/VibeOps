import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  applyEffort,
  EFFORTS,
  effortField,
  effortLevels,
  EffortError,
  NO_EFFORT_NOTE,
  splitEffort,
} from "../src/relay/effort.js";
import { resolveCmd, type RelayAgent, type RelayConfig } from "../src/relay/config.js";
import { runHttpAgent } from "../src/relay/http-agent.js";
import { runAgentLoop } from "../src/chat/loop.js";
import { buildRoster } from "../src/chat/roster.js";
import { toOpenAI } from "../src/local-llm/translate.js";
import { composite, parsePair, awaitRun, listRunsWithHistory } from "../src/forge/runs.js";
import { modelOf } from "../src/forge/run-agents.js";
import { app } from "../src/api/app.js";
import { createActor } from "../src/services/actors.js";
import { createProject } from "../src/services/projects.js";
import { createTicket } from "../src/services/tickets.js";
import { withSetting } from "./helpers/settings.js";

const LOOPBACK_ENV = { incoming: { socket: { remoteAddress: "127.0.0.1" } } };
const TEST_TOKEN = ["tok", "local-test"].join("-");
const HTTP_KEY = ["bearer", "placeholder"].join("-");

function uniq(prefix: string) {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function initRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "effort-repo-"));
  const g = (...a: string[]) => execFileSync("git", a, { cwd: dir });
  g("init", "-b", "main");
  g("config", "user.email", "t@t");
  g("config", "user.name", "t");
  writeFileSync(join(dir, "readme.md"), "base\n");
  g("add", "-A");
  g("commit", "-m", "base");
  return dir;
}

describe("relay effort module", () => {
  const tempDirs: string[] = [];
  const servers: Array<ReturnType<typeof createServer>> = [];
  const origRelay = process.env.VIBEOPS_RELAY_CONFIG;
  const origSandbox = process.env.VIBEOPS_SANDBOX_ROOT;
  const origEffort = process.env.CLAUDE_CODE_EFFORT_LEVEL;

  afterEach(async () => {
    vi.unstubAllGlobals();
    if (origRelay === undefined) delete process.env.VIBEOPS_RELAY_CONFIG;
    else process.env.VIBEOPS_RELAY_CONFIG = origRelay;
    if (origSandbox === undefined) delete process.env.VIBEOPS_SANDBOX_ROOT;
    else process.env.VIBEOPS_SANDBOX_ROOT = origSandbox;
    if (origEffort === undefined) delete process.env.CLAUDE_CODE_EFFORT_LEVEL;
    else process.env.CLAUDE_CODE_EFFORT_LEVEL = origEffort;
    await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))));
    for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  async function startMockUpstream(
    handler: (req: IncomingMessage, res: ServerResponse, body: any) => void | Promise<void>,
  ): Promise<string> {
    const server = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => { raw += c; });
      req.on("end", () => {
        let parsed: any = null;
        if (raw) {
          try { parsed = JSON.parse(raw); } catch { parsed = raw; }
        }
        void handler(req, res, parsed);
      });
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("unexpected server address");
    return `http://127.0.0.1:${addr.port}/v1`;
  }

  function writeRelay(cfg: RelayConfig): string {
    const dir = mkdtempSync(join(tmpdir(), "effort-cfg-"));
    tempDirs.push(dir);
    const cfgPath = join(dir, "relay.json");
    writeFileSync(cfgPath, JSON.stringify(cfg));
    process.env.VIBEOPS_RELAY_CONFIG = cfgPath;
    return cfgPath;
  }

  it("splitEffort takes a known level behind the last hash off", () => {
    expect(splitEffort("Sonnet#high")).toEqual({ model: "Sonnet", effort: "high" });
    expect(splitEffort("claude:Sonnet#high")).toEqual({ model: "claude:Sonnet", effort: "high" });
    expect(splitEffort("a/b:free#low")).toEqual({ model: "a/b:free", effort: "low" });
    expect(splitEffort("x#fast")).toEqual({ model: "x#fast" });
    expect(splitEffort("a#b#high")).toEqual({ model: "a#b", effort: "high" });
    expect(splitEffort("")).toEqual({ model: "" });
    expect(splitEffort(undefined)).toEqual({});

    expect(parsePair("claude:Sonnet#high")).toEqual({ agent: "claude", model: "Sonnet#high" });
    expect(modelOf("claude:Sonnet#high")).toBe("Sonnet#high");
    expect(composite({ agent: "claude", model: "Sonnet#high" })).toBe("claude:Sonnet#high");

    const local: RelayAgent = {
      cmd: ["claude", "--model", "{model}"],
      roles: ["work"],
      local: true,
      models: [{ name: "m1", tier: "free", quality: 3 }],
    };
    expect(resolveCmd(local, "m1#high")).toEqual(["claude", "--model", "m1#high"]);

    const hosted: RelayAgent = {
      cmd: ["claude", "--model", "{model}"],
      roles: ["work"],
      models: [{ name: "Sonnet", tier: "cheap", quality: 4 }],
    };
    expect(resolveCmd(hosted, "Sonnet#high")).toEqual(["claude", "--model", "Sonnet"]);
    expect(() => resolveCmd(hosted, "missing#high")).toThrow('unknown model "missing" for this agent');
  });

  it("reports effortLevels per lane type", () => {
    const claude: RelayAgent = { cmd: ["claude", "--model", "{model}"], roles: ["plan", "work", "review"] };
    const sdk: RelayAgent = { cmd: [], roles: ["work"], type: "sdk" };
    const codex: RelayAgent = { cmd: ["codex", "exec", "-m", "{model}"], roles: ["work"] };
    const agy: RelayAgent = {
      cmd: ["agy", "--model", "{model}"],
      roles: ["work"],
      models: [
        { name: "gemini-3.5-flash-low", tier: "free", quality: 2 },
        { name: "gemini-3.5-flash-medium", tier: "cheap", quality: 3 },
        { name: "gemini-3.5-flash-high", tier: "cheap", quality: 4 },
        { name: "gpt-oss-120b", tier: "free", quality: 2 },
      ],
    };
    const http: RelayAgent = {
      cmd: [],
      roles: ["plan"],
      type: "http",
      baseUrl: "https://openrouter.ai/api/v1",
      keySetting: "openrouter.key",
    };
    const local: RelayAgent = { cmd: ["claude", "--model", "{model}"], roles: ["work"], local: true };
    const other: RelayAgent = { cmd: ["custom-bin", "{prompt}"], roles: ["work"] };

    expect(effortLevels(claude, "Sonnet")).toEqual([...EFFORTS]);
    expect(effortLevels(sdk, "sonnet")).toEqual([...EFFORTS]);
    expect(effortLevels(codex, "gpt-5.5")).toEqual(["low", "medium", "high", "xhigh"]);
    expect(effortLevels(codex, "o3")).toEqual(["low", "medium", "high", "xhigh"]);
    expect(effortLevels(codex, "gpt-4o")).toEqual([]);
    expect(effortLevels(agy, "gemini-3.5-flash-low")).toEqual(["low", "medium", "high"]);
    expect(effortLevels(agy, "gpt-oss-120b")).toEqual([]);
    expect(effortLevels(http, "openai/gpt-5")).toEqual(["low", "medium", "high"]);
    expect(effortLevels(local, "m1")).toEqual(["low", "medium", "high"]);
    expect(effortLevels(other, "m1")).toEqual([]);
  });

  it("applies effort commands for claude, codex, agy and env for sdk", () => {
    const claude: RelayAgent = { cmd: ["claude", "-p", "{promptFile}"], roles: ["work"] };
    expect(applyEffort(claude, "claude", "Sonnet#high", claude.cmd).cmd)
      .toEqual(["claude", "--effort", "high", "-p", "{promptFile}"]);

    const claudeWithOwn: RelayAgent = { cmd: ["claude", "--effort", "low", "-p", "{promptFile}"], roles: ["work"] };
    expect(applyEffort(claudeWithOwn, "claude", "Sonnet#max", claudeWithOwn.cmd).cmd)
      .toEqual(["claude", "--effort", "max", "-p", "{promptFile}"]);
    expect(applyEffort(claudeWithOwn, "claude", "Sonnet", claudeWithOwn.cmd).cmd)
      .toEqual(["claude", "--effort", "low", "-p", "{promptFile}"]);

    const codex: RelayAgent = { cmd: ["codex", "exec", "-m", "gpt-5.5", "{prompt}"], roles: ["work"] };
    expect(applyEffort(codex, "codex", "gpt-5.5#high", codex.cmd).cmd)
      .toEqual(["codex", "exec", "-c", 'model_reasoning_effort="high"', "-m", "gpt-5.5", "{prompt}"]);

    const agy: RelayAgent = {
      cmd: ["agy", "--model", "gemini-3.5-flash-low", "{prompt}"],
      roles: ["work"],
      models: [
        { name: "gemini-3.5-flash-low", tier: "free", quality: 2 },
        { name: "gemini-3.5-flash-medium", tier: "cheap", quality: 3 },
        { name: "gemini-3.5-flash-high", tier: "cheap", quality: 4 },
      ],
    };
    const agyOut = applyEffort(agy, "agy", "gemini-3.5-flash-low#high", agy.cmd);
    expect(agyOut.cmd).toEqual(["agy", "--model", "gemini-3.5-flash-high", "{prompt}"]);
    expect(agyOut.model).toBe("gemini-3.5-flash-high");

    const sdk: RelayAgent = { cmd: [], roles: ["work"], type: "sdk" };
    const sdkOut = applyEffort(sdk, "sdk", "sonnet#xhigh", []);
    expect(sdkOut.env).toEqual({ CLAUDE_CODE_EFFORT_LEVEL: "xhigh" });
    expect(process.env.CLAUDE_CODE_EFFORT_LEVEL).toBeUndefined();

    expect(() => applyEffort(codex, "codex", "gpt-4o#low", codex.cmd))
      .toThrow(new EffortError("codex / gpt-4o has no effort levels"));
    expect(() => applyEffort(codex, "codex", "gpt-5.5#max", codex.cmd))
      .toThrow('codex / gpt-5.5 has no effort level "max" (possible: low, medium, high, xhigh)');
  });

  it("sends reasoning field per provider host and retries once on 400 refusal in http-lane and http-agent", async () => {
    expect(effortField("https://openrouter.ai/api/v1", "high")).toEqual({ reasoning: { effort: "high" } });
    expect(effortField("https://api.openai.com/v1", "medium")).toEqual({ reasoning_effort: "medium" });

    // 1. Streaming path on openrouter.ai: 400 refusal naming reasoning -> retry without field + note
    const seenStream: any[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      seenStream.push(body);
      if (seenStream.length === 1) {
        return new Response(JSON.stringify({ error: { message: "reasoning is not supported" } }), { status: 400 });
      }
      const sse = `data: ${JSON.stringify({ choices: [{ delta: { content: "ok" } }] })}\n\ndata: [DONE]\n\n`;
      return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
    }));
    let streamed = "";
    const r1 = await runAgentLoop({
      baseUrl: "https://openrouter.ai/api/v1",
      apiKey: HTTP_KEY,
      model: "some/model",
      effort: "high",
      system: "sys",
      messages: [{ role: "user", content: "hi" }],
      tools: [],
      extraTools: [],
      contextTokens: 32_768,
      maxRounds: 8,
      onData: (s) => { streamed += s; },
    });
    expect(seenStream).toHaveLength(2);
    expect(seenStream[0].reasoning).toEqual({ effort: "high" });
    expect(seenStream[0].reasoning_effort).toBeUndefined();
    expect(seenStream[1].reasoning).toBeUndefined();
    expect(r1.ok).toBe(true);
    expect(r1.text).toBe(`${NO_EFFORT_NOTE}\nok`);
    expect(streamed).toBe(`${NO_EFFORT_NOTE}\nok`);

    // 2. Tool loop path on non-openrouter host: 400 refusal naming reasoning_effort -> retry without field + note
    const seenTool: any[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      seenTool.push(body);
      if (seenTool.length === 1) {
        return new Response(JSON.stringify({ error: { message: "Unknown parameter: reasoning_effort" } }), { status: 400 });
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: "done" } }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }));
    const r2 = await runAgentLoop({
      baseUrl: "https://api.example.com/v1",
      apiKey: HTTP_KEY,
      model: "m1",
      effort: "low",
      system: "sys",
      messages: [{ role: "user", content: "hi" }],
      tools: [],
      extraTools: [{ name: "t", description: "d", parameters: {}, run: async () => "ok" }],
      contextTokens: 32_768,
      maxRounds: 8,
      onData: () => {},
    });
    expect(seenTool).toHaveLength(2);
    expect(seenTool[0].reasoning_effort).toBe("low");
    expect(seenTool[0].reasoning).toBeUndefined();
    expect(seenTool[1].reasoning_effort).toBeUndefined();
    expect(r2.ok).toBe(true);
    expect(r2.text).toBe(`${NO_EFFORT_NOTE}\ndone`);

    // 3. runHttpAgent (forge http lane)
    const seenAgent: any[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      seenAgent.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ choices: [{ message: { content: "plan" } }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }));
    await withSetting("test.httpKey", HTTP_KEY, async () => {
      const agentRes = await runHttpAgent(
        { cmd: [], roles: ["plan"], type: "http", baseUrl: "https://openrouter.ai/api/v1", keySetting: "test.httpKey" },
        "hello",
        "openai/gpt-5",
        undefined,
        "medium",
      );
      expect(agentRes.ok).toBe(true);
      expect(seenAgent[0].reasoning).toEqual({ effort: "medium" });
    });
  });

  it("local adapter strips hash and sends reasoning_budget_tokens", async () => {
    const base = toOpenAI({ model: "m1", messages: [{ role: "user", content: "hi" }] }, "m1");
    expect("reasoning_budget_tokens" in base).toBe(false);

    const seen: any[] = [];
    const baseUrl = await startMockUpstream((_req, res, body) => {
      seen.push(body);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] })}\n\n`);
      res.end("data: [DONE]\n\n");
    });

    writeRelay({
      workdir: tmpdir(),
      agents: {
        local: {
          cmd: ["claude", "--model", "{model}"],
          roles: ["work"],
          local: true,
          baseUrl,
          env: { ANTHROPIC_API_KEY: TEST_TOKEN },
          models: [{ name: "m1", tier: "free", quality: 3 }],
        },
      },
    });

    const cases: Array<[string, number | undefined]> = [
      ["m1#low", 1024],
      ["m1#medium", 4096],
      ["m1#high", 16384],
      ["m1", undefined],
    ];
    for (const [model, expectedBudget] of cases) {
      const res = await app.request(
        "/local-llm/local/v1/messages",
        {
          method: "POST",
          headers: { "content-type": "application/json", "x-api-key": TEST_TOKEN },
          body: JSON.stringify({ model, stream: false, messages: [{ role: "user", content: "hi" }] }),
        },
        LOOPBACK_ENV,
      );
      expect(res.status).toBe(200);
      const data = (await res.json()) as any;
      expect(data.model).toBe("m1");
      const sent = seen[seen.length - 1];
      expect(sent.model).toBe("m1");
      expect(sent.model).not.toContain("#");
      if (expectedBudget === undefined) expect("reasoning_budget_tokens" in sent).toBe(false);
      else expect(sent.reasoning_budget_tokens).toBe(expectedBudget);
    }
  });

  it("exposes efforts in roster, GET /chat/models and GET /forge/agents", async () => {
    const cfg: RelayConfig = {
      workdir: tmpdir(),
      agents: {
        claude: {
          cmd: ["claude", "--model", "{model}"],
          roles: ["plan", "work", "review"],
          models: [{ name: "Sonnet", tier: "cheap", quality: 4 }],
        },
        codex: {
          cmd: ["codex", "exec", "-m", "{model}"],
          roles: ["work"],
          models: [
            { name: "gpt-5.5", tier: "cheap", quality: 4 },
            { name: "gpt-4o", tier: "cheap", quality: 3 },
          ],
        },
        custom: {
          cmd: ["my-cli", "{prompt}"],
          roles: ["work"],
        },
      },
    };
    writeRelay(cfg);

    const roster = buildRoster(cfg);
    expect(roster.find((r) => r.agent === "claude")?.models[0].efforts).toEqual([...EFFORTS]);
    expect(roster.find((r) => r.agent === "codex")?.models.find((m) => m.name === "gpt-5.5")?.efforts)
      .toEqual(["low", "medium", "high", "xhigh"]);
    expect(roster.find((r) => r.agent === "codex")?.models.find((m) => m.name === "gpt-4o")?.efforts).toEqual([]);
    expect(roster.find((r) => r.agent === "custom")?.models[0].efforts).toEqual([]);

    const { apiKey } = await createActor({ name: uniq("effort-admin"), kind: "human", role: "admin" });
    const headers = { Authorization: `Bearer ${apiKey}` };

    const chatRes = await app.request("/chat/models", { headers });
    expect(chatRes.status).toBe(200);
    const chatModels = (await chatRes.json()) as any[];
    expect(chatModels.find((r) => r.agent === "claude")?.models[0].efforts).toEqual([...EFFORTS]);

    const forgeRes = await app.request("/forge/agents", { headers });
    expect(forgeRes.status).toBe(200);
    const forgeAgents = (await forgeRes.json()) as any[];
    expect(forgeAgents.find((a) => a.name === "codex")?.models.find((m: any) => m.name === "gpt-5.5")?.efforts)
      .toEqual(["low", "medium", "high", "xhigh"]);
    expect(forgeAgents.find((a) => a.name === "codex")?.models.find((m: any) => m.name === "gpt-4o")?.efforts)
      .toEqual([]);
  });

  it("forge run passes --effort to fake claude, keeps fast#high in history, and returns 400 for impossible level", async () => {
    const repo = initRepo();
    const sbxRoot = mkdtempSync(join(tmpdir(), "effort-sbx-"));
    const scriptDir = mkdtempSync(join(tmpdir(), "effort-bin-"));
    tempDirs.push(repo, sbxRoot, scriptDir);
    process.env.VIBEOPS_SANDBOX_ROOT = sbxRoot;

    const argvFile = join(scriptDir, "argv.json");
    const counterFile = join(scriptDir, "count.txt");
    const fakeClaude = join(scriptDir, "claude.mjs");
    writeFileSync(
      fakeClaude,
      [
        'import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";',
        'if (process.argv.includes("--version")) { console.log("1.0.0"); process.exit(0); }',
        `const argvFile = ${JSON.stringify(argvFile)};`,
        `const counterFile = ${JSON.stringify(counterFile)};`,
        'appendFileSync(argvFile, JSON.stringify(process.argv.slice(2)) + "\\n");',
        'const n = existsSync(counterFile) ? Number(readFileSync(counterFile, "utf-8")) : 0;',
        'writeFileSync(counterFile, String(n + 1));',
        'if (n === 0) {',
        '  console.log("Plan\\nTouches: work.txt\\nACCEPTANCE-TEST: none (test)");',
        '} else if (n === 1) {',
        '  writeFileSync("work.txt", "done\\n");',
        '  console.log("implemented\\nREPORT: wrote work.txt");',
        '} else {',
        '  console.log("looks good\\nVERDICT: PASS");',
        '}',
      ].join("\n"),
    );
    const fakeCodex = join(scriptDir, "codex.mjs");
    writeFileSync(fakeCodex, 'console.log("ok");\n');
    chmodSync(fakeClaude, 0o755);
    chmodSync(fakeCodex, 0o755);

    writeRelay({
      workdir: repo,
      agents: {
        c: {
          cmd: ["node", fakeClaude, "--model", "{model}", "{prompt}"],
          roles: ["plan", "work", "review"],
          models: [{ name: "fast", tier: "cheap", quality: 3 }],
        },
        codex: {
          cmd: ["node", fakeCodex, "exec", "-m", "{model}"],
          roles: ["work"],
          models: [{ name: "gpt-4o", tier: "cheap", quality: 3 }],
        },
      },
    });

    const { actor, apiKey } = await createActor({ name: uniq("effort-run"), kind: "human", role: "admin" });
    const project = await createProject({ key: uniq("effort-proj"), name: "Effort" });
    const ticket = await createTicket(actor.id, { projectId: project.id, title: "Effort test" });
    const headers = { Authorization: `Bearer ${apiKey}`, "content-type": "application/json" };

    // Impossible level -> 400 before starting any run
    const badRes = await app.request("/forge/pipeline", {
      method: "POST",
      headers,
      body: JSON.stringify({
        ticketId: ticket.id,
        planAgent: "c",
        workAgent: "codex",
        workModel: "gpt-4o#low",
        reviewAgent: "c",
      }),
    });
    expect(badRes.status).toBe(400);
    const badBody = (await badRes.json()) as any;
    expect(badBody.error).toContain("codex / gpt-4o has no effort levels");
    expect(await listRunsWithHistory(ticket.id)).toHaveLength(0);

    // Chat route refuses impossible effort before starting a turn
    const sessRes = await app.request("/chat/sessions", {
      method: "POST",
      headers,
      body: JSON.stringify({ model: "c::fast" }),
    });
    expect(sessRes.status).toBe(201);
    const { id: sessId } = (await sessRes.json()) as { id: string };
    const chatBad = await app.request(`/chat/sessions/${sessId}/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({ body: "hi", model: "codex::gpt-4o#low" }),
    });
    expect(chatBad.status).toBe(400);
    expect(((await chatBad.json()) as any).error).toContain("codex / gpt-4o has no effort levels");

    // Valid effort -> fake claude sees --effort high; history keeps fast#high
    const okRes = await app.request("/forge/pipeline", {
      method: "POST",
      headers,
      body: JSON.stringify({
        ticketId: ticket.id,
        planAgent: "c",
        planModel: "fast",
        workAgent: "c",
        workModel: "fast#high",
        reviewAgent: "c",
        reviewModel: "fast",
      }),
    });
    expect(okRes.status).toBe(201);
    const { runId } = (await okRes.json()) as { runId: string };
    await awaitRun(runId);

    const history = await listRunsWithHistory(ticket.id);
    expect(history[0]?.agents.work).toBe("c:fast#high");
    expect(existsSync(argvFile)).toBe(true);
    const calls = readFileSync(argvFile, "utf-8").trim().split("\n").map((l) => JSON.parse(l) as string[]);
    const workCall = calls.find((a) => a.includes("fast") && a.includes("--effort"));
    expect(workCall).toBeDefined();
    expect(workCall![workCall!.indexOf("--effort") + 1]).toBe("high");
  });
});

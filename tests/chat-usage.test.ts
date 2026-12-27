import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const mockQuery = vi.fn();

vi.mock("@anthropic-ai/claude-agent-sdk", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@anthropic-ai/claude-agent-sdk")>();
  return { ...actual, query: (...args: any[]) => mockQuery(...args) };
});

import { app } from "../src/api/app.js";
import { createActor } from "../src/services/actors.js";
import { setOverride, clearOverride } from "../src/services/settings.js";
import { setMemoryExtractor } from "../src/services/memory-capture.js";
import * as invokeMod from "../src/relay/invoke.js";
import * as configMod from "../src/relay/config.js";
import { contextWindow } from "../src/chat/context-window.js";
import { fetchCatalog, CATALOG_CACHE } from "../src/chat/catalog.js";
import { runAgentLoop } from "../src/chat/loop.js";
import { runChatTurn } from "../src/chat/agent.js";
import * as store from "../src/chat/store.js";
import { runTurn, setChatAgent } from "../src/chat/turns.js";
import { pauseTurnLimit, resumeTurnLimit } from "../src/chat/live.js";

process.env.EMBED_PROVIDER = "fake";

const uniq = (prefix: string) => `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
const FAKE_CRED = "fake-oauth-" + "usage-test";
const FAKE_KEY = "test-" + "api-key";
const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

const tempDirs: string[] = [];
const servers: Server[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function startServer(
  handler: (req: any, res: any, body: any) => void | Promise<void>,
): Promise<string> {
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      let body: any = {};
      if (raw) try { body = JSON.parse(raw); } catch {}
      Promise.resolve(handler(req, res, body)).catch((e) => {
        if (!res.headersSent) res.writeHead(500);
        res.end(String(e));
      });
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  servers.push(server);
  return `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
}

function writeSseFrame(res: any, payload: unknown) {
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function makeAdmin() {
  return createActor({ name: uniq("usage-admin"), kind: "human", role: "admin" });
}

describe("chat usage numbers and context window", () => {
  beforeEach(() => {
    mockQuery.mockReset();
    setChatAgent(runChatTurn);
    setOverride("memory.enabled", "false");
    setMemoryExtractor(async () => null);
    process.env.CLAUDE_CODE_OAUTH_TOKEN = FAKE_CRED;
    CATALOG_CACHE.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    clearOverride("memory.enabled");
    delete process.env.VIBEOPS_RELAY_CONFIG;
    setChatAgent(runChatTurn);
    while (servers.length) servers.pop()!.close();
    while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  it("the final count of a message and the window of the chat's own model count, and a call that only writes tool input has a writing time", async () => {
    mockQuery.mockImplementationOnce(() => (async function* () {
      const ev = (event: unknown) => ({ type: "stream_event", parent_tool_use_id: null, event });
      yield ev({ type: "message_start", message: { id: "m1", model: "big" } });
      await delay(30);
      yield ev({ type: "content_block_delta", delta: { type: "input_json_delta", partial_json: "{" } });
      yield { type: "assistant", parent_tool_use_id: null, message: { id: "m1", content: [], usage: { input_tokens: 10, output_tokens: 1 } } };
      yield ev({ type: "message_delta", usage: { output_tokens: 300 } });
      yield { type: "result", subtype: "success", is_error: false, session_id: "s", usage: {}, modelUsage: { small: { contextWindow: 1000 }, big: { contextWindow: 200000 } } };
    })());
    const res = await runChatTurn({ userBody: "x", tools: [], model: "big" });
    expect(res.use).toMatchObject({ in: 10, out: 300, context: 310 });
    expect(res.use?.genMs).toBeGreaterThanOrEqual(20);
    expect(res.use?.firstMs).toBeGreaterThanOrEqual(0); // a step is a first sign too
    expect(res.windowReported).toBe(200000);
  });

  it("SDK turn sums two calls once per message id and skips helper calls for context", async () => {
    mockQuery.mockImplementationOnce(() => (async function* () {
      yield { type: "stream_event", parent_tool_use_id: null, event: { type: "message_start" } };
      await delay(20);
      yield {
        type: "stream_event",
        parent_tool_use_id: null,
        event: { type: "content_block_delta", delta: { type: "text_delta", text: "First " } },
      };
      await delay(25);
      yield { type: "stream_event", parent_tool_use_id: null, event: { type: "message_stop" } };

      // Own call 1, part 1
      yield {
        type: "assistant",
        parent_tool_use_id: null,
        message: {
          id: "msg_1",
          content: [{ type: "text", text: "First " }],
          usage: {
            input_tokens: 100,
            cache_creation_input_tokens: 50,
            cache_read_input_tokens: 200,
            output_tokens: 20,
          },
        },
      };
      // Repeated part of msg_1 (same id) - must count once
      yield {
        type: "assistant",
        parent_tool_use_id: null,
        message: {
          id: "msg_1",
          content: [{ type: "tool_use", id: "tu_1", name: "mcp__chat__noop", input: {} }],
          usage: {
            input_tokens: 100,
            cache_creation_input_tokens: 50,
            cache_read_input_tokens: 200,
            output_tokens: 20,
          },
        },
      };

      // Own call 2
      yield { type: "stream_event", parent_tool_use_id: null, event: { type: "message_start" } };
      yield {
        type: "stream_event",
        parent_tool_use_id: null,
        event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "ponder" } },
      };
      await delay(25);
      yield { type: "stream_event", parent_tool_use_id: null, event: { type: "message_delta" } };
      yield {
        type: "assistant",
        parent_tool_use_id: null,
        message: {
          id: "msg_2",
          content: [{ type: "text", text: "Done." }],
          usage: {
            input_tokens: 40,
            cache_read_input_tokens: 300,
            output_tokens: 35,
          },
        },
      };

      // Helper agent call arriving last - adds to sums, never sets context
      yield {
        type: "assistant",
        parent_tool_use_id: "tu_helper",
        message: {
          id: "msg_h",
          content: [{ type: "text", text: "helper" }],
          usage: {
            input_tokens: 500,
            cache_read_input_tokens: 100,
            output_tokens: 10,
          },
        },
      };

      yield {
        type: "result",
        subtype: "success",
        is_error: false,
        session_id: "sdk-usage-1",
        total_cost_usd: 0.01,
        usage: { input_tokens: 640, cache_creation_input_tokens: 50, cache_read_input_tokens: 600, output_tokens: 65 },
        modelUsage: { "test-model": { contextWindow: 150000 } },
      };
    })());

    const { actor, apiKey } = await makeAdmin();
    const session = await store.createSession("usage sdk", "model-a", null);
    await runTurn(actor, session.id, "hello");

    const msgs = await store.getMessages(session.id);
    const reply = msgs.find((m) => m.role === "assistant")!;
    expect(reply.meta?.status).toBe("ok");
    // in: (100+50) + 40 + 500 = 690; cached: 200 + 300 + 100 = 600; out: 20 + 35 + 10 = 65
    // context: last own call (msg_2) = 40 + 300 + 35 = 375 (not msg_h)
    expect(reply.meta?.use).toMatchObject({
      in: 690,
      cached: 600,
      out: 65,
      context: 375,
      window: 150000,
    });
    expect(reply.meta?.use?.firstMs).toBeGreaterThanOrEqual(15);
    expect(reply.meta?.use?.genMs).toBeGreaterThanOrEqual(35);

    // GET /chat/sessions/:id keeps meta.use unchanged
    const res = await app.request(`/chat/sessions/${session.id}`, {
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    const apiReply = body.messages.find((m: any) => m.role === "assistant");
    expect(apiReply.meta.use).toEqual(reply.meta?.use);
  });

  it("loop turn with two responses gives sums, firstMs, genMs, and cached", async () => {
    let call = 0;
    const baseUrl = await startServer(async (_req, res) => {
      call++;
      res.writeHead(200, { "Content-Type": "text/event-stream", Connection: "close" });
      if (call === 1) {
        await delay(20);
        writeSseFrame(res, { choices: [{ index: 0, delta: { reasoning_content: "think" } }] });
        await delay(25);
        writeSseFrame(res, {
          choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "echo_tool", arguments: "{}" } }] } }],
        });
        writeSseFrame(res, {
          choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
          usage: { prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 40 } },
        });
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      await delay(10);
      writeSseFrame(res, { choices: [{ index: 0, delta: { content: "All " } }] });
      await delay(25);
      writeSseFrame(res, { choices: [{ index: 0, delta: { content: "done" } }] });
      writeSseFrame(res, {
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 180, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 100 } },
      });
      res.write("data: [DONE]\n\n");
      res.end();
    });

    const out = await runAgentLoop({
      baseUrl,
      apiKey: FAKE_KEY,
      model: "test-model",
      system: "sys",
      messages: [{ role: "user", content: "go" }],
      tools: [],
      extraTools: [{ name: "echo_tool", description: "echo", parameters: {}, run: async () => "ok" }],
      contextTokens: 8192,
      maxRounds: 4,
      onData: () => {},
    });

    expect(out.ok).toBe(true);
    // round 1: newIn=60, cached=40, out=20; round 2: newIn=80, cached=100, out=30
    // context: round 2 = 180 + 30 = 210
    expect(out.use).toMatchObject({ in: 140, cached: 140, out: 50, context: 210 });
    expect(out.use?.firstMs).toBeGreaterThanOrEqual(15);
    expect(out.use?.genMs).toBeGreaterThanOrEqual(35);
  });

  it("timings.predicted_ms wins over measured generation time", async () => {
    const baseUrl = await startServer(async (_req, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream", Connection: "close" });
      writeSseFrame(res, { choices: [{ index: 0, delta: { content: "hi" } }] });
      await delay(30);
      writeSseFrame(res, {
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 50, completion_tokens: 12 },
        timings: { predicted_ms: 432 },
      });
      res.write("data: [DONE]\n\n");
      res.end();
    });

    const out = await runAgentLoop({
      baseUrl,
      apiKey: FAKE_KEY,
      model: "local-model",
      system: "sys",
      messages: [{ role: "user", content: "hi" }],
      tools: [],
      extraTools: [],
      contextTokens: 8192,
      maxRounds: 2,
      onData: () => {},
    });

    expect(out.ok).toBe(true);
    expect(out.use?.genMs).toBe(432);
    expect(out.use?.cached).toBeUndefined();
    expect(out.use?.in).toBe(50);
    expect(out.use?.out).toBe(12);
    expect(out.use?.context).toBe(62);
  });

  it("summary call adds tokens without overwriting context", async () => {
    let call = 0;
    const baseUrl = await startServer(async (_req, res, body) => {
      call++;
      if (!body.stream) {
        res.writeHead(200, { "Content-Type": "application/json", Connection: "close" });
        res.end(JSON.stringify({
          choices: [{ message: { content: "Goal: test summary" } }],
          usage: { prompt_tokens: 400, completion_tokens: 50 },
          timings: { predicted_ms: 111 },
        }));
        return;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream", Connection: "close" });
      writeSseFrame(res, { choices: [{ index: 0, delta: { content: "reply" } }] });
      writeSseFrame(res, {
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 90, completion_tokens: 10 },
        timings: { predicted_ms: 10 },
      });
      res.write("data: [DONE]\n\n");
      res.end();
    });

    const out = await runAgentLoop({
      baseUrl,
      apiKey: FAKE_KEY,
      model: "test-model",
      system: "sys",
      messages: [
        { role: "user", content: "1" },
        { role: "assistant", content: "2" },
        { role: "user", content: "3" },
        { role: "assistant", content: "4" },
        { role: "user", content: "5" },
        { role: "assistant", content: "6" },
        { role: "user", content: "7" },
        { role: "assistant", content: "8" },
        { role: "user", content: "9" },
      ],
      tools: [],
      extraTools: [],
      contextTokens: 100, // 90 / 100 triggers summary
      maxRounds: 2,
      onData: () => {},
    });

    expect(call).toBe(2);
    expect(out.use).toMatchObject({ in: 490, out: 60, context: 100, genMs: 121 });
  });

  it("turn that waits for an answer records waitMs near the open duration", async () => {
    const { actor } = await makeAdmin();
    const session = await store.createSession("usage wait", "model-a", null);
    setChatAgent(async () => {
      pauseTurnLimit(session.id);
      await delay(80);
      resumeTurnLimit(session.id);
      return {
        ok: true,
        text: "continued",
        use: { in: 10, out: 5, context: 15 },
      };
    });

    await runTurn(actor, session.id, "ask");
    const reply = (await store.getMessages(session.id)).find((m) => m.role === "assistant")!;
    expect(reply.meta?.use?.waitMs).toBeGreaterThanOrEqual(65);
    expect(reply.meta?.use?.waitMs).toBeLessThan(2000);
    expect(reply.meta?.use?.in).toBe(10);
  });

  it("program lane leaves out context and tokens per second", async () => {
    const workdir = makeTempDir("chat-usage-cli-");
    vi.spyOn(configMod, "loadRelayConfig").mockReturnValue({
      workdir,
      agents: {
        "prog-cli": { cmd: ["prog", "{model}"], roles: ["work"], mcp: false, models: [{ name: "m1", tier: "cheap", quality: 3 }] },
      },
    });
    vi.spyOn(invokeMod, "runAgent").mockResolvedValue({
      ok: true,
      output: "program answer",
      usage: { tokens: 240, cost: 0 },
      exitCode: 0,
      durationMs: 12,
    } as any);

    const { actor } = await makeAdmin();
    const session = await store.createSession("usage cli", "prog-cli::m1", null);
    await runTurn(actor, session.id, "run");

    const reply = (await store.getMessages(session.id)).find((m) => m.role === "assistant")!;
    expect(reply.meta?.status).toBe("ok");
    expect(reply.meta?.tokens).toBe(240);
    expect(reply.meta?.ms).toBeGreaterThanOrEqual(0);
    expect(reply.meta?.use?.context).toBeUndefined();
    expect(reply.meta?.use?.genMs).toBeUndefined();
    expect(reply.meta?.use?.in).toBeUndefined();
    expect(reply.meta?.use?.out).toBeUndefined();
  });

  it("unknown window is omitted, never 0 or default", async () => {
    const baseUrl = await startServer((req, res) => {
      if (req.url === "/v1/models") {
        res.writeHead(200, { "Content-Type": "application/json", Connection: "close" });
        res.end(JSON.stringify({ data: [{ id: "m-no-ctx" }] }));
        return;
      }
      if (req.method === "GET") {
        res.writeHead(404, { Connection: "close" });
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream", Connection: "close" });
      writeSseFrame(res, { choices: [{ index: 0, delta: { content: "ok" } }] });
      writeSseFrame(res, {
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 25, completion_tokens: 5 },
      });
      res.write("data: [DONE]\n\n");
      res.end();
    });
    const workdir = makeTempDir("chat-usage-http-");
    vi.spyOn(configMod, "loadRelayConfig").mockReturnValue({
      workdir,
      agents: {
        "local-http": { cmd: [], roles: [], type: "http", local: true, baseUrl },
      },
    });

    const { actor } = await makeAdmin();
    const session = await store.createSession("usage no window", "local-http::m-no-ctx", null);
    await runTurn(actor, session.id, "hi");

    const reply = (await store.getMessages(session.id)).find((m) => m.role === "assistant")!;
    expect(reply.meta?.status).toBe("ok");
    expect(reply.meta?.use).toMatchObject({ in: 25, out: 5, context: 30 });
    expect(reply.meta?.use?.window).toBeUndefined();
    expect("window" in (reply.meta?.use ?? {})).toBe(false);
  });

  it("contextWindow follows reported > contextTokens > env > catalog > undefined", () => {
    const full = { contextTokens: 64000, env: { CLAUDE_CODE_MAX_CONTEXT_TOKENS: "48000" } };
    expect(contextWindow(full, "m", 128000, 32000)).toBe(128000);
    expect(contextWindow(full, "m", 0, 32000)).toBe(64000);
    expect(contextWindow({ env: { CLAUDE_CODE_MAX_CONTEXT_TOKENS: "48000" } }, "m", undefined, 32000)).toBe(48000);
    expect(contextWindow({ env: { CLAUDE_CODE_MAX_CONTEXT_TOKENS: "bad" } }, "m", undefined, 32000)).toBe(32000);
    expect(contextWindow({}, "m", -1, NaN)).toBeUndefined();
    expect(contextWindow(undefined, "m")).toBeUndefined();
  });

  it("fetchCatalog keeps positive context_length as context", async () => {
    const baseUrl = await startServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json", Connection: "close" });
      res.end(JSON.stringify({
        data: [
          { id: "m-with", supported_parameters: ["tools"], architecture: { input_modalities: ["text"] }, context_length: 131072 },
          { id: "m-zero", supported_parameters: [], architecture: { input_modalities: ["text"] }, context_length: 0 },
          { id: "m-miss", supported_parameters: [], architecture: { input_modalities: ["text"] } },
        ],
      }));
    });
    const models = await fetchCatalog(baseUrl, FAKE_KEY);
    expect(models).toEqual([
      { id: "m-with", tools: true, vision: false, context: 131072 },
      { id: "m-zero", tools: false, vision: false },
      { id: "m-miss", tools: false, vision: false },
    ]);
  });
});

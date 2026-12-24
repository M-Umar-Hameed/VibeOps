import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ release: vi.fn(), acquire: vi.fn() }));
vi.mock("../src/local-llm/engine.js", async (orig) => ({
  ...(await orig<typeof import("../src/local-llm/engine.js")>()),
  engine: { acquire: h.acquire },
}));

import { app } from "../src/api/app.js";
import { withSetting } from "./helpers/settings.js";
import { checkLaneKey, isLoopback, mapUpstreamError } from "../src/local-llm/adapter.js";
import { EngineUnavailable } from "../src/local-llm/engine.js";
import {
  clampMaxTokens,
  DEFAULT_MAX_TURN_TOKENS,
  findRepeat,
  LoopWatch,
  parseOpenAIStream,
  StreamAssembler,
  toOpenAI,
} from "../src/local-llm/translate.js";

const LOOPBACK_ENV = { incoming: { socket: { remoteAddress: "127.0.0.1" } } };

function parseSSEFrames(raw: string): Array<{ event: string; data: any }> {
  const frames: Array<{ event: string; data: any }> = [];
  for (const block of raw.split(/\n\n+/)) {
    const trimmed = block.trim();
    if (!trimmed) continue;
    let event = "";
    let dataStr = "";
    for (const line of trimmed.split("\n")) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) dataStr += line.slice(5).trim();
    }
    if (event || dataStr) {
      frames.push({ event, data: dataStr ? JSON.parse(dataStr) : null });
    }
  }
  return frames;
}

function sseChunk(obj: unknown): string {
  return `data: ${JSON.stringify(obj)}\n\n`;
}

describe("local-llm adapter", () => {
  const servers: Array<ReturnType<typeof createServer>> = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    vi.unstubAllGlobals();
    delete process.env.VIBEOPS_RELAY_CONFIG;
    await Promise.all(
      servers.splice(0).map(
        (s) => new Promise<void>((resolve) => s.close(() => resolve())),
      ),
    );
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  async function startMockServer(
    handler: (req: IncomingMessage, res: ServerResponse, body: any) => void | Promise<void>,
    agentExtra: Record<string, unknown> = { local: true },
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
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("unexpected server address");
    const baseUrl = `http://127.0.0.1:${addr.port}/v1`;
    writeRelayConfig(baseUrl, agentExtra);
    return baseUrl;
  }

  function writeRelayConfig(baseUrl: string, agentExtra: Record<string, unknown> = { local: true }) {
    const dir = mkdtempSync(join(tmpdir(), "local-llm-test-"));
    tempDirs.push(dir);
    const cfgPath = join(dir, "relay.json");
    writeFileSync(
      cfgPath,
      JSON.stringify({
        workdir: tmpdir(),
        agents: {
          local: {
            cmd: ["claude"],
            roles: ["work"],
            baseUrl,
            models: [{ name: "m1", tier: "free", quality: 3 }],
            ...agentExtra,
          },
        },
      }),
    );
    process.env.VIBEOPS_RELAY_CONFIG = cfgPath;
  }

  describe("unit helpers", () => {
    it("isLoopback accepts loopback addresses and fails closed otherwise", () => {
      expect(isLoopback("127.0.0.1")).toBe(true);
      expect(isLoopback("::1")).toBe(true);
      expect(isLoopback("::ffff:127.0.0.1")).toBe(true);
      expect(isLoopback("127.0.1.1")).toBe(true);
      expect(isLoopback("10.0.0.5")).toBe(false);
      expect(isLoopback(undefined)).toBe(false);
      expect(isLoopback("")).toBe(false);
    });

    it("toOpenAI translates system, tools, tool_use, and tool_result in order", () => {
      const out = toOpenAI(
        {
          system: [{ type: "text", text: "sys1" }, { type: "text", text: "sys2" }],
          tools: [{ name: "read", description: "Read file", input_schema: { type: "object", properties: { path: { type: "string" } } } }],
          tool_choice: { type: "any" },
          max_tokens: 512,
          stop_sequences: ["DONE"],
          messages: [
            { role: "user", content: [{ type: "text", text: "go" }, { type: "image", source: {} }] },
            {
              role: "assistant",
              content: [
                { type: "thinking", thinking: "plan" },
                { type: "text", text: "ok" },
                { type: "tool_use", id: "tu_1", name: "read", input: { path: "a.ts" } },
              ],
            },
            {
              role: "user",
              content: [
                { type: "text", text: "after" },
                { type: "tool_result", tool_use_id: "tu_1", content: "err", is_error: true },
              ],
            },
          ],
        },
        "m1",
      );

      expect(out.model).toBe("m1");
      expect(out.stream).toBe(true);
      expect(out.stream_options).toEqual({ include_usage: true });
      expect(out.tool_choice).toBe("required");
      expect(out.max_tokens).toBe(512);
      expect(out.stop).toEqual(["DONE"]);
      expect(out.tools).toEqual([
        {
          type: "function",
          function: {
            name: "read",
            description: "Read file",
            parameters: { type: "object", properties: { path: { type: "string" } } },
          },
        },
      ]);
      expect(out.messages).toEqual([
        { role: "system", content: "sys1\nsys2" },
        { role: "user", content: "go" },
        {
          role: "assistant",
          content: "ok",
          reasoning_content: "plan",
          tool_calls: [{ id: "tu_1", type: "function", function: { name: "read", arguments: "{\"path\":\"a.ts\"}" } }],
        },
        { role: "tool", tool_call_id: "tu_1", content: "[error] err" },
        { role: "user", content: "after" },
      ]);
    });

    it("parseOpenAIStream buffers partial lines and stops on [DONE]", async () => {
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"hi"}}]}\n'));
          controller.enqueue(encoder.encode('data: {"choices":[{"delta":'));
          controller.enqueue(encoder.encode('{"content":"!"}}]}\n\ndata: [DONE]\n'));
          controller.close();
        },
      });
      const chunks = [];
      for await (const c of parseOpenAIStream(stream)) {
        chunks.push(c);
      }
      expect(chunks).toHaveLength(2);
      expect(chunks[0].choices?.[0]?.delta?.content).toBe("hi");
      expect(chunks[1].choices?.[0]?.delta?.content).toBe("!");
    });

    it("StreamAssembler synthesizes empty tool id and empty arguments", () => {
      const asm = new StreamAssembler("m1");
      const events = [
        asm.start(),
        ...asm.push({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: "ping", arguments: "" } }] }, finish_reason: "stop" }] }),
        ...asm.finish(),
      ];
      const msg = asm.toMessage() as any;
      expect(msg.stop_reason).toBe("tool_use");
      expect(msg.content[0].id).toMatch(/^toolu_/);
      expect(msg.content[0].input).toEqual({});
      expect(events.some((e) => e.type === "content_block_delta" && (e.delta as any).partial_json === "{}")).toBe(true);
    });

    it("mapUpstreamError maps HTTP statuses and Error causes", () => {
      expect(mapUpstreamError(400, '{"error":{"message":"bad"}}')).toEqual({
        status: 400,
        body: { type: "error", error: { type: "invalid_request_error", message: "bad" } },
      });
      expect(mapUpstreamError(401, "nope").status).toBe(401);
      expect(mapUpstreamError(403, "nope").body.error.type).toBe("authentication_error");
      expect(mapUpstreamError(404, "missing").status).toBe(404);
      expect(mapUpstreamError(429, "slow down")).toEqual({
        status: 429,
        body: { type: "error", error: { type: "rate_limit_error", message: "slow down" } },
      });
      const err = new Error("fetch failed", { cause: new Error("ECONNREFUSED") });
      expect(mapUpstreamError(500, err)).toEqual({
        status: 502,
        body: { type: "error", error: { type: "api_error", message: "fetch failed (ECONNREFUSED)" } },
      });
    });
  });

  it("returns a text reply for stream:false", async () => {
    await startMockServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(sseChunk({ choices: [{ delta: { content: "Hello " } }] }));
      res.write(sseChunk({ choices: [{ delta: { content: "world" }, finish_reason: "stop" }], usage: { prompt_tokens: 11, completion_tokens: 5 } }));
      res.end("data: [DONE]\n\n");
    });

    const res = await app.request(
      "/local-llm/local/v1/messages",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: "m1", stream: false, messages: [{ role: "user", content: "hi" }] }),
      },
      LOOPBACK_ENV,
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.type).toBe("message");
    expect(body.role).toBe("assistant");
    expect(body.content).toEqual([{ type: "text", text: "Hello world" }]);
    expect(body.stop_reason).toBe("end_turn");
    expect(body.usage).toEqual({ input_tokens: 11, output_tokens: 5 });
  });

  it("handles tool call with arguments split across >=3 stream chunks for stream:false and stream:true", async () => {
    await startMockServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(sseChunk({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "bash", arguments: '{"com' } }] } }] }));
      res.write(sseChunk({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'mand":"ls' } }] } }] }));
      res.write(sseChunk({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: ' -la"}' } }] }, finish_reason: "tool_calls" }] }));
      res.end("data: [DONE]\n\n");
    });

    const nonStreamRes = await app.request(
      "/local-llm/local/v1/messages",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: "m1", stream: false, messages: [{ role: "user", content: "list files" }] }),
      },
      LOOPBACK_ENV,
    );
    expect(nonStreamRes.status).toBe(200);
    const json = await nonStreamRes.json();
    expect(json.stop_reason).toBe("tool_use");
    expect(json.content).toEqual([{ type: "tool_use", id: "call_1", name: "bash", input: { command: "ls -la" } }]);

    const streamRes = await app.request(
      "/local-llm/local/v1/messages",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: "m1", stream: true, messages: [{ role: "user", content: "list files" }] }),
      },
      LOOPBACK_ENV,
    );
    expect(streamRes.status).toBe(200);
    const frames = parseSSEFrames(await streamRes.text());
    expect(frames.map((f) => f.event)).toEqual([
      "message_start",
      "content_block_start",
      "content_block_delta",
      "content_block_delta",
      "content_block_delta",
      "content_block_stop",
      "message_delta",
      "message_stop",
    ]);
    const partial = frames
      .filter((f) => f.event === "content_block_delta")
      .map((f) => f.data.delta.partial_json)
      .join("");
    expect(partial).toBe('{"command":"ls -la"}');
    expect(frames[6].data.delta.stop_reason).toBe("tool_use");
  });

  it("translates tool_result round trip and captures upstream request payload", async () => {
    let captured: any = null;
    await startMockServer((_req, res, body) => {
      captured = body;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(sseChunk({ choices: [{ delta: { content: "Done." }, finish_reason: "stop" }] }));
      res.end("data: [DONE]\n\n");
    });

    const res = await app.request(
      "/local-llm/local/v1/messages",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-api-key": "lane-secret" },
        body: JSON.stringify({
          model: "m1",
          stream: false,
          system: "You are concise.",
          tools: [{ name: "bash", description: "Run cmd", input_schema: { type: "object" } }],
          messages: [
            { role: "user", content: "run ls" },
            { role: "assistant", content: [{ type: "tool_use", id: "call_1", name: "bash", input: { command: "ls" } }] },
            { role: "user", content: [{ type: "tool_result", tool_use_id: "call_1", content: "a.txt\nb.txt" }] },
          ],
        }),
      },
      LOOPBACK_ENV,
    );

    expect(res.status).toBe(200);
    const reply = await res.json();
    expect(reply.content).toEqual([{ type: "text", text: "Done." }]);
    expect(captured.messages).toEqual([
      { role: "system", content: "You are concise." },
      { role: "user", content: "run ls" },
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "call_1", type: "function", function: { name: "bash", arguments: '{"command":"ls"}' } }],
      },
      { role: "tool", tool_call_id: "call_1", content: "a.txt\nb.txt" },
    ]);
    expect(captured.tools).toEqual([
      { type: "function", function: { name: "bash", description: "Run cmd", parameters: { type: "object" } } },
    ]);
  });

  it("carries reasoning_content as thinking block in stream:true and stream:false", async () => {
    await startMockServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(sseChunk({ choices: [{ delta: { reasoning_content: "step 1" } }] }));
      res.write(sseChunk({ choices: [{ delta: { content: "answer" }, finish_reason: "stop" }] }));
      res.end("data: [DONE]\n\n");
    });

    const streamRes = await app.request(
      "/local-llm/local/v1/messages",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: "m1", stream: true, messages: [{ role: "user", content: "think" }] }),
      },
      LOOPBACK_ENV,
    );
    const frames = parseSSEFrames(await streamRes.text());
    expect(frames.map((f) => f.event)).toEqual([
      "message_start",
      "content_block_start",
      "content_block_delta",
      "content_block_stop",
      "content_block_start",
      "content_block_delta",
      "content_block_stop",
      "message_delta",
      "message_stop",
    ]);
    expect(frames[1].data.content_block.type).toBe("thinking");
    expect(frames[2].data.delta).toEqual({ type: "thinking_delta", thinking: "step 1" });
    expect(frames[4].data.content_block.type).toBe("text");
    expect(frames[5].data.delta).toEqual({ type: "text_delta", text: "answer" });

    const jsonRes = await app.request(
      "/local-llm/local/v1/messages",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: "m1", stream: false, messages: [{ role: "user", content: "think" }] }),
      },
      LOOPBACK_ENV,
    );
    const json = await jsonRes.json();
    expect(json.content).toEqual([
      { type: "thinking", thinking: "step 1" },
      { type: "text", text: "answer" },
    ]);
  });

  it("maps upstream 500, 429, 400 and unreachable server to Anthropic errors", async () => {
    let statusToSend = 500;
    await startMockServer((_req, res) => {
      res.writeHead(statusToSend, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: `err ${statusToSend}` } }));
    });

    for (const [up, expectedStatus, expectedType] of [
      [500, 502, "api_error"],
      [429, 429, "rate_limit_error"],
      [400, 400, "invalid_request_error"],
    ] as const) {
      statusToSend = up;
      const res = await app.request(
        "/local-llm/local/v1/messages",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model: "m1", messages: [{ role: "user", content: "hi" }] }),
        },
        LOOPBACK_ENV,
      );
      expect(res.status).toBe(expectedStatus);
      expect(await res.json()).toEqual({ type: "error", error: { type: expectedType, message: `err ${up}` } });
    }

    // Unreachable upstream
    writeRelayConfig("http://127.0.0.1:1/v1");
    const downRes = await app.request(
      "/local-llm/local/v1/messages",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: "m1", messages: [{ role: "user", content: "hi" }] }),
      },
      LOOPBACK_ENV,
    );
    expect(downRes.status).toBe(502);
    const downBody = await downRes.json();
    expect(downBody.type).toBe("error");
    expect(downBody.error.type).toBe("api_error");
  });

  it("handles count_tokens, models, and 404 for unknown agent", async () => {
    writeRelayConfig("http://127.0.0.1:1/v1");

    const payload = { model: "m1", messages: [{ role: "user", content: "hello world" }] };
    const countRes = await app.request(
      "/local-llm/local/v1/messages/count_tokens",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      },
      LOOPBACK_ENV,
    );
    expect(countRes.status).toBe(200);
    expect(await countRes.json()).toEqual({
      input_tokens: Math.max(1, Math.ceil(JSON.stringify(payload).length / 4)),
    });

    const modelsRes = await app.request("/local-llm/local/v1/models", {}, LOOPBACK_ENV);
    expect(modelsRes.status).toBe(200);
    expect(await modelsRes.json()).toEqual({
      data: [{ type: "model", id: "m1", display_name: "m1", created_at: "1970-01-01T00:00:00Z" }],
      has_more: false,
      first_id: "m1",
      last_id: "m1",
    });

    for (const [method, path] of [
      ["POST", "/local-llm/unknown/v1/messages"],
      ["POST", "/local-llm/unknown/v1/messages/count_tokens"],
      ["GET", "/local-llm/unknown/v1/models"],
    ] as const) {
      const r = await app.request(
        path,
        { method, headers: { "Content-Type": "application/json" }, body: method === "POST" ? "{}" : undefined },
        LOOPBACK_ENV,
      );
      expect(r.status).toBe(404);
    }
  });

  it("rejects non-loopback or missing remoteAddress with 403 and keeps /chat/models authed", async () => {
    writeRelayConfig("http://127.0.0.1:1/v1");

    const nonLoopback = await app.request(
      "/local-llm/local/v1/models",
      {},
      { incoming: { socket: { remoteAddress: "10.0.0.5" } } },
    );
    expect(nonLoopback.status).toBe(403);

    const missingAddr = await app.request("/local-llm/local/v1/models");
    expect(missingAddr.status).toBe(403);

    const unauthedChat = await app.request("/chat/models", {}, LOOPBACK_ENV);
    expect(unauthedChat.status).toBe(401);
  });

  describe("token cap and repetition cut-off", () => {
    it("findRepeat detects 3x 200-char tail repeats and ignores shorter or unique text", () => {
      expect(findRepeat("a".repeat(599))).toBe(false);
      const unique = Array.from({ length: 40 }, (_, i) => `seg-${String(i).padStart(4, "0")}-${"x".repeat(15)}`).join("");
      expect(findRepeat(unique)).toBe(false);
      const phrase = "The quick brown fox jumps over the lazy dog near the riverbank! ".padEnd(70, ".");
      expect(findRepeat(phrase.repeat(10))).toBe(true);
      const span200 = "x".repeat(200);
      expect(findRepeat(span200 + "y".repeat(250) + span200)).toBe(false);
    });

    it("a request without a temperature gets a low one, a given one stays", () => {
      const req = { model: "m1", max_tokens: 10, messages: [{ role: "user" as const, content: "hi" }] };
      expect(toOpenAI(req, "m1").temperature).toBe(0.2);
      expect(toOpenAI({ ...req, temperature: 1 }, "m1").temperature).toBe(1);
    });

    it("clampMaxTokens clamps to cap and toOpenAI without opts leaves max_tokens untouched", () => {
      expect(clampMaxTokens(32000, DEFAULT_MAX_TURN_TOKENS)).toBe(8192);
      expect(clampMaxTokens(512, DEFAULT_MAX_TURN_TOKENS)).toBe(512);
      expect(clampMaxTokens(undefined, DEFAULT_MAX_TURN_TOKENS)).toBe(8192);
      const req = { model: "m1", max_tokens: 32000, messages: [{ role: "user" as const, content: "hi" }] };
      expect(toOpenAI(req, "m1").max_tokens).toBe(32000);
    });

    it.each([
      { label: "local: true clamps 32000 to 8192", agentExtra: { local: true }, reqMax: 32000, expected: 8192 },
      { label: "maxTurnTokens: 4096 overrides default", agentExtra: { local: true, maxTurnTokens: 4096 }, reqMax: 32000, expected: 4096 },
      { label: "maxTurnTokens: 16000 raises ceiling", agentExtra: { local: true, maxTurnTokens: 16000 }, reqMax: 32000, expected: 16000 },
      { label: "request 512 passes through", agentExtra: { local: true }, reqMax: 512, expected: 512 },
      { label: "non-local without maxTurnTokens passes 32000 through", agentExtra: {}, reqMax: 32000, expected: 32000 },
    ])("$label", async ({ agentExtra, reqMax, expected }) => {
      let seenMaxTokens: unknown;
      await startMockServer((_req, res, body) => {
        seenMaxTokens = body.max_tokens;
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end(sseChunk({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }) + "data: [DONE]\n\n");
      }, agentExtra);

      const res = await app.request(
        "/local-llm/local/v1/messages",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model: "m1", max_tokens: reqMax, messages: [{ role: "user", content: "hi" }] }),
        },
        LOOPBACK_ENV,
      );
      expect(res.status).toBe(200);
      expect(seenMaxTokens).toBe(expected);
    });

    it.each([true, false])("cuts looping reasoning_content stream (stream=%s)", async (streamMode) => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      let chunksWritten = 0;
      let closed = false;
      const phrase = "Let me check that file again carefully. ";

      await startMockServer((_req, res) => {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.on("close", () => {
          closed = true;
        });
        let i = 0;
        const timer = setInterval(() => {
          if (closed || i >= 2000) {
            clearInterval(timer);
            if (!res.writableEnded) res.end("data: [DONE]\n\n");
            return;
          }
          i++;
          chunksWritten++;
          res.write(sseChunk({ choices: [{ delta: { reasoning_content: phrase }, finish_reason: null }] }));
        }, 1);
      });

      const res = await app.request(
        "/local-llm/local/v1/messages",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model: "m1", max_tokens: 32000, stream: streamMode, messages: [{ role: "user", content: "hi" }] }),
        },
        LOOPBACK_ENV,
      );

      expect(res.status).toBe(200);
      if (streamMode) {
        const frames = parseSSEFrames(await res.text());
        expect(frames[0].event).toBe("message_start");
        const starts = frames.filter((f) => f.event === "content_block_start").map((f) => f.data.index);
        const stops = frames.filter((f) => f.event === "content_block_stop").map((f) => f.data.index);
        expect(starts.length).toBeGreaterThan(0);
        expect(stops).toEqual(starts);
        const delta = frames.find((f) => f.event === "message_delta");
        expect(delta?.data.delta.stop_reason).toBe("end_turn");
        expect(frames[frames.length - 1].event).toBe("message_stop");
      } else {
        const body = (await res.json()) as any;
        expect(body.stop_reason).toBe("end_turn");
        expect(body.content.some((b: any) => b.type === "thinking")).toBe(true);
      }

      expect(chunksWritten).toBeLessThan(2000);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0][0]).toContain("local");
      warnSpy.mockRestore();
    });

    it.each([true, false])("drops tool_use when looping text precedes tool_calls (stream=%s)", async (streamMode) => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const loopChunk = "Repeating this exact sentence over and over again. ";

      await startMockServer((_req, res) => {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        for (let i = 0; i < 20; i++) {
          res.write(sseChunk({ choices: [{ delta: { content: loopChunk }, finish_reason: null }] }));
        }
        res.write(
          sseChunk({
            choices: [
              {
                delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "Read", arguments: '{"path":"a"}' } }] },
                finish_reason: "tool_calls",
              },
            ],
          }),
        );
        res.end("data: [DONE]\n\n");
      });

      const res = await app.request(
        "/local-llm/local/v1/messages",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model: "m1", max_tokens: 32000, stream: streamMode, messages: [{ role: "user", content: "hi" }] }),
        },
        LOOPBACK_ENV,
      );

      expect(res.status).toBe(200);
      if (streamMode) {
        const frames = parseSSEFrames(await res.text());
        expect(frames.some((f) => f.event === "content_block_start" && f.data.content_block.type === "tool_use")).toBe(false);
        expect(frames.find((f) => f.event === "message_delta")?.data.delta.stop_reason).toBe("end_turn");
      } else {
        const body = (await res.json()) as any;
        expect(body.stop_reason).toBe("end_turn");
        expect(body.content.some((b: any) => b.type === "tool_use")).toBe(false);
      }
      warnSpy.mockRestore();
    });

    it.each([true, false])("passes through long non-repeating reply and split tool call (stream=%s)", async (streamMode) => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const segments = Array.from({ length: 140 }, (_, i) => `Segment-${String(i).padStart(4, "0")}: unique analysis content. `);
      const fullText = segments.join("");
      expect(fullText.length).toBeGreaterThan(5000);

      await startMockServer((_req, res) => {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        for (const seg of segments) {
          res.write(sseChunk({ choices: [{ delta: { content: seg }, finish_reason: null }] }));
        }
        res.write(sseChunk({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_ok", type: "function", function: { name: "Read", arguments: '{"pa' } }] }, finish_reason: null }] }));
        res.write(sseChunk({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"src/' } }] }, finish_reason: null }] }));
        res.write(sseChunk({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'index.ts"}' } }] }, finish_reason: "tool_calls" }] }));
        res.end("data: [DONE]\n\n");
      });

      const res = await app.request(
        "/local-llm/local/v1/messages",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model: "m1", max_tokens: 32000, stream: streamMode, messages: [{ role: "user", content: "hi" }] }),
        },
        LOOPBACK_ENV,
      );

      expect(res.status).toBe(200);
      if (streamMode) {
        const frames = parseSSEFrames(await res.text());
        const textOut = frames
          .filter((f) => f.event === "content_block_delta" && f.data.delta.type === "text_delta")
          .map((f) => f.data.delta.text)
          .join("");
        const jsonOut = frames
          .filter((f) => f.event === "content_block_delta" && f.data.delta.type === "input_json_delta")
          .map((f) => f.data.delta.partial_json)
          .join("");
        expect(textOut).toBe(fullText);
        expect(JSON.parse(jsonOut)).toEqual({ path: "src/index.ts" });
        expect(frames.find((f) => f.event === "message_delta")?.data.delta.stop_reason).toBe("tool_use");
      } else {
        const body = (await res.json()) as any;
        expect(body.stop_reason).toBe("tool_use");
        expect(body.content.find((b: any) => b.type === "text")?.text).toBe(fullText);
        expect(body.content.find((b: any) => b.type === "tool_use")?.input).toEqual({ path: "src/index.ts" });
      }
      expect(warnSpy).not.toHaveBeenCalled();
      warnSpy.mockRestore();
    });
  });

  describe("per-lane x-api-key auth", () => {
    it("checkLaneKey handles undefined, missing, length mismatch, and exact match", () => {
      expect(checkLaneKey(undefined, undefined)).toBe(true);
      expect(checkLaneKey(undefined, "anything")).toBe(true);
      expect(checkLaneKey("vo-local-secret", undefined)).toBe(false);
      expect(checkLaneKey("vo-local-secret", "")).toBe(false);
      expect(checkLaneKey("vo-local-secret", "short")).toBe(false);
      expect(checkLaneKey("vo-local-secret", "vo-local-wrong1")).toBe(false);
      expect(checkLaneKey("vo-local-secret", "vo-local-secret")).toBe(true);
    });

    it("rejects missing, wrong, and different-length x-api-key with 401 on all three routes", async () => {
      writeRelayConfig("http://127.0.0.1:9999/v1", {
        local: true,
        env: { ANTHROPIC_API_KEY: "vo-local-test" },
      });

      const routes: Array<{ path: string; method: "GET" | "POST"; body?: string }> = [
        { path: "/local-llm/local/v1/models", method: "GET" },
        { path: "/local-llm/local/v1/messages/count_tokens", method: "POST", body: JSON.stringify({ messages: [] }) },
        { path: "/local-llm/local/v1/messages", method: "POST", body: JSON.stringify({ model: "m1", messages: [{ role: "user", content: "hi" }] }) },
      ];

      for (const r of routes) {
        for (const presented of [undefined, "vo-local-nope", "short"]) {
          const headers: Record<string, string> = { "Content-Type": "application/json" };
          if (presented !== undefined) headers["x-api-key"] = presented;
          const res = await app.request(r.path, { method: r.method, headers, body: r.body }, LOOPBACK_ENV);
          expect(res.status).toBe(401);
          const body = (await res.json()) as any;
          expect(body.type).toBe("error");
          expect(body.error.type).toBe("authentication_error");
        }
      }
    });

    it("allows correct x-api-key on all three routes and does not forward it upstream", async () => {
      let seenAuth: string | undefined;
      const upstreamUrl = await startMockServer((req, res) => {
        seenAuth = req.headers.authorization;
        res.writeHead(200, { "Content-Type": "application/json" });
        if (req.url?.endsWith("/models")) {
          res.end(JSON.stringify({ data: [{ id: "m1" }] }));
        } else {
          res.end(JSON.stringify({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] }));
        }
      });
      writeRelayConfig(upstreamUrl, {
        local: true,
        models: undefined,
        env: { ANTHROPIC_API_KEY: "vo-local-test" },
      });

      const modelsRes = await app.request(
        "/local-llm/local/v1/models",
        { method: "GET", headers: { "x-api-key": "vo-local-test" } },
        LOOPBACK_ENV,
      );
      expect(modelsRes.status).toBe(200);
      expect(seenAuth).toBeUndefined();

      const countRes = await app.request(
        "/local-llm/local/v1/messages/count_tokens",
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-api-key": "vo-local-test" },
          body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
        },
        LOOPBACK_ENV,
      );
      expect(countRes.status).toBe(200);

      const msgRes = await app.request(
        "/local-llm/local/v1/messages",
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-api-key": "vo-local-test" },
          body: JSON.stringify({ model: "m1", stream: false, messages: [{ role: "user", content: "hi" }] }),
        },
        LOOPBACK_ENV,
      );
      expect(msgRes.status).toBe(200);
      expect(seenAuth).toBeUndefined();
    });

    it("allows lane without ANTHROPIC_API_KEY and still blocks non-loopback even with correct key", async () => {
      let seenAuth: string | undefined;
      const upstreamUrl = await startMockServer((req, res) => {
        seenAuth = req.headers.authorization;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] }));
      });
      writeRelayConfig(upstreamUrl);

      const noKeyRes = await app.request(
        "/local-llm/local/v1/messages",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model: "m1", stream: false, messages: [{ role: "user", content: "hi" }] }),
        },
        LOOPBACK_ENV,
      );
      expect(noKeyRes.status).toBe(200);
      expect(seenAuth).toBeUndefined();

      writeRelayConfig(upstreamUrl, {
        local: true,
        env: { ANTHROPIC_API_KEY: "vo-local-test" },
      });
      const remoteRes = await app.request(
        "/local-llm/local/v1/models",
        { method: "GET", headers: { "x-api-key": "vo-local-test" } },
        { incoming: { socket: { remoteAddress: "10.0.0.5" } } },
      );
      expect(remoteRes.status).toBe(403);
    });

    it("sends Authorization Bearer from keySetting on /messages and /models without forwarding x-api-key", async () => {
      const seenAuths: Array<string | undefined> = [];
      const seenXApiKeys: Array<string | string[] | undefined> = [];
      const upstreamUrl = await startMockServer((req, res) => {
        seenAuths.push(req.headers.authorization);
        seenXApiKeys.push(req.headers["x-api-key"]);
        res.writeHead(200, { "Content-Type": "application/json" });
        if (req.url?.endsWith("/models")) {
          res.end(JSON.stringify({ data: [{ id: "m1" }] }));
        } else {
          res.end(JSON.stringify({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] }));
        }
      });
      writeRelayConfig(upstreamUrl, {
        local: true,
        models: undefined,
        keySetting: "local-lane.local.upstreamKey",
        env: { ANTHROPIC_API_KEY: "vo-local-test" },
      });

      await withSetting("local-lane.local.upstreamKey", "up-test-b", async () => {
        const modelsRes = await app.request(
          "/local-llm/local/v1/models",
          { method: "GET", headers: { "x-api-key": "vo-local-test" } },
          LOOPBACK_ENV,
        );
        expect(modelsRes.status).toBe(200);

        const msgRes = await app.request(
          "/local-llm/local/v1/messages",
          {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-api-key": "vo-local-test" },
            body: JSON.stringify({ model: "m1", stream: false, messages: [{ role: "user", content: "hi" }] }),
          },
          LOOPBACK_ENV,
        );
        expect(msgRes.status).toBe(200);
      });

      expect(seenAuths).toEqual(["Bearer up-test-b", "Bearer up-test-b"]);
      expect(seenXApiKeys).toEqual([undefined, undefined]);
    });
  });

  describe("engine-managed lane", () => {
    beforeEach(() => {
      h.acquire.mockReset();
      h.release.mockReset();
      h.acquire.mockResolvedValue(h.release);
    });

    it("acquires the engine before the upstream call and releases after a non-streaming reply", async () => {
      await startMockServer((_req, res) => {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end(sseChunk({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }) + "data: [DONE]\n\n");
      });

      await withSetting("local-engine.local", JSON.stringify({ modelPath: "F:/m.gguf" }), async () => {
        const res = await app.request(
          "/local-llm/local/v1/messages",
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ model: "m1", stream: false, messages: [{ role: "user", content: "hi" }] }),
          },
          LOOPBACK_ENV,
        );
        expect(res.status).toBe(200);
        expect(h.acquire).toHaveBeenCalledTimes(1);
        expect(h.acquire).toHaveBeenCalledWith("local");
        expect(h.release).toHaveBeenCalledTimes(1);
      });
    });

    it("releases once after a streamed reply finishes", async () => {
      await startMockServer((_req, res) => {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end(sseChunk({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }) + "data: [DONE]\n\n");
      });

      await withSetting("local-engine.local", JSON.stringify({ modelPath: "F:/m.gguf" }), async () => {
        const res = await app.request(
          "/local-llm/local/v1/messages",
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ model: "m1", stream: true, messages: [{ role: "user", content: "hi" }] }),
          },
          LOOPBACK_ENV,
        );
        expect(res.status).toBe(200);
        await res.text();
        expect(h.release).toHaveBeenCalledTimes(1);
      });
    });

    it("releases once when the client aborts mid-stream", async () => {
      const held: { res?: ServerResponse } = {};
      await startMockServer((_req, res) => {
        held.res = res;
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(sseChunk({ choices: [{ delta: { content: "first" }, finish_reason: null }] }));
      });

      const ac = new AbortController();
      await withSetting("local-engine.local", JSON.stringify({ modelPath: "F:/m.gguf" }), async () => {
        const res = await app.request(
          "/local-llm/local/v1/messages",
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ model: "m1", stream: true, messages: [{ role: "user", content: "hi" }] }),
            signal: ac.signal,
          },
          LOOPBACK_ENV,
        );
        expect(res.status).toBe(200);
        const reader = res.body!.getReader();
        await reader.read();
        ac.abort();
        await vi.waitFor(() => expect(h.release).toHaveBeenCalledTimes(1));
        await new Promise((r) => setTimeout(r, 50));
        expect(h.release).toHaveBeenCalledTimes(1);
      });
      held.res?.end();
    });

    it("answers 400 with the reason when the engine is unavailable", async () => {
      let upstreamHit = false;
      await startMockServer((_req, res) => {
        upstreamHit = true;
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end(sseChunk({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }) + "data: [DONE]\n\n");
      });
      h.acquire.mockRejectedValueOnce(
        new EngineUnavailable("stopped_by_user", "stopped by the user; press Start on the lane card"),
      );

      await withSetting("local-engine.local", JSON.stringify({ modelPath: "F:/m.gguf" }), async () => {
        const res = await app.request(
          "/local-llm/local/v1/messages",
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ model: "m1", stream: false, messages: [{ role: "user", content: "hi" }] }),
          },
          LOOPBACK_ENV,
        );
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({
          type: "error",
          error: {
            type: "invalid_request_error",
            message: "local model local unavailable: stopped by the user; press Start on the lane card",
          },
        });
        expect(h.release).not.toHaveBeenCalled();
        expect(upstreamHit).toBe(false);
      });
    });

    it("does not touch the engine for a lane without engine settings", async () => {
      await startMockServer((_req, res) => {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end(sseChunk({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }) + "data: [DONE]\n\n");
      });

      const res = await app.request(
        "/local-llm/local/v1/messages",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model: "m1", stream: false, messages: [{ role: "user", content: "hi" }] }),
        },
        LOOPBACK_ENV,
      );
      expect(res.status).toBe(200);
      expect(h.acquire).not.toHaveBeenCalled();
    });
  });
});

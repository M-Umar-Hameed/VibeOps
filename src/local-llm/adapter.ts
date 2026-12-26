import { timingSafeEqual } from "node:crypto";
import type { Context, Hono, Next } from "hono";
import { streamSSE } from "hono/streaming";
import type { Actor } from "../db/schema.js";
import { isLocalAgent, loadRelayConfig, type RelayAgent } from "../relay/config.js";
import { LOCAL_REASONING_BUDGETS, splitEffort } from "../relay/effort.js";
import { getSetting } from "../services/settings.js";
import { engine, EngineUnavailable } from "./engine.js";
import { readEngineLane } from "./engine-config.js";
import {
  DEFAULT_MAX_TURN_TOKENS,
  LoopWatch,
  parseOpenAIStream,
  StreamAssembler,
  toOpenAI,
  type AnthropicRequest,
  type AnthropicSSEEvent,
} from "./translate.js";

const CREATED_AT = "1970-01-01T00:00:00Z";

export function isLoopback(addr: string | undefined): boolean {
  if (!addr) return false;
  if (addr === "::1" || addr === "127.0.0.1" || addr === "::ffff:127.0.0.1") return true;
  return /^(::ffff:)?127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(addr);
}

export type AnthropicErrorBody = {
  type: "error";
  error: { type: string; message: string };
};

function anthropicError(type: string, message: string): AnthropicErrorBody {
  return { type: "error", error: { type, message } };
}

function extractMessage(body: unknown): string {
  if (body instanceof Error) {
    const cause = (body as Error & { cause?: Error }).cause?.message;
    return `${body.message}${cause ? ` (${cause})` : ""}`;
  }
  if (typeof body === "string") {
    try {
      const parsed = JSON.parse(body) as { error?: { message?: unknown } };
      if (typeof parsed?.error?.message === "string" && parsed.error.message) {
        return parsed.error.message;
      }
    } catch {}
    return body || "upstream error";
  }
  if (body && typeof body === "object") {
    const msg = (body as { error?: { message?: unknown } }).error?.message;
    if (typeof msg === "string" && msg) return msg;
  }
  return "upstream error";
}

export function mapUpstreamError(
  status: number,
  body: unknown,
): { status: 400 | 401 | 404 | 429 | 502; body: AnthropicErrorBody } {
  const message = extractMessage(body);
  if (status === 400) return { status: 400, body: anthropicError("invalid_request_error", message) };
  if (status === 401 || status === 403) return { status: 401, body: anthropicError("authentication_error", message) };
  if (status === 404) return { status: 404, body: anthropicError("not_found_error", message) };
  if (status === 429) return { status: 429, body: anthropicError("rate_limit_error", message) };
  return { status: 502, body: anthropicError("api_error", message) };
}

async function loopbackGuard(c: Context, next: Next) {
  const addr = (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming?.socket
    ?.remoteAddress;
  if (!isLoopback(addr)) {
    return c.json(anthropicError("permission_error", "loopback only"), 403);
  }
  await next();
}

function resolveAgent(name: string): { name: string; agent: RelayAgent; baseUrl: string; maxTurnTokens: number | undefined } | null {
  let agent: RelayAgent | undefined;
  try {
    const cfg = loadRelayConfig(process.env.VIBEOPS_RELAY_CONFIG);
    agent = cfg.agents[name];
  } catch {
    return null;
  }
  if (!agent || !agent.baseUrl) return null;
  const maxTurnTokens = agent.maxTurnTokens ?? (isLocalAgent(name, { [name]: agent }) ? DEFAULT_MAX_TURN_TOKENS : undefined);
  return { name, agent, baseUrl: agent.baseUrl.replace(/\/+$/, ""), maxTurnTokens };
}

export function checkLaneKey(expected: string | undefined, presented: string | undefined): boolean {
  if (!expected) return true;
  if (!presented) return false;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(presented, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function laneKeyGuard(c: Context, resolved: { agent: RelayAgent }): Response | null {
  const expected = resolved.agent.env?.ANTHROPIC_API_KEY;
  if (checkLaneKey(expected, c.req.header("x-api-key"))) return null;
  return c.json(anthropicError("authentication_error", "invalid x-api-key"), 401);
}

async function upstreamHeaders(c: Context, resolved: { agent: RelayAgent }): Promise<Record<string, string>> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (resolved.agent.keySetting) {
    const secret = await getSetting(resolved.agent.keySetting);
    if (secret) headers.Authorization = `Bearer ${secret}`;
    return headers;
  }
  // ponytail: lanes without env.ANTHROPIC_API_KEY (older hand-written) skip the key check; loopback only.
  if (!resolved.agent.env?.ANTHROPIC_API_KEY) {
    const key = c.req.header("x-api-key");
    if (key) headers.Authorization = `Bearer ${key}`;
  }
  return headers;
}

function linkAbort(signal: AbortSignal | undefined, timeoutMs: number): { signal: AbortSignal; cleanup: () => void } {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error("upstream timeout")), timeoutMs);
  const onAbort = () => ac.abort(signal?.reason);
  if (signal) {
    if (signal.aborted) ac.abort(signal.reason);
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  return {
    signal: ac.signal,
    cleanup: () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    },
  };
}

export function registerLocalLlmRoutes(app: Hono<{ Variables: { actor: Actor } }>) {
  app.use("/local-llm/*", loopbackGuard);

  app.post("/local-llm/:agent/v1/messages", async (c) => {
    const resolved = resolveAgent(c.req.param("agent"));
    if (!resolved) {
      return c.json(anthropicError("not_found_error", `agent "${c.req.param("agent")}" not found`), 404);
    }
    const authErr = laneKeyGuard(c, resolved);
    if (authErr) return authErr;

    let reqBody: AnthropicRequest;
    try {
      reqBody = (await c.req.json()) as AnthropicRequest;
    } catch {
      return c.json(anthropicError("invalid_request_error", "invalid JSON body"), 400);
    }
    if (!reqBody || typeof reqBody !== "object") {
      return c.json(anthropicError("invalid_request_error", "invalid request body"), 400);
    }

    const rawModel =
      typeof reqBody.model === "string" && reqBody.model ? reqBody.model : resolved.agent.models?.[0]?.name ?? "";
    const { model: cleanModel, effort } = splitEffort(rawModel);
    const model = cleanModel ?? "";
    const reasoningBudgetTokens = effort ? LOCAL_REASONING_BUDGETS[effort] : undefined;
    const openAIBody = toOpenAI(reqBody, model, {
      maxTokens: resolved.maxTurnTokens,
      ...(reasoningBudgetTokens !== undefined ? { reasoningBudgetTokens } : {}),
    });

    let release: (() => void) | null = null;
    if (await readEngineLane(resolved.name)) {
      try {
        release = await engine.acquire(resolved.name);
      } catch (err) {
        if (err instanceof EngineUnavailable) {
          return c.json(
            anthropicError("invalid_request_error", `local model ${resolved.name} unavailable: ${err.message}`),
            400,
          );
        }
        throw err;
      }
    }
    let released = false;
    const releaseOnce = () => {
      if (released) return;
      released = true;
      release?.();
    };

    const { signal, cleanup } = linkAbort(c.req.raw.signal, resolved.agent.timeoutMs ?? 600_000);

    let res: Response;
    try {
      res = await fetch(`${resolved.baseUrl}/chat/completions`, {
        method: "POST",
        headers: await upstreamHeaders(c, resolved),
        body: JSON.stringify(openAIBody),
        signal,
      });
    } catch (err) {
      cleanup();
      releaseOnce();
      const mapped = mapUpstreamError(502, err);
      return c.json(mapped.body, mapped.status);
    }

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      cleanup();
      releaseOnce();
      const mapped = mapUpstreamError(res.status, text);
      return c.json(mapped.body, mapped.status);
    }

    if (!res.body) {
      cleanup();
      releaseOnce();
      const mapped = mapUpstreamError(502, "empty upstream response body");
      return c.json(mapped.body, mapped.status);
    }

    const availableTools = (reqBody.tools ?? []).map((t) => t.name).filter((n): n is string => typeof n === "string" && n.length > 0);
    const assembler = new StreamAssembler(model, { availableTools });

    if (reqBody.stream === true) {
      const body = res.body;
      return streamSSE(c, async (stream) => {
        stream.onAbort(releaseOnce);
        c.req.raw.signal?.addEventListener("abort", releaseOnce, { once: true });
        if (c.req.raw.signal?.aborted) releaseOnce();
        const send = async (ev: AnthropicSSEEvent) => {
          await stream.writeSSE({ event: ev.type, data: JSON.stringify(ev) });
        };
        try {
          await send(assembler.start());
          const watch = new LoopWatch();
          let cutWhich: "thinking" | "reply" | null = null;
          for await (const chunk of parseOpenAIStream(body)) {
            const hit = watch.check(assembler, chunk);
            if (hit) {
              cutWhich = hit;
              break;
            }
            for (const ev of assembler.push(chunk)) {
              await send(ev);
            }
          }
          if (cutWhich) {
            const n = cutWhich === "thinking" ? assembler.thinking.length : assembler.reply.length;
            console.warn(`[local-llm] ${resolved.name}: repetition cut-off in ${cutWhich} after ${n} chars`);
            for (const ev of assembler.cut()) {
              await send(ev);
            }
          }
          for (const ev of assembler.finish()) {
            await send(ev);
          }
          if (assembler.rescuedToolNames.length > 0) {
            console.warn(
              `[local-llm] ${resolved.name}: rescued ${assembler.rescuedToolNames.length} tool call(s) from text: ${assembler.rescuedToolNames.join(", ")}`,
            );
          }
        } catch (err) {
          for (const ev of assembler.closeOpenBlock()) {
            await send(ev);
          }
          const mapped = mapUpstreamError(502, err);
          await send(mapped.body);
        } finally {
          c.req.raw.signal?.removeEventListener("abort", releaseOnce);
          await body.cancel().catch(() => {});
          cleanup();
          releaseOnce();
        }
      });
    }

    try {
      const watch = new LoopWatch();
      let cutWhich: "thinking" | "reply" | null = null;
      for await (const chunk of parseOpenAIStream(res.body)) {
        const hit = watch.check(assembler, chunk);
        if (hit) {
          cutWhich = hit;
          break;
        }
        assembler.push(chunk);
      }
      if (cutWhich) {
        const n = cutWhich === "thinking" ? assembler.thinking.length : assembler.reply.length;
        console.warn(`[local-llm] ${resolved.name}: repetition cut-off in ${cutWhich} after ${n} chars`);
        assembler.cut();
      }
      const msg = assembler.toMessage();
      if (assembler.rescuedToolNames.length > 0) {
        console.warn(
          `[local-llm] ${resolved.name}: rescued ${assembler.rescuedToolNames.length} tool call(s) from text: ${assembler.rescuedToolNames.join(", ")}`,
        );
      }
      return c.json(msg, 200);
    } catch (err) {
      const mapped = mapUpstreamError(502, err);
      return c.json(mapped.body, mapped.status);
    } finally {
      await res.body.cancel().catch(() => {});
      cleanup();
      releaseOnce();
    }
  });

  app.post("/local-llm/:agent/v1/messages/count_tokens", async (c) => {
    const resolved = resolveAgent(c.req.param("agent"));
    if (!resolved) {
      return c.json(anthropicError("not_found_error", `agent "${c.req.param("agent")}" not found`), 404);
    }
    const authErr = laneKeyGuard(c, resolved);
    if (authErr) return authErr;

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json(anthropicError("invalid_request_error", "invalid JSON body"), 400);
    }

    // ponytail: chars/4 estimate
    const input_tokens = Math.max(1, Math.ceil(JSON.stringify(body).length / 4));
    return c.json({ input_tokens }, 200);
  });

  app.get("/local-llm/:agent/v1/models", async (c) => {
    const resolved = resolveAgent(c.req.param("agent"));
    if (!resolved) {
      return c.json(anthropicError("not_found_error", `agent "${c.req.param("agent")}" not found`), 404);
    }
    const authErr = laneKeyGuard(c, resolved);
    if (authErr) return authErr;

    let ids: string[] = [];
    if (resolved.agent.models && resolved.agent.models.length > 0) {
      ids = resolved.agent.models.map((m) => m.name);
    } else {
      const { signal, cleanup } = linkAbort(c.req.raw.signal, resolved.agent.timeoutMs ?? 600_000);
      try {
        const res = await fetch(`${resolved.baseUrl}/models`, {
          headers: await upstreamHeaders(c, resolved),
          signal,
        });
        if (res.ok) {
          const json = (await res.json()) as { data?: Array<{ id?: string }> };
          if (Array.isArray(json?.data)) {
            ids = json.data.map((m) => m.id).filter((id): id is string => typeof id === "string" && id.length > 0);
          }
        }
      } catch {
        // Return empty list when upstream /models fails
      } finally {
        cleanup();
      }
    }

    const data = ids.map((id) => ({
      type: "model",
      id,
      display_name: id,
      created_at: CREATED_AT,
    }));

    return c.json({
      data,
      has_more: false,
      first_id: data[0]?.id ?? null,
      last_id: data[data.length - 1]?.id ?? null,
    });
  });
}

// Chat-only HTTP lane: one turn against an OpenAI-compatible chat/completions
// endpoint (OpenRouter). No resume - the rolled transcript is the whole
// context, same contract as the CLI lanes. Tool calling (below) is optional:
// omit `tools` for the plain streaming path.
// ponytail: fetch + hand-rolled SSE split; no openai dep for one endpoint.
import { errorReason } from "../services/errors.js";
import { effortField, isEffortRefusal, NO_EFFORT_NOTE, type EffortLevel } from "../relay/effort.js";

// Provider-neutral tool the http lane can call; the caller (turns.ts, via
// openai-tools.ts) adapts the SDK chat tools into this shape.
export type ToolDef = {
  name: string;
  description: string;
  parameters: object;
  run: (args: unknown) => Promise<string>;
};

export type HttpTurnParams = {
  baseUrl: string;
  apiKey: string;
  model: string;
  effort?: EffortLevel;
  system: string;
  transcript: string; // the new user message
  history?: { role: string; body: string }[];
  onData: (s: string) => void;
  timeoutMs?: number;
  signal?: AbortSignal;
  tools?: ToolDef[];
  images?: { mediaType: string; data: string }[];
};

// text is only what the model said; why a turn failed is in error.
export type HttpTurnResult = { ok: boolean; text: string; error?: string; usage?: { tokens: number; cost: number } };

const MAX_TOOL_ROUNDS = 8;

// The caller's signal carries the time limit of the whole turn.
export const requestSignal = (p: Pick<HttpTurnParams, "signal" | "timeoutMs">) => {
  if (p.signal && !p.timeoutMs) return p.signal;
  const timeout = AbortSignal.timeout(p.timeoutMs ?? 900_000);
  return p.signal ? AbortSignal.any([p.signal, timeout]) : timeout;
};

export const failedRequest = (p: Pick<HttpTurnParams, "baseUrl">, e: unknown) => {
  const cause = (e as Error & { cause?: Error }).cause?.message;
  return `request to ${p.baseUrl} failed: ${(e as Error).message}${cause ? ` (${cause})` : ""}`;
};

export function formatRefusal(status: number, body: string): string {
  let detail = body;
  try { detail = JSON.parse(body)?.error?.message ?? body; } catch {}
  return `provider returned ${status}: ${detail}`;
}

async function refused(res: Response): Promise<string> {
  return formatRefusal(res.status, await res.text().catch(() => ""));
}

export const providerError = (data: any) => {
  const err = data?.error;
  return `provider returned an error: ${typeof err === "string" ? err : err?.message ?? JSON.stringify(err ?? data)}`;
};

export function addUsage(sum: HttpTurnResult["usage"], u: any): HttpTurnResult["usage"] {
  if (!u) return sum;
  return {
    tokens: (sum?.tokens ?? 0) + (u.total_tokens ?? (u.prompt_tokens ?? 0) + (u.completion_tokens ?? 0)),
    cost: (sum?.cost ?? 0) + Math.round((u.cost ?? 0) * 1e6), // micro-USD, as the SDK lane
  };
}

// A blank assistant bubble reads as a hang, not a finished (if silent) turn.
const NO_TEXT_REPLY = "[no text reply from the model; its tool calls are shown above]";
// Streaming path never has tools attached, so nothing was "shown above".
const EMPTY_STREAM_REPLY = "[the model returned an empty reply]";

// Non-streaming request/response loop used only when tools are attached: a
// provider tool call requires a full JSON message (with tool_calls) to build
// the next round's messages array, which SSE deltas don't give us.
async function runToolLoop(p: HttpTurnParams, messages: any[]): Promise<HttpTurnResult> {
  const tools = p.tools!;
  const toolDefs = tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } }));
  let textSoFar = "";
  let ranToolRound = false;
  let usage: HttpTurnResult["usage"];
  let useEffort = p.effort;
  let notedNoEffort = false;
  const done = (ok: boolean, error?: string): HttpTurnResult =>
    ({ ok, text: textSoFar, ...(error ? { error } : {}), ...(usage ? { usage } : {}) });
  const noteNoEffort = () => {
    if (notedNoEffort) return;
    notedNoEffort = true;
    const line = `${NO_EFFORT_NOTE}\n`;
    textSoFar += line;
    p.onData(line);
  };
  const say = (s: string) => {
    if (textSoFar && !textSoFar.endsWith("\n")) s = `\n\n${s}`;
    textSoFar += s;
    p.onData(s);
  };

  for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
    const postRound = () => fetch(`${p.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${p.apiKey}` },
      body: JSON.stringify({ model: p.model, stream: false, messages, tools: toolDefs, ...effortField(p.baseUrl, useEffort) }),
      signal: requestSignal(p),
    });
    let res: Response;
    try {
      res = await postRound();
    } catch (e) {
      return done(false, p.signal?.aborted ? undefined : failedRequest(p, e));
    }

    if (!res.ok) {
      const raw = await res.text().catch(() => "");
      if (useEffort && isEffortRefusal(res.status, raw)) {
        useEffort = undefined;
        try {
          res = await postRound();
        } catch (e) {
          return done(false, p.signal?.aborted ? undefined : failedRequest(p, e));
        }
        if (!res.ok) return done(false, await refused(res));
        noteNoEffort();
      } else {
        return done(false, formatRefusal(res.status, raw));
      }
    }

    let data: any;
    try {
      data = await res.json();
    } catch (e) {
      return done(false, p.signal?.aborted ? undefined : `provider answer could not be read: ${(e as Error).message}`);
    }
    usage = addUsage(usage, data?.usage);
    // Some providers answer 200 with an error object and no choices (rate
    // limits, upstream failures). Surface it instead of storing a blank reply.
    if (data?.error && !data?.choices?.length) return done(false, providerError(data));
    const msg = data?.choices?.[0]?.message ?? {};
    const toolCalls = msg.tool_calls;
    const content = typeof msg.content === "string" ? msg.content : "";
    if (!Array.isArray(toolCalls) || toolCalls.length === 0) {
      // Never store a blank reply: with tool rounds the steps explain it,
      // without them the placeholder says the model sent nothing.
      if (content) say(content);
      else if (!textSoFar) say(ranToolRound ? NO_TEXT_REPLY : EMPTY_STREAM_REPLY);
      return done(true);
    }

    ranToolRound = true;
    if (content) say(content);
    messages.push({ role: "assistant", content: msg.content ?? null, tool_calls: toolCalls });
    for (const call of toolCalls) {
      const name = call.function?.name;
      const tool = tools.find((t) => t.name === name);
      let result: string;
      if (!tool) {
        result = `unknown tool ${name}`;
      } else {
        let args: unknown;
        try {
          args = JSON.parse(call.function?.arguments ?? "{}");
        } catch (e) {
          messages.push({ role: "tool", tool_call_id: call.id ?? "", content: `invalid arguments: ${(e as Error).message}` });
          continue;
        }
        try {
          result = await tool.run(args);
        } catch (e) {
          result = `tool error: ${errorReason(e)}`;
        }
      }
      messages.push({ role: "tool", tool_call_id: call.id ?? "", content: result });
    }
    if (p.signal?.aborted) return done(false);
  }

  return done(false, `tool loop exceeded ${MAX_TOOL_ROUNDS} rounds`);
}

export async function runHttpTurn(p: HttpTurnParams): Promise<HttpTurnResult> {
  const messages: { role: string; content: any }[] = [];
  if (p.system) messages.push({ role: "system", content: p.system });
  for (const m of p.history ?? []) messages.push({ role: m.role === "assistant" ? "assistant" : "user", content: m.body });
  const userContent = p.images?.length
    ? [{ type: "text", text: p.transcript }, ...p.images.map((i) => ({ type: "image_url", image_url: { url: `data:${i.mediaType};base64,${i.data}` } }))]
    : p.transcript;
  messages.push({ role: "user", content: userContent });

  if (p.tools?.length) return runToolLoop(p, messages);

  let useEffort = p.effort;
  let notedNoEffort = false;
  const postStream = () => fetch(`${p.baseUrl}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${p.apiKey}` },
    body: JSON.stringify({ model: p.model, stream: true, messages, ...effortField(p.baseUrl, useEffort) }),
    signal: requestSignal(p),
  });
  let res: Response;
  try {
    res = await postStream();
  } catch (e) {
    return p.signal?.aborted ? { ok: false, text: "" } : { ok: false, text: "", error: failedRequest(p, e) };
  }

  if (!res.ok) {
    const raw = await res.text().catch(() => "");
    if (useEffort && isEffortRefusal(res.status, raw)) {
      useEffort = undefined;
      try {
        res = await postStream();
      } catch (e) {
        return p.signal?.aborted ? { ok: false, text: "" } : { ok: false, text: "", error: failedRequest(p, e) };
      }
      if (!res.ok) return { ok: false, text: "", error: await refused(res) };
      notedNoEffort = true;
    } else {
      return { ok: false, text: "", error: formatRefusal(res.status, raw) };
    }
  }
  const notePrefix = notedNoEffort ? `${NO_EFFORT_NOTE}\n` : "";

  // A 200 JSON body instead of SSE: an error object (rate limits, upstream
  // failures) or a provider that ignored stream:true.
  if (res.headers.get("content-type")?.includes("application/json")) {
    const data = (await res.json().catch(() => null)) as any;
    const content = data?.choices?.[0]?.message?.content;
    const usage = addUsage(undefined, data?.usage);
    if (typeof content === "string" && content) {
      const out = `${notePrefix}${content}`;
      p.onData(out);
      return { ok: true, text: out, ...(usage ? { usage } : {}) };
    }
    return { ok: false, text: "", error: providerError(data) };
  }

  // SSE: frames are "data: <json>\n\n"; a frame can split across reads, so
  // buffer and only consume up to the last complete delimiter.
  let text = notePrefix;
  if (notePrefix) p.onData(notePrefix);
  let usage: HttpTurnResult["usage"];
  let buf = "";
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  const end = (ok: boolean, error?: string): HttpTurnResult =>
    ({ ok, text, ...(error ? { error } : {}), ...(usage ? { usage } : {}) });
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i: number;
      while ((i = buf.indexOf("\n\n")) !== -1) {
        const frame = buf.slice(0, i);
        buf = buf.slice(i + 2);
        for (const line of frame.split("\n")) {
          if (!line.startsWith("data: ")) continue;
          const data = line.slice(6);
          if (data === "[DONE]") {
            if (text === notePrefix) { text += EMPTY_STREAM_REPLY; p.onData(EMPTY_STREAM_REPLY); }
            return end(true);
          }
          try {
            const json = JSON.parse(data);
            usage = addUsage(usage, json?.usage);
            const delta = json?.choices?.[0]?.delta?.content;
            if (typeof delta === "string" && delta) { text += delta; p.onData(delta); }
          } catch {} // comment/keepalive frames are not JSON; skip
        }
      }
    }
  } catch (e) {
    return end(false, p.signal?.aborted ? undefined : `stream broke: ${(e as Error).message}`);
  }
  // Stream ended without [DONE]: partial answer, marked failed so it is not
  // mistaken for a complete reply.
  return end(false, "stream ended before completion");
}

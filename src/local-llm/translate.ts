import { randomUUID } from "node:crypto";
import { closeUnbalancedJsonSuffix, repairJsonObject, rescueToolCalls } from "./guardrails.js";

export type AnthropicContentBlock =
  | { type: "text"; text: string }
  | { type: "thinking"; thinking: string }
  | { type: "tool_use"; id: string; name: string; input: unknown }
  | { type: "tool_result"; tool_use_id: string; content?: string | Array<{ type: string; text?: string }>; is_error?: boolean }
  | { type: "image"; [key: string]: unknown }
  | { type: string; [key: string]: unknown };

export type AnthropicMessage = {
  role: "user" | "assistant";
  content: string | AnthropicContentBlock[];
};

export type AnthropicTool = {
  name: string;
  description?: string;
  input_schema?: unknown;
};

export type AnthropicRequest = {
  model?: string;
  system?: string | Array<{ type: string; text?: string }>;
  messages: AnthropicMessage[];
  tools?: AnthropicTool[];
  tool_choice?: { type: "auto" | "any" | "none" | "tool"; name?: string };
  max_tokens?: number;
  temperature?: number;
  top_p?: number;
  stop_sequences?: string[];
  stream?: boolean;
};

export type OpenAIMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string }
  | { role: "tool"; tool_call_id: string; content: string }
  | {
      role: "assistant";
      content: string | null;
      reasoning_content?: string;
      tool_calls?: Array<{
        id: string;
        type: "function";
        function: { name: string; arguments: string };
      }>;
    };

export type OpenAIChunk = {
  choices?: Array<{
    delta?: {
      content?: string | null;
      reasoning_content?: string | null;
      tool_calls?: Array<{
        index?: number;
        id?: string;
        function?: { name?: string; arguments?: string };
      }>;
    };
    finish_reason?: string | null;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
  };
};

export type AnthropicSSEEvent = {
  type: string;
  [key: string]: unknown;
};

function extractTextBlocks(content: string | Array<{ type: string; text?: string }> | undefined): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b) => b.type === "text" && typeof b.text === "string")
    .map((b) => b.text as string)
    .join("\n");
}

export const DEFAULT_MAX_TURN_TOKENS = 8192;
export const LOOP_CHECK_EVERY = 50;

export function clampMaxTokens(requested: number | undefined, cap: number | undefined): number | undefined {
  if (cap === undefined) return requested;
  if (requested === undefined) return cap;
  return Math.min(requested, cap);
}

export function findRepeat(text: string, span = 200, times = 3): boolean {
  if (text.length < span * times) return false;
  const tail = text.slice(-span);
  let count = 0;
  let pos = 0;
  while ((pos = text.indexOf(tail, pos)) !== -1) {
    count++;
    if (count >= times) return true;
    pos += tail.length;
  }
  return false;
}

export function toOpenAI(
  req: AnthropicRequest,
  model: string,
  opts?: { maxTokens?: number; reasoningBudgetTokens?: number },
): Record<string, unknown> {
  const messages: OpenAIMessage[] = [];

  if (req.system !== undefined) {
    const sysText = extractTextBlocks(req.system);
    if (sysText) {
      messages.push({ role: "system", content: sysText });
    }
  }

  for (const msg of req.messages ?? []) {
    if (msg.role === "user") {
      if (typeof msg.content === "string") {
        messages.push({ role: "user", content: msg.content });
        continue;
      }
      const toolMsgs: OpenAIMessage[] = [];
      const texts: string[] = [];
      for (const block of msg.content) {
        if (block.type === "tool_result") {
          const raw = extractTextBlocks(block.content as string | Array<{ type: string; text?: string }> | undefined);
          const content = block.is_error ? `[error] ${raw}` : raw;
          toolMsgs.push({
            role: "tool",
            tool_call_id: String(block.tool_use_id ?? ""),
            content,
          });
        } else if (block.type === "text" && typeof block.text === "string") {
          texts.push(block.text);
        }
        // ponytail: no vision (image blocks dropped)
      }
      messages.push(...toolMsgs);
      if (texts.length > 0) {
        messages.push({ role: "user", content: texts.join("\n") });
      }
    } else if (msg.role === "assistant") {
      if (typeof msg.content === "string") {
        messages.push({ role: "assistant", content: msg.content });
        continue;
      }
      const texts: string[] = [];
      const thinking: string[] = [];
      const toolCalls: Array<{
        id: string;
        type: "function";
        function: { name: string; arguments: string };
      }> = [];

      for (const block of msg.content) {
        if (block.type === "text" && typeof block.text === "string") {
          texts.push(block.text);
        } else if (block.type === "thinking" && typeof block.thinking === "string") {
          thinking.push(block.thinking);
        } else if (block.type === "tool_use") {
          toolCalls.push({
            id: String(block.id ?? ""),
            type: "function",
            function: {
              name: String(block.name ?? ""),
              arguments: JSON.stringify(block.input ?? {}),
            },
          });
        }
        // ponytail: no vision (image blocks dropped)
      }

      const text = texts.join("");
      const out: Extract<OpenAIMessage, { role: "assistant" }> = {
        role: "assistant",
        content: text || (toolCalls.length > 0 ? null : ""),
      };
      if (thinking.length > 0) {
        out.reasoning_content = thinking.join("");
      }
      if (toolCalls.length > 0) {
        out.tool_calls = toolCalls;
      }
      messages.push(out);
    }
  }

  const body: Record<string, unknown> = {
    model,
    stream: true,
    stream_options: { include_usage: true },
    messages,
  };

  if (req.tools && req.tools.length > 0) {
    body.tools = req.tools.map((t) => ({
      type: "function",
      function: {
        name: t.name,
        ...(t.description !== undefined ? { description: t.description } : {}),
        parameters: t.input_schema ?? {},
      },
    }));
  }

  if (req.tool_choice) {
    if (req.tool_choice.type === "auto") body.tool_choice = "auto";
    else if (req.tool_choice.type === "any") body.tool_choice = "required";
    else if (req.tool_choice.type === "none") body.tool_choice = "none";
    else if (req.tool_choice.type === "tool" && req.tool_choice.name) {
      body.tool_choice = { type: "function", function: { name: req.tool_choice.name } };
    }
  }

  const maxTokens = clampMaxTokens(req.max_tokens, opts?.maxTokens);
  if (maxTokens !== undefined) body.max_tokens = maxTokens;
  // Claude Code sends none. Model servers then take 0.8, which is for conversation: workers wrote wrong file names with it.
  body.temperature = req.temperature ?? 0.2;
  if (req.top_p !== undefined) body.top_p = req.top_p;
  if (req.stop_sequences && req.stop_sequences.length > 0) body.stop = req.stop_sequences;
  if (opts?.reasoningBudgetTokens !== undefined) body.reasoning_budget_tokens = opts.reasoningBudgetTokens;

  return body;
}

export async function* parseOpenAIStream(body: ReadableStream<Uint8Array>): AsyncGenerator<OpenAIChunk> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const rawLine of lines) {
        const line = rawLine.replace(/\r$/, "").trim();
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (!data) continue;
        if (data === "[DONE]") return;
        yield JSON.parse(data) as OpenAIChunk;
      }
    }
    const tail = (buffer + decoder.decode()).replace(/\r$/, "").trim();
    if (tail.startsWith("data:")) {
      const data = tail.slice(5).trim();
      if (data && data !== "[DONE]") {
        yield JSON.parse(data) as OpenAIChunk;
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

type ToolAccumulator = {
  id: string;
  name: string;
  arguments: string;
  blockIndex: number;
};

export class StreamAssembler {
  readonly id: string;
  readonly model: string;
  private nextIndex = 0;
  private currentBlock: { type: "thinking" | "text" | "tool_use"; index: number; toolIndex?: number } | null = null;
  private thinkingText = "";
  private textContent = "";
  private toolCalls = new Map<number, ToolAccumulator>();
  private toolIdCounter = 0;
  private finishReason: string | null = null;
  private cutFlag = false;
  private usage = { input_tokens: 0, output_tokens: 0 };
  private availableTools: string[];
  private rescued: string[] = [];

  get thinking(): string {
    return this.thinkingText;
  }

  get reply(): string {
    return this.textContent;
  }

  get rescuedToolNames(): string[] {
    return this.rescued;
  }

  constructor(model: string, opts?: { availableTools?: string[] }) {
    this.id = `msg_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
    this.model = model;
    this.availableTools = opts?.availableTools ?? [];
  }

  start(): AnthropicSSEEvent {
    return {
      type: "message_start",
      message: {
        id: this.id,
        type: "message",
        role: "assistant",
        model: this.model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    };
  }

  closeOpenBlock(): AnthropicSSEEvent[] {
    const out: AnthropicSSEEvent[] = [];
    this.closeCurrentInto(out);
    return out;
  }

  private closeCurrentInto(out: AnthropicSSEEvent[]): void {
    if (!this.currentBlock) return;
    if (this.currentBlock.type === "tool_use" && this.currentBlock.toolIndex !== undefined) {
      const tc = this.toolCalls.get(this.currentBlock.toolIndex);
      if (tc && tc.arguments === "") {
        tc.arguments = "{}";
        out.push({
          type: "content_block_delta",
          index: this.currentBlock.index,
          delta: { type: "input_json_delta", partial_json: "{}" },
        });
      } else if (tc && tc.arguments) {
        const suffix = closeUnbalancedJsonSuffix(tc.arguments);
        if (suffix) {
          tc.arguments += suffix;
          out.push({
            type: "content_block_delta",
            index: this.currentBlock.index,
            delta: { type: "input_json_delta", partial_json: suffix },
          });
        }
      }
    }
    out.push({ type: "content_block_stop", index: this.currentBlock.index });
    this.currentBlock = null;
  }

  push(chunk: OpenAIChunk): AnthropicSSEEvent[] {
    const out: AnthropicSSEEvent[] = [];

    if (chunk.usage) {
      if (typeof chunk.usage.prompt_tokens === "number") {
        this.usage.input_tokens = chunk.usage.prompt_tokens;
      }
      if (typeof chunk.usage.completion_tokens === "number") {
        this.usage.output_tokens = chunk.usage.completion_tokens;
      }
    }

    const choice = chunk.choices?.[0];
    if (!choice) return out;

    if (choice.finish_reason) {
      this.finishReason = choice.finish_reason;
    }

    const delta = choice.delta;
    if (!delta) return out;

    if (typeof delta.reasoning_content === "string" && delta.reasoning_content.length > 0) {
      if (this.currentBlock?.type !== "thinking") {
        this.closeCurrentInto(out);
        const index = this.nextIndex++;
        this.currentBlock = { type: "thinking", index };
        out.push({
          type: "content_block_start",
          index,
          content_block: { type: "thinking", thinking: "" },
        });
      }
      this.thinkingText += delta.reasoning_content;
      out.push({
        type: "content_block_delta",
        index: this.currentBlock.index,
        delta: { type: "thinking_delta", thinking: delta.reasoning_content },
      });
    }

    if (typeof delta.content === "string" && delta.content.length > 0) {
      if (this.currentBlock?.type !== "text") {
        this.closeCurrentInto(out);
        const index = this.nextIndex++;
        this.currentBlock = { type: "text", index };
        out.push({
          type: "content_block_start",
          index,
          content_block: { type: "text", text: "" },
        });
      }
      this.textContent += delta.content;
      out.push({
        type: "content_block_delta",
        index: this.currentBlock.index,
        delta: { type: "text_delta", text: delta.content },
      });
    }

    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const tcIdx = tc.index ?? 0;
        let entry = this.toolCalls.get(tcIdx);
        if (!entry) {
          this.closeCurrentInto(out);
          const index = this.nextIndex++;
          const id = tc.id || `toolu_${++this.toolIdCounter}`;
          const name = tc.function?.name ?? "";
          entry = { id, name, arguments: "", blockIndex: index };
          this.toolCalls.set(tcIdx, entry);
          this.currentBlock = { type: "tool_use", index, toolIndex: tcIdx };
          out.push({
            type: "content_block_start",
            index,
            content_block: { type: "tool_use", id, name, input: {} },
          });
        } else {
          if (tc.id && entry.id.startsWith("toolu_") && !tc.id.startsWith("toolu_")) {
            entry.id = tc.id;
          }
          if (tc.function?.name && !entry.name) {
            entry.name = tc.function.name;
          }
        }

        if (typeof tc.function?.arguments === "string" && tc.function.arguments.length > 0) {
          entry.arguments += tc.function.arguments;
          out.push({
            type: "content_block_delta",
            index: entry.blockIndex,
            delta: { type: "input_json_delta", partial_json: tc.function.arguments },
          });
        }
      }
    }

    return out;
  }

  private computeStopReason(): "tool_use" | "max_tokens" | "end_turn" {
    if (this.cutFlag) return "end_turn";
    if (this.finishReason === "tool_calls") return "tool_use";
    if (this.toolCalls.size > 0 && (this.finishReason === "stop" || !this.finishReason)) return "tool_use";
    if (this.finishReason === "length") return "max_tokens";
    return "end_turn";
  }

  cut(): AnthropicSSEEvent[] {
    this.cutFlag = true;
    const out: AnthropicSSEEvent[] = [];
    if (this.currentBlock) {
      if (this.currentBlock.type === "tool_use" && this.currentBlock.toolIndex !== undefined) {
        this.toolCalls.delete(this.currentBlock.toolIndex);
        this.currentBlock = null;
      } else {
        out.push({ type: "content_block_stop", index: this.currentBlock.index });
        this.currentBlock = null;
      }
    }
    return out;
  }

  private rescueInto(out?: AnthropicSSEEvent[]): void {
    if (this.cutFlag || this.toolCalls.size > 0 || this.availableTools.length === 0 || !this.textContent) return;
    const calls = rescueToolCalls(this.textContent, this.availableTools);
    if (calls.length === 0) return;
    for (const call of calls) {
      const index = this.nextIndex++;
      const id = `toolu_${++this.toolIdCounter}`;
      const argsJson = JSON.stringify(call.input);
      this.toolCalls.set(this.toolCalls.size, { id, name: call.name, arguments: argsJson, blockIndex: index });
      this.rescued.push(call.name);
      if (out) {
        out.push({
          type: "content_block_start",
          index,
          content_block: { type: "tool_use", id, name: call.name, input: {} },
        });
        out.push({
          type: "content_block_delta",
          index,
          delta: { type: "input_json_delta", partial_json: argsJson },
        });
        out.push({ type: "content_block_stop", index });
      }
    }
  }

  finish(): AnthropicSSEEvent[] {
    const out: AnthropicSSEEvent[] = [];
    this.closeCurrentInto(out);
    this.rescueInto(out);
    out.push({
      type: "message_delta",
      delta: { stop_reason: this.computeStopReason(), stop_sequence: null },
      usage: { ...this.usage },
    });
    out.push({ type: "message_stop" });
    return out;
  }

  toMessage(): Record<string, unknown> {
    this.rescueInto();
    const content: Array<Record<string, unknown>> = [];
    if (this.thinkingText.length > 0) {
      content.push({ type: "thinking", thinking: this.thinkingText });
    }
    if (this.textContent.length > 0 || (this.thinkingText.length === 0 && this.toolCalls.size === 0)) {
      content.push({ type: "text", text: this.textContent });
    }
    for (const tc of this.toolCalls.values()) {
      const input = tc.arguments ? (repairJsonObject(tc.arguments) ?? {}) : {};
      content.push({ type: "tool_use", id: tc.id, name: tc.name, input });
    }
    return {
      id: this.id,
      type: "message",
      role: "assistant",
      model: this.model,
      content,
      stop_reason: this.computeStopReason(),
      stop_sequence: null,
      usage: { ...this.usage },
    };
  }
}

export class LoopWatch {
  private chunks = 0;

  check(asm: StreamAssembler, chunk: OpenAIChunk): "thinking" | "reply" | null {
    this.chunks++;
    const hasToolCall = Boolean(chunk.choices?.[0]?.delta?.tool_calls?.length);
    if (!hasToolCall && this.chunks % LOOP_CHECK_EVERY !== 0) return null;
    if (findRepeat(asm.thinking)) return "thinking";
    if (findRepeat(asm.reply)) return "reply";
    return null;
  }
}

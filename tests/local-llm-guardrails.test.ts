import { describe, expect, it } from "vitest";
import { closeUnbalancedJsonSuffix, repairJsonObject, rescueToolCalls } from "../src/local-llm/guardrails.js";
import { StreamAssembler } from "../src/local-llm/translate.js";

const TOOLS = ["Read", "Edit", "Bash", "Grep"];

describe("local-llm guardrails: rescueToolCalls", () => {
  it("rescues Qwen XML function calls with parameters", () => {
    const text =
      "<tool_call>\n<function=Read>\n<parameter=file_path>\nsrc/app.ts\n</parameter>\n<parameter=limit>\n50\n</parameter>\n</function>\n</tool_call>";
    const calls = rescueToolCalls(text, TOOLS);
    expect(calls).toEqual([{ name: "Read", input: { file_path: "src/app.ts", limit: 50 } }]);
  });

  it("rescues multiple Qwen XML calls and preserves multiline string parameters", () => {
    const text =
      "<function=Edit><parameter=file_path>a.ts</parameter><parameter=old_string>\nline1\nline2\n</parameter></function>\n" +
      "<function=Bash><parameter=command>npm test</parameter></function>";
    const calls = rescueToolCalls(text, TOOLS);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual({ name: "Edit", input: { file_path: "a.ts", old_string: "line1\nline2" } });
    expect(calls[1]).toEqual({ name: "Bash", input: { command: "npm test" } });
  });

  it("rescues fenced OpenAI-style JSON tool call", () => {
    const text = 'I will read the file.\n```json\n{"name": "Read", "arguments": {"file_path": "src/index.ts"}}\n```';
    const calls = rescueToolCalls(text, TOOLS);
    expect(calls).toEqual([{ name: "Read", input: { file_path: "src/index.ts" } }]);
  });

  it("rescues Forge-style JSON tool call with trailing comma", () => {
    const text = '{"tool": "Bash", "args": {"command": "git status",}}';
    const calls = rescueToolCalls(text, TOOLS);
    expect(calls).toEqual([{ name: "Bash", input: { command: "git status" } }]);
  });

  it("rescues Mistral bracket tool call with nested braces in string", () => {
    const text = '[TOOL_CALLS]Edit{"file_path":"a.ts","old_string":"if (x) { return 1; }"}';
    const calls = rescueToolCalls(text, TOOLS);
    expect(calls).toEqual([{ name: "Edit", input: { file_path: "a.ts", old_string: "if (x) { return 1; }" } }]);
  });

  it("maps tool names case-insensitively back to canonical tool name and ignores unknown tools", () => {
    const text = '{"name": "read", "arguments": {"file_path": "x.ts"}} {"name": "Hallucinated", "arguments": {}}';
    const calls = rescueToolCalls(text, TOOLS);
    expect(calls).toEqual([{ name: "Read", input: { file_path: "x.ts" } }]);
  });

  it("ignores tool-like syntax inside <think> tags and plain prose", () => {
    const text = '<think>Maybe call {"name":"Read","arguments":{"file_path":"x.ts"}}</think>\nAll done, tests pass.';
    expect(rescueToolCalls(text, TOOLS)).toEqual([]);
  });
});

describe("local-llm guardrails: JSON repair", () => {
  it("repairs trailing commas and missing closing brace", () => {
    expect(repairJsonObject('{"a": 1, "b": "hi",}')).toEqual({ a: 1, b: "hi" });
    expect(repairJsonObject('{"a": 1, "b": {"c": 2}')).toEqual({ a: 1, b: { c: 2 } });
    expect(closeUnbalancedJsonSuffix('{"file_path": "a.ts"')).toBe("}");
    expect(closeUnbalancedJsonSuffix('{"file_path": "a.ts"}')).toBe("");
  });
});

describe("StreamAssembler integration with guardrails", () => {
  it("rescues plain-text tool call on finish() in streaming mode and sets stop_reason to tool_use", () => {
    const asm = new StreamAssembler("omnicoder-2-9b", { availableTools: TOOLS });
    asm.start();
    asm.push({ choices: [{ delta: { content: '<function=Read><parameter=file_path>a.ts</parameter></function>' }, finish_reason: "stop" }] });
    const events = asm.finish();
    const startEv = events.find((e) => e.type === "content_block_start" && (e.content_block as { type?: string })?.type === "tool_use");
    expect(startEv).toBeDefined();
    expect((startEv!.content_block as { name: string }).name).toBe("Read");
    const deltaEv = events.find((e) => e.type === "message_delta");
    expect((deltaEv!.delta as { stop_reason: string }).stop_reason).toBe("tool_use");
    expect(asm.rescuedToolNames).toEqual(["Read"]);
  });

  it("repairs truncated closing brace on native streaming tool_use", () => {
    const asm = new StreamAssembler("omnicoder-2-9b", { availableTools: TOOLS });
    asm.start();
    asm.push({
      choices: [{
        delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "Read", arguments: '{"file_path":"a.ts"' } }] },
        finish_reason: "tool_calls",
      }],
    });
    const events = asm.finish();
    const repairDelta = events.find(
      (e) => e.type === "content_block_delta" && (e.delta as { partial_json?: string })?.partial_json === "}",
    );
    expect(repairDelta).toBeDefined();
    const msg = asm.toMessage() as { content: Array<{ type: string; input?: unknown }> };
    const tu = msg.content.find((b) => b.type === "tool_use");
    expect(tu?.input).toEqual({ file_path: "a.ts" });
  });
});

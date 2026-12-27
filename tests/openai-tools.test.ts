import { describe, it, expect, vi } from "vitest";
import { z } from "zod";
import { toOpenAiTools, toHttpTools } from "../src/chat/openai-tools.js";
import { buildChatTools } from "../src/chat/tools.js";
import * as knowledge from "../src/services/knowledge.js";

const fakeActor: any = { id: "a1", name: "tester", role: "admin", kind: "human" };

describe("toOpenAiTools", () => {
  it("converts every real chat tool without throwing", () => {
    const tools = buildChatTools(fakeActor, []);
    const schemas = toOpenAiTools(tools);
    expect(schemas.length).toBe(tools.length);
    for (const s of schemas) {
      expect(s.parameters.type).toBe("object");
    }
  });

  it("marks required vs optional string/number params correctly", () => {
    const tools = buildChatTools(fakeActor, []);
    const knowledge = toOpenAiTools(tools).find((s) => s.name === "knowledge_search")!;
    expect(knowledge.parameters.properties.query).toEqual({ type: "string" });
    expect(knowledge.parameters.required).toEqual(["query"]);

    const board = toOpenAiTools(tools).find((s) => s.name === "board_tickets")!;
    expect(board.parameters.properties.status).toEqual({ type: "string", enum: ["open", "in_progress", "closed", "planned", "review"] });
    expect(board.parameters.required).toEqual([]);

    const tabs = toOpenAiTools(tools).find((s) => s.name === "browser_tabs")!;
    expect(tabs.parameters.properties.switchTo).toEqual({ type: "integer", minimum: 0 });
    expect(tabs.parameters.required).toEqual([]);
  });

  it("plain z.number() gets no spurious minimum", () => {
    const [t] = toOpenAiTools([{ name: "t", description: "d", inputSchema: { n: z.number() } } as any]);
    expect(t.parameters.properties.n).toEqual({ type: "number" });
  });

  it("browser_act has an array-typed steps param and it is required", () => {
    const tools = buildChatTools(fakeActor, []);
    const act = toOpenAiTools(tools).find((s) => s.name === "browser_act")!;
    expect((act.parameters.properties.steps as any).type).toBe("array");
    expect(act.parameters.required).toContain("steps");
  });

  it("save_decision has domain optional, text and rationale required", () => {
    const tools = buildChatTools(fakeActor, []);
    const dec = toOpenAiTools(tools).find((s) => s.name === "save_decision")!;
    expect(dec.parameters.required).toEqual(expect.arrayContaining(["text", "rationale"]));
    expect(dec.parameters.required).not.toContain("domain");
  });
});

describe("toHttpTools", () => {
  it("rejects a wrong-typed argument before the handler is called", async () => {
    const handler = vi.fn(async () => ({ content: [{ type: "text" as const, text: "ok" }] }));
    const fakeTool = { name: "t", description: "d", inputSchema: { n: z.number() }, handler } as any;
    const [http] = toHttpTools([fakeTool]);

    const result = await http.run({ n: "not a number" });

    expect(result).toMatch(/^invalid arguments/);
    expect(handler).not.toHaveBeenCalled();
  });
});

describe("knowledge_search", () => {
  it("writes exact in place of the score of an exact-word hit", async () => {
    const hit = { content: "c", sourceKind: "vault", sourceRef: "a.md", score: 0, citation: "a.md", createdAt: "2026-08-20T00:00:00.000Z" };
    const spy = vi.spyOn(knowledge, "searchKnowledge").mockResolvedValueOnce([{ ...hit, exact: true }, hit]);
    try {
      const tool: any = buildChatTools(fakeActor, []).find((t) => t.name === "knowledge_search");
      const res = await tool.handler({ query: "x" }, {});
      expect(res.content[0].text).toContain("- [a.md] (exact) c\n- [a.md] (0.00) c");
    } finally {
      spy.mockRestore();
    }
  });
});

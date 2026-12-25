import { describe, it, expect, vi } from "vitest";

// The transcript's toolCalls row AND the text handed back to the model must
// both carry a browser refusal - a mutant that records "refused" but tells
// the model "ok" makes the agent hallucinate success.
vi.mock("../src/browser/channel.js", () => ({
  exists: vi.fn(() => true),
  list: vi.fn(() => []),
  submitBatch: vi.fn(async () => ({
    results: [{ ok: false, error: "verb not enabled until grants land" }],
    snapshot: { instanceId: "i1", origin: "", identity: null, nodes: [] },
  })),
}));

vi.mock("../src/browser/grants.js", async (orig) => ({
  ...(await (orig() as Promise<object>)),
  hasActGrant: vi.fn(async () => true),
}));

import { buildChatTools, type ToolCall } from "../src/chat/tools.js";

describe("chat browser tools", () => {
  it("a refusal reaches both the tool-call summary and the model-facing text", async () => {
    const calls: ToolCall[] = [];
    const tools = buildChatTools({ id: "a1", name: "t", kind: "human", role: "admin" } as any, calls);
    const snap = tools.find((t: any) => t.name === "browser_snapshot") as any;
    const res = await snap.handler({ instanceId: "i1" }, {});
    const text = res.content[0].text as string;
    expect(text).toContain("verb not enabled until grants land");
    expect(calls.some((c) => c.summary.includes("refused"))).toBe(true);
  });
});

// The extension was linked and the agent still said it could not connect: the
// tools demanded an instanceId the model cannot discover. Omitting it must
// target the single live instance.
import { list as listMock, submitBatch as submitMock } from "../src/browser/channel.js";

describe("chat browser_wait", () => {
  it("enqueues a wait step through the read-only path", async () => {
    (listMock as any).mockReturnValue([{ instanceId: "i1", browserChannel: "chrome", profileId: "p", profileLabel: "Work", connectedAt: "" }]);
    (submitMock as any).mockClear();
    const tools = buildChatTools({ id: "a1", name: "t", kind: "human", role: "admin" } as any, []);
    const wait = tools.find((t: any) => t.name === "browser_wait") as any;
    await wait.handler({ instanceId: "i1", text: "Done" }, {});
    expect(submitMock).toHaveBeenCalledWith("i1", "i1", [{ verb: "wait", text: "Done" }]);
  });
});

describe("chat browser tools: instance auto-targeting", () => {
  it("omitted instanceId targets the single connected instance", async () => {
    (listMock as any).mockReturnValue([{ instanceId: "solo-1", browserChannel: "chrome", profileId: "p", profileLabel: "Work", connectedAt: "" }]);
    const calls: ToolCall[] = [];
    const tools = buildChatTools({ id: "a1", name: "t", kind: "human", role: "admin" } as any, calls);
    const snap = tools.find((t: any) => t.name === "browser_snapshot") as any;
    const res = await snap.handler({}, {});
    expect(res.content[0].text).toContain("verb not enabled until grants land");
    expect(calls.some((c) => c.summary === "refused: verb not enabled until grants land")).toBe(true);
  });

  it("no instances explains how to connect", async () => {
    (listMock as any).mockReturnValue([]);
    const calls: ToolCall[] = [];
    const tools = buildChatTools({ id: "a1", name: "t", kind: "human", role: "admin" } as any, calls);
    const snap = tools.find((t: any) => t.name === "browser_snapshot") as any;
    const res = await snap.handler({}, {});
    expect(res.content[0].text).toContain("press Connect");
  });
});

describe("chat browser snapshot text", () => {
  it("browser_snapshot returns snapshotText format", async () => {
    (listMock as any).mockReturnValue([{ instanceId: "i1", browserChannel: "chrome", profileId: "p", profileLabel: "Work", connectedAt: "" }]);
    (submitMock as any).mockResolvedValueOnce({
      results: [{ ok: true }],
      snapshot: {
        origin: "https://example.com",
        nodes: [{ ref: "ref9", role: "button", name: "Runtime", state: ["expanded"], anchor: "" }],
      },
    });
    const tools = buildChatTools({ id: "a1", name: "t", kind: "human", role: "admin" } as any, []);
    const snap = tools.find((t: any) => t.name === "browser_snapshot") as any;
    const res = await snap.handler({ instanceId: "i1" }, {});
    expect(res.content[0].text).toBe('<UNTRUSTED label="web">\npage https://example.com\nref9 button "Runtime" [expanded]\n</UNTRUSTED>');
  });

  it("browser_snapshot preserves a string step value unchanged", async () => {
    (listMock as any).mockReturnValue([{ instanceId: "i1", browserChannel: "chrome", profileId: "p", profileLabel: "Work", connectedAt: "" }]);
    (submitMock as any).mockResolvedValueOnce({
      results: [{ ok: true, value: "raw text" }],
      snapshot: { origin: "https://example.com", nodes: [] },
    });
    const tools = buildChatTools({ id: "a1", name: "t", kind: "human", role: "admin" } as any, []);
    const snap = tools.find((t: any) => t.name === "browser_snapshot") as any;
    const res = await snap.handler({ instanceId: "i1" }, {});
    expect(res.content[0].text).toBe('<UNTRUSTED label="web">\nraw text\n</UNTRUSTED>');
  });

  it("browser_act prefixes clicked <on> lines before snapshotText", async () => {
    (listMock as any).mockReturnValue([{ instanceId: "i1", browserChannel: "chrome", profileId: "p", profileLabel: "Work", connectedAt: "" }]);
    (submitMock as any).mockResolvedValueOnce({
      results: [{ ok: true, on: 'button "Run"' }],
      snapshot: { origin: "https://example.com", nodes: [{ ref: "ref1", role: "button", name: "Done" }] },
    });
    const tools = buildChatTools({ id: "a1", name: "t", kind: "human", role: "admin" } as any, []);
    const act = tools.find((t: any) => t.name === "browser_act") as any;
    const res = await act.handler({ instanceId: "i1", targetOrigin: "https://example.com", steps: [{ verb: "click", ref: "ref1" }] }, {});
    expect(res.content[0].text).toBe('<UNTRUSTED label="web">\nclicked button "Run"\npage https://example.com\nref1 button "Done"\n</UNTRUSTED>');
  });
});

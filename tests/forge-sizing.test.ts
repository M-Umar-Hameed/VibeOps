import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { isSlmWorker, heuristicSizing, evaluateTaskSizing, atomicDirective, getSizingEndpointStatus, resetSizingEndpointStatus } from "../src/forge/sizing.js";

describe("isSlmWorker", () => {
  it("identifies known SLM agents and model names", () => {
    expect(isSlmWorker("deepseek", "deepseek-9b")).toBe(true);
    expect(isSlmWorker("qwen", "qwen3.6-35b-a3b")).toBe(true);
    expect(isSlmWorker("qwen", "laguna-xs-2.1")).toBe(true);
    expect(isSlmWorker("custom", "llama-3-8b-instruct")).toBe(true);
    expect(isSlmWorker("ollama", "mistral-7b")).toBe(true);
    expect(isSlmWorker("local", "qwen-14b")).toBe(true);
  });

  it("identifies frontier models as non-SLM", () => {
    expect(isSlmWorker("agy", "gemini-3.8-flash-high")).toBe(false);
    expect(isSlmWorker("claude", "Opus")).toBe(false);
    expect(isSlmWorker("claude", "Sonnet")).toBe(false);
    expect(isSlmWorker("codex", "gpt-5.6-sol")).toBe(false);
    expect(isSlmWorker("argon", "gemini-4-argon")).toBe(false);
  });

  it("uses local flag on relay agents and strips composite suffixes", () => {
    const agents = {
      mine: { cmd: ["x"], roles: ["work"], local: true },
      hosted: { cmd: ["y"], roles: ["work"] },
      deepseek: { cmd: ["z"], roles: ["work"], local: false },
    };
    expect(isSlmWorker("mine", "my-model", agents)).toBe(true);
    expect(isSlmWorker("mine:my-model", "my-model", agents)).toBe(true);
    expect(isSlmWorker("hosted", "my-model", agents)).toBe(false);
    expect(isSlmWorker("deepseek", "anything", agents)).toBe(false);
    expect(isSlmWorker("custom", "llama-3-8b-instruct", agents)).toBe(true);
    expect(isSlmWorker("deepseek", "anything")).toBe(true);
  });
});

describe("heuristicSizing", () => {
  it("sizes single-file focused tickets as atomic", () => {
    const res = heuristicSizing({
      title: "Fix instant scroll in execute.js",
      body: "Change prepareTrusted to call scrollIntoView with instant behavior in extension/execute.js.",
    });
    expect(res.isTooBig).toBe(false);
    expect(res.reason).toContain("bounded");
  });

  it("sizes tickets touching > 2 distinct files as too big", () => {
    const res = heuristicSizing({
      title: "Browser agent fixes",
      body: "Fix scroll in extension/execute.js, dedupe in extension/worker.js, and drain in src/api/shutdown.ts.",
    });
    expect(res.isTooBig).toBe(true);
    expect(res.reason).toContain("distinct files");
  });

  it("sizes tickets with >= 3 numbered tasks as too big", () => {
    const res = heuristicSizing({
      title: "Multiple bug fixes",
      body: "1. Fix click\n2. Fix typing\n3. Add new tests\n4. Update docs",
    });
    expect(res.isTooBig).toBe(true);
    expect(res.reason).toContain("separate tasks");
  });
});

describe("atomicDirective", () => {
  it("returns empty string when task is not too big", () => {
    expect(atomicDirective({ isTooBig: false, reason: "ok" })).toBe("");
  });

  it("returns atomic SLM directive when task is too big", () => {
    const directive = atomicDirective({ isTooBig: true, reason: "touches 3 files" });
    expect(directive).toContain("ATOMIC SLM WORKER DIRECTIVE");
    expect(directive).toContain("touches 3 files");
    expect(directive).toContain("ONE source file");
  });
});

describe("evaluateTaskSizing", () => {
  it("skips LFM and returns false when worker is a frontier model", async () => {
    const res = await evaluateTaskSizing(
      { title: "Big refactor across many files", body: "a.ts, b.ts, c.ts, d.ts" },
      null,
      "claude",
      "Opus",
    );
    expect(res.isTooBig).toBe(false);
    expect(res.reason).toContain("Frontier model");
  });

  it("falls back to heuristic sizing on endpoint network error", async () => {
    const originalEndpoint = process.env.VIBEOPS_SIZING_ENDPOINT;
    process.env.VIBEOPS_SIZING_ENDPOINT = "http://127.0.0.1:59999/unreachable";
    try {
      const res = await evaluateTaskSizing(
        { title: "Fix scroll in execute.js", body: "Single file fix in execute.js" },
        null,
        "deepseek",
        "deepseek-9b",
      );
      expect(res.isTooBig).toBe(false);
    } finally {
      if (originalEndpoint) process.env.VIBEOPS_SIZING_ENDPOINT = originalEndpoint;
      else delete process.env.VIBEOPS_SIZING_ENDPOINT;
    }
  });

  it("reaches endpoint for local: true agent and short-circuits for hosted agent", async () => {
    const agents = {
      mine: { cmd: ["x"], roles: ["work"], local: true },
      hosted: { cmd: ["y"], roles: ["work"] },
    };
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({ choices: [{ message: { content: '{"isTooBig":false,"reason":"ok"}' } }] }), { status: 200 }),
    );
    vi.stubEnv("VIBEOPS_SIZING_ENDPOINT", "");
    expect((await evaluateTaskSizing({ title: "Fix a.ts" }, null, "mine:my-model", "my-model", agents)).isTooBig).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled(); // no helper set up: no call, no warning
    vi.stubEnv("VIBEOPS_SIZING_ENDPOINT", "http://127.0.0.1:59999/v1/chat/completions");
    const localRes = await evaluateTaskSizing({ title: "Fix a.ts" }, null, "mine:my-model", "my-model", agents);
    expect(localRes.isTooBig).toBe(false);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    const hostedRes = await evaluateTaskSizing({ title: "Fix a.ts" }, null, "hosted:my-model", "my-model", agents);
    expect(hostedRes.isTooBig).toBe(false);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    fetchSpy.mockRestore();
    vi.unstubAllEnvs();
  });
});

describe("evaluateTaskSizing endpoint status", () => {
  const prevEnv = process.env.VIBEOPS_SIZING_ENDPOINT;

  beforeEach(() => {
    resetSizingEndpointStatus();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (prevEnv === undefined) delete process.env.VIBEOPS_SIZING_ENDPOINT;
    else process.env.VIBEOPS_SIZING_ENDPOINT = prevEnv;
  });

  it("leaves outcome never-called for a frontier worker", async () => {
    await evaluateTaskSizing({ title: "T", body: "a.ts" }, null, "claude", "Opus");
    expect(getSizingEndpointStatus().outcome).toBe("never-called");
  });

  it("warns once across two failed fetches, marks unreachable, and returns heuristicSizing", async () => {
    process.env.VIBEOPS_SIZING_ENDPOINT = "http://127.0.0.1:59998/x";
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("ECONNREFUSED"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const ticket = { title: "Fix a.ts", body: "Single file fix in a.ts" };

    const r1 = await evaluateTaskSizing(ticket, null, "deepseek", "deepseek-9b");
    const r2 = await evaluateTaskSizing(ticket, null, "deepseek", "deepseek-9b");

    expect(r1).toEqual(heuristicSizing(ticket, null));
    expect(r2).toEqual(heuristicSizing(ticket, null));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain("VIBEOPS_SIZING_ENDPOINT");
    expect(getSizingEndpointStatus().outcome).toBe("unreachable");
  });

  it("marks unreachable and warns once on non-2xx response", async () => {
    process.env.VIBEOPS_SIZING_ENDPOINT = "http://127.0.0.1:59998/x";
    vi.spyOn(globalThis, "fetch").mockResolvedValue({ ok: false, status: 503 } as Response);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const res = await evaluateTaskSizing({ title: "Fix a.ts" }, null, "deepseek", "deepseek-9b");
    expect(res).toEqual(heuristicSizing({ title: "Fix a.ts" }, null));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(getSizingEndpointStatus().outcome).toBe("unreachable");
  });

  it("returns model decision and sets outcome ok on success", async () => {
    process.env.VIBEOPS_SIZING_ENDPOINT = "http://127.0.0.1:59998/x";
    vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      json: async () => ({ choices: [{ message: { content: '{"isTooBig":true,"reason":"multi-concern"}' } }] }),
    } as Response);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const res = await evaluateTaskSizing({ title: "Fix a.ts" }, null, "deepseek", "deepseek-9b");
    expect(res).toEqual({ isTooBig: true, reason: "multi-concern" });
    expect(getSizingEndpointStatus().outcome).toBe("ok");
    expect(warn).not.toHaveBeenCalled();
  });
});

import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { runAgentSdk } from "../src/relay/invoke-sdk.js";
import { query } from "@anthropic-ai/claude-agent-sdk";

vi.mock("@anthropic-ai/claude-agent-sdk", () => {
  return {
    query: vi.fn(),
  };
});

describe("forge SDK lane", () => {
  let workdir: string;
  beforeEach(() => {
    workdir = mkdtempSync(join(tmpdir(), "sdk-lane-"));
    process.env.CLAUDE_CODE_OAUTH_TOKEN = "test-token";
  });
  afterEach(() => {
    rmSync(workdir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
  });

  it("removes the throwaway home it made and never a lane's own", async () => {
    const seen: { home: string; existed: boolean }[] = [];
    (query as any).mockImplementation(async function* (args: any) {
      const home = args.options.env.VIBEOPS_HOME;
      seen.push({ home, existed: existsSync(home) });
      yield { type: "result", subtype: "success", is_error: false };
    });

    // The lane runs first: a wrong removal of its home has finished by the last line.
    await runAgentSdk({ type: "sdk", roles: ["work"], cmd: [], env: { VIBEOPS_HOME: "{workdir}" } }, "prompt", workdir);
    expect(seen[0].home).toBe(workdir);

    await runAgentSdk({ type: "sdk", roles: ["work"], cmd: [] }, "prompt", workdir);
    expect(seen[1].home).toContain("vibeops-worker-home-");
    expect(seen[1].existed).toBe(false); // a name only; the folder is made by what writes there
    await vi.waitFor(() => expect(existsSync(seen[1].home)).toBe(false), { timeout: 10_000 });
    expect(existsSync(workdir)).toBe(true);
  });

  it("yields telemetry correctly", async () => {
    (query as any).mockImplementation(async function* () {
      yield { type: "assistant", message: { content: [{ type: "text", text: "hello SDK" }] } };
      yield { type: "result", subtype: "success", is_error: false, usage: { input_tokens: 10, output_tokens: 20 }, total_cost_usd: 0.005 };
    });

    const res = await runAgentSdk({ type: "sdk", roles: ["work"], cmd: [] }, "prompt", workdir);
    expect(res.ok).toBe(true);
    expect(res.output).toContain("hello SDK");
    expect(res.usage).toEqual({ tokens: 30, cost: 5000 });
  });

  it("passes the picked model through to the SDK, and omits it when unset", async () => {
    const seen: any[] = [];
    (query as any).mockImplementation(async function* (args: any) {
      seen.push(args.options);
      yield { type: "result", subtype: "success", is_error: false };
    });
    const agent = { type: "sdk" as const, roles: ["work"], cmd: [] };

    await runAgentSdk(agent, "prompt", workdir, undefined, undefined, "opus");
    expect(seen[0].model).toBe("opus");

    await runAgentSdk(agent, "prompt", workdir);
    expect("model" in seen[1]).toBe(false);
  });

  it("stops via abort controller", async () => {
    let capturedAbort: AbortController | undefined;
    (query as any).mockImplementation(async function* (args: any) {
      capturedAbort = args.options.abortController;
      yield { type: "result", subtype: "success", is_error: false };
    });

    let doAbort: any;
    await runAgentSdk({ type: "sdk", roles: ["work"], cmd: [] }, "prompt", workdir, undefined, (abort) => {
      doAbort = abort;
    });

    expect(capturedAbort).toBeDefined();
    expect(capturedAbort!.signal.aborted).toBe(false);
    doAbort();
    expect(capturedAbort!.signal.aborted).toBe(true);
  });

  it("surfaces the error-result diagnosis and CLI version on error_during_execution + exit 1", async () => {
    (query as any).mockImplementation(async function* () {
      yield { type: "system", subtype: "init", claude_code_version: "1.2.3" };
      yield { type: "assistant", message: { content: [{ type: "text", text: "final report" }] } };
      yield {
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        errors: ["boom", "teardown"],
        permission_denials: [{ tool_name: "WebFetch", tool_use_id: "t1", tool_input: {} }],
        usage: { input_tokens: 1, output_tokens: 1 },
        total_cost_usd: 0.001,
      };
      throw new Error("Claude Code process exited with code 1");
    });

    const res = await runAgentSdk({ type: "sdk", roles: ["work"], cmd: [] }, "prompt", workdir);
    expect(res.ok).toBe(false);
    expect(res.output).toContain("final report");
    expect(res.output).toContain("[forge: sdk result error_during_execution is_error=true cli=1.2.3]");
    expect(res.output).toContain("[forge: sdk errors: boom; teardown]");
    expect(res.output).toContain("[forge: sdk permission_denials: WebFetch]");
    expect(res.output).toContain("[forge: sdk error: Claude Code process exited with code 1 cli=1.2.3]");
  });
});


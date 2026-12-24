import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { endsCollector, keepEnds } from "../src/relay/output.js";
import { runAgent } from "../src/relay/invoke.js";
import { runAgentSdk } from "../src/relay/invoke-sdk.js";
import { parseVerdict } from "../src/relay/prompts.js";

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({ query: vi.fn() }));

const CAP = 100_000;
const LONG = `START\n${"x".repeat(130_000)}\nVERDICT: PASS\n`;

describe("long agent output", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "relay-output-"));
    process.env.CLAUDE_CODE_OAUTH_TOKEN = "test-token";
  });
  afterAll(() => {
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  it("keeps the start and the end and says how much is missing", () => {
    expect(keepEnds("short", CAP)).toBe("short");
    expect(keepEnds("x".repeat(CAP), CAP)).toHaveLength(CAP);
    const cut = keepEnds(LONG, CAP);
    expect(cut.startsWith("START\n")).toBe(true);
    expect(cut).toContain(`[forge: ${LONG.length - CAP} characters left out]`);
    expect(parseVerdict(cut).pass).toBe(true);
  });

  it("does not keep more than twice the limit while 5 MB arrive", () => {
    const out = endsCollector(CAP);
    out.push("START\n");
    for (let i = 0; i < 1280; i++) {
      out.push("y".repeat(4096));
      expect(out.size).toBeLessThanOrEqual(2 * CAP);
    }
    out.push("\nVERDICT: PASS");
    expect(out.text.startsWith("START\n")).toBe(true);
    expect(out.text).toContain(`[forge: ${6 + 1280 * 4096 + 14 - CAP} characters left out]`);
    expect(parseVerdict(out.text).pass).toBe(true);
  });

  it("keeps the verdict of a CLI lane", async () => {
    const script = `process.stdout.write("START\\n" + "x".repeat(130000) + "\\nVERDICT: PASS\\n")`;
    const res = await runAgent({ cmd: [process.execPath, "-e", script, "{prompt}"], roles: ["review"] }, "p", dir);
    expect(res.output).toContain("characters left out");
    expect(res.output.length).toBeLessThan(CAP + 100);
    expect(parseVerdict(res.output).pass).toBe(true);
  });

  it("keeps the verdict of the SDK lane", async () => {
    (query as any).mockImplementation(async function* () {
      for (let i = 0; i < 40; i++) yield { type: "assistant", message: { content: [{ type: "text", text: "x".repeat(10_000) }] } };
      yield { type: "assistant", message: { content: [{ type: "text", text: "\nVERDICT: PASS" }] } };
      yield { type: "result", subtype: "success", is_error: false };
    });
    const res = await runAgentSdk({ type: "sdk", roles: ["review"], cmd: [] }, "p", dir);
    expect(res.output.length).toBeLessThan(CAP + 100);
    expect(parseVerdict(res.output).pass).toBe(true);
  });
});

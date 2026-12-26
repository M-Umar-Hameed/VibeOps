import { expect, test } from "vitest";
import { appendFileSync, mkdtempSync, mkdirSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAgents, readClaudeAccount, readCodexAccount } from "../src/system/agents.js";

function b64url(obj: object): string {
  return Buffer.from(JSON.stringify(obj)).toString("base64url");
}

test("reads claude + codex accounts and sums their tokens, never leaks secrets", async () => {
  const home = mkdtempSync(join(tmpdir(), "agents-"));

  // Claude account + two transcripts with usage
  writeFileSync(join(home, ".claude.json"), JSON.stringify({
    oauthAccount: { emailAddress: "me@example.com", seatTier: "max", displayName: "Me" },
  }));
  const proj = join(home, ".claude", "projects", "p1");
  mkdirSync(proj, { recursive: true });
  writeFileSync(join(proj, "s1.jsonl"),
    JSON.stringify({ type: "assistant", message: { usage: { input_tokens: 100, output_tokens: 20 } } }) + "\n" +
    JSON.stringify({ type: "assistant", message: { usage: { input_tokens: 50, output_tokens: 10 } } }));

  // Codex account (id_token with email) + rollout with cumulative token_count
  const idToken = `h.${b64url({ email: "codex@example.com" })}.s`;
  mkdirSync(join(home, ".codex", "sessions", "2026", "07", "13"), { recursive: true });
  writeFileSync(join(home, ".codex", "auth.json"), JSON.stringify({ auth_mode: "chatgpt", tokens: { id_token: idToken } }));
  writeFileSync(join(home, ".codex", "sessions", "2026", "07", "13", "r.jsonl"),
    JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 900, output_tokens: 77, total_tokens: 977 } } } }) + "\n" +
    JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 1200, output_tokens: 100, total_tokens: 1300 } } } }));

  const { agents } = await getAgents(30, home);
  const claude = agents.find((a) => a.agent === "claude")!;
  const codex = agents.find((a) => a.agent === "codex")!;

  expect(claude.connected).toBe(true);
  expect(claude.account).toBe("me@example.com");
  expect(claude.plan).toBe("max");
  expect(claude.tokens).toEqual({
    inputTokens: 150, outputTokens: 30, totalTokens: 180, sessions: 1,
    freshTokens: 180, cacheReadTokens: 0, today: 180,
  });

  expect(codex.connected).toBe(true);
  expect(codex.account).toBe("codex@example.com");
  expect(codex.tokens!.totalTokens).toBe(1300); // MAX cumulative, not summed

  // Secret hygiene: no token material anywhere in the response.
  const blob = JSON.stringify(agents);
  expect(blob).not.toContain(idToken);
  expect(blob).not.toMatch(/id_token|access_token|refresh_token|api_key/i);
});

test("missing auth files → connected:false, tokens null, never throws", async () => {
  const home = mkdtempSync(join(tmpdir(), "agents-empty-"));
  const { agents } = await getAgents(30, home);
  for (const a of agents) {
    // antigravity reads the real machine's %APPDATA%, not homeDir, so its
    // connected status is machine-dependent; only claude/codex are pinned here.
    if (a.agent === "antigravity") continue;
    expect(a.connected).toBe(false);
    expect(a.tokens).toEqual({ inputTokens: 0, outputTokens: 0, totalTokens: 0, sessions: 0, freshTokens: 0, cacheReadTokens: 0, today: 0 });
  }
});

test("token mtime window excludes old sessions", async () => {
  const home = mkdtempSync(join(tmpdir(), "agents-old-"));
  const proj = join(home, ".claude", "projects", "p");
  mkdirSync(proj, { recursive: true });
  const old = join(proj, "old.jsonl");
  writeFileSync(old, JSON.stringify({ type: "assistant", message: { usage: { input_tokens: 999, output_tokens: 999 } } }));
  const t = new Date(Date.now() - 90 * 24 * 3600 * 1000);
  utimesSync(old, t, t);
  writeFileSync(join(home, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: "x@y.z" } }));
  const { agents } = await getAgents(7, home);
  expect(agents.find((a) => a.agent === "claude")!.tokens!.totalTokens).toBe(0);
});

test("splits fresh vs cache-read tokens for claude", async () => {
  const home = mkdtempSync(join(tmpdir(), "agents-split-"));
  writeFileSync(join(home, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: "split@example.com" } }));
  const proj = join(home, ".claude", "projects", "p1");
  mkdirSync(proj, { recursive: true });
  writeFileSync(join(proj, "s1.jsonl"),
    JSON.stringify({ type: "assistant", message: { usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 5000 } } }) + "\n" +
    JSON.stringify({ type: "assistant", message: { usage: { input_tokens: 50, output_tokens: 10, cache_creation_input_tokens: 200 } } }));

  const { agents } = await getAgents(30, home);
  const claude = agents.find((a) => a.agent === "claude")!;
  expect(claude.tokens!.freshTokens).toBe(380); // (100+20) + (50+200+10)
  expect(claude.tokens!.cacheReadTokens).toBe(5000);
  expect(claude.tokens!.freshTokens! + claude.tokens!.cacheReadTokens!).toBeLessThan(claude.tokens!.totalTokens + claude.tokens!.cacheReadTokens!);
  // freshTokens excludes cache reads; totalTokens still includes them (unchanged compat field).
  expect(claude.tokens!.totalTokens).toBe(100 + 20 + 5000 + 50 + 200 + 10);
});


test("readClaudeAccount and readCodexAccount are exported for reuse (doctor probes), booleans only", () => {
  const home = mkdtempSync(join(tmpdir(), "agents-export-"));
  writeFileSync(join(home, ".claude.json"), JSON.stringify({
    oauthAccount: { emailAddress: "export@example.com", seatTier: "max" },
  }));
  const claude = readClaudeAccount(home);
  expect(claude.connected).toBe(true);

  const codex = readCodexAccount(home);
  expect(codex.connected).toBe(false);
});

const line = (o: object) => JSON.stringify(o) + "\n";
const claudeLine = (id: string, output: number) => line({ type: "assistant", timestamp: new Date().toISOString(), message: { id, usage: { input_tokens: 10, output_tokens: output, cache_read_input_tokens: 100 } } });

test("claude: a message that is written once per part counts once, with its last numbers, also when the file grows", async () => {
  const home = mkdtempSync(join(tmpdir(), "agents-parts-"));
  const proj = join(home, ".claude", "projects", "p");
  mkdirSync(proj, { recursive: true });
  const file = join(proj, "s.jsonl");
  writeFileSync(file, claudeLine("m1", 1) + claudeLine("m1", 50) + claudeLine("m2", 5));
  const total = async (days: number) => (await getAgents(days, home)).agents[0].tokens!;
  expect(await total(7)).toMatchObject({ inputTokens: 220, outputTokens: 55, cacheReadTokens: 200, sessions: 1, today: 275 });
  appendFileSync(file, claudeLine("m2", 9) + '{"type":"assistant","message":{"id":"m3","usage":{"input_tok');
  expect(await total(8)).toMatchObject({ inputTokens: 220, outputTokens: 59 });
});

test("antigravity: the program's conversations count, in all its folders, and mean that it is connected", async () => {
  const home = mkdtempSync(join(tmpdir(), "agents-agy-"));
  for (const [folder, id] of [["antigravity-cli", "a"], ["antigravity", "b"]]) {
    const logs = join(home, ".gemini", folder, "brain", id, ".system_generated", "logs");
    mkdirSync(logs, { recursive: true });
    writeFileSync(join(logs, "transcript.jsonl"), line({ type: "USER_INPUT", content: "hi" }) +
      line({ type: "PLANNER_RESPONSE", created_at: new Date().toISOString(), model: "m", input_tokens: 100, cache_read_tokens: 1000, output_tokens: 7 }));
  }
  const agy = (await getAgents(7, home)).agents.find((a) => a.agent === "antigravity")!;
  expect(agy.connected).toBe(true);
  expect(agy.tokens).toMatchObject({ inputTokens: 2200, outputTokens: 14, totalTokens: 2214, cacheReadTokens: 2000, sessions: 2 });
});

test("counting big files lets other work through", async () => {
  const home = mkdtempSync(join(tmpdir(), "agents-big-"));
  const proj = join(home, ".claude", "projects", "p");
  mkdirSync(proj, { recursive: true });
  const filler = "x".repeat(3000);
  writeFileSync(join(proj, "big.jsonl"), Array.from({ length: 20_000 }, (_, i) =>
    line({ type: "assistant", message: { id: `m${i}`, content: filler, usage: { input_tokens: 1, output_tokens: 1 } } })).join(""));
  let last = performance.now(), worst = 0;
  const timer = setInterval(() => { worst = Math.max(worst, performance.now() - last); last = performance.now(); }, 5);
  let r = await getAgents(7, home, 0);
  expect(r.counting).toBe(true);
  while (r.counting) r = await getAgents(7, home);
  clearInterval(timer);
  expect(r.agents[0].tokens!.totalTokens).toBe(40_000);
  expect(worst).toBeLessThan(400); // it was the whole count before; the room is for a busy computer
});

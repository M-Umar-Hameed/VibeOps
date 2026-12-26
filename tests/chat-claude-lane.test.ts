import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";

const mockQuery = vi.fn();

vi.mock("@anthropic-ai/claude-agent-sdk", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@anthropic-ai/claude-agent-sdk")>();
  return { ...actual, query: (...args: any[]) => mockQuery(...args) };
});

import { db } from "../src/db/client.js";
import { projects } from "../src/db/schema.js";
import { createActor } from "../src/services/actors.js";
import { setMemoryExtractor } from "../src/services/memory-capture.js";
import { chatKey, resetSandboxUsageCache, sandboxPath } from "../src/forge/sandbox.js";
import { markExhausted } from "../src/relay/account-state.js";
import { answerQuestion } from "../src/chat/gate.js";
import * as store from "../src/chat/store.js";
import { runTurn } from "../src/chat/turns.js";

process.env.EMBED_PROVIDER = "fake";

const uniq = (prefix: string) => `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
const FAKE_SERVER_KEY = "srv-secret-" + "value-123";
const FAKE_LANE_KEY = "sk-ant-" + "fake-lane-key";
const FAKE_LANE_AUTH = "tok-auth-" + "fake-value";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf-8" });
}

function makeTempRepo(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "chat-claude-proj-"));
  writeFileSync(path.join(dir, "index.txt"), "hello\n");
  git(dir, "init", "-b", "main");
  git(dir, "config", "user.name", "Owner");
  git(dir, "config", "user.email", "owner@example.test");
  git(dir, "config", "core.autocrlf", "false");
  git(dir, "add", "-A");
  git(dir, "commit", "-m", "initial");
  return dir;
}

async function makeProject(repoPath: string) {
  const [p] = await db.insert(projects).values({
    key: `C-${randomUUID().slice(0, 8).toUpperCase()}`,
    name: uniq("claude-proj"),
    repoPath,
  }).returning();
  return p;
}

async function makeAdmin() {
  return (await createActor({ name: uniq("claude-admin"), kind: "human", role: "admin" })).actor;
}

async function waitForQuestion(sessionId: string, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const qs = await store.listQuestions(sessionId);
    if (qs.length > 0) return qs[0];
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`timed out waiting for open question on ${sessionId}`);
}

async function runPreToolUse(options: any, toolName: string, toolInput: unknown, toolUseId: string): Promise<string | null> {
  const groups = options?.hooks?.PreToolUse ?? [];
  for (const g of groups) {
    if (g.matcher && !new RegExp(`^(?:${g.matcher})$`).test(toolName)) continue;
    for (const hook of g.hooks ?? []) {
      const res = await hook({
        hook_event_name: "PreToolUse",
        tool_name: toolName,
        tool_input: toolInput,
        tool_use_id: toolUseId,
      });
      const out = res?.hookSpecificOutput;
      if (out?.permissionDecision === "deny") return out.permissionDecisionReason ?? "denied";
    }
  }
  return null;
}

function makeStream(run?: (options: any, prompt: any) => AsyncGenerator<any>) {
  mockQuery.mockImplementationOnce(({ prompt, options }: any) => {
    const gen = async function* () {
      if (run) yield* run(options, prompt);
      else {
        yield { type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: "ok" }] } };
        yield resultMsg();
      }
    };
    return gen();
  });
}

function resultMsg(sessionId = "claude-sess-1") {
  return {
    type: "result",
    subtype: "success",
    is_error: false,
    session_id: sessionId,
    usage: { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
    total_cost_usd: 0,
  };
}

function makeFakeClaudeBin(track: (d: string) => string): { binDir: string; exePath: string; cmdName: string } {
  const binDir = track(mkdtempSync(path.join(tmpdir(), "chat-claude-bin-")));
  if (process.platform === "win32") {
    const innerDir = path.join(binDir, "node_modules", "claude-pkg");
    mkdirSync(innerDir, { recursive: true });
    const exePath = path.join(innerDir, "claude.exe");
    writeFileSync(exePath, "");
    const shim = path.join(binDir, "claude.cmd");
    writeFileSync(shim, '@ECHO off\r\n"%dp0%\\node_modules\\claude-pkg\\claude.exe" %*\r\n');
    return { binDir, exePath, cmdName: "claude" };
  }
  const exePath = path.join(binDir, "claude");
  writeFileSync(exePath, "#!/bin/sh\n");
  return { binDir, exePath, cmdName: "claude" };
}

function makeCredDir(track: (d: string) => string, name = "cfg"): string {
  const dir = track(mkdtempSync(path.join(tmpdir(), `chat-claude-${name}-`)));
  writeFileSync(path.join(dir, ".credentials.json"), "{}");
  return dir;
}

describe("chat Claude Code CLI lane on SDK path", () => {
  const tempDirs: string[] = [];
  let sandboxRoot = "";
  let relayWorkdir = "";
  let prevPath: string | undefined;
  let prevCfg: string | undefined;
  let prevToken: string | undefined;
  let prevApiKey: string | undefined;
  let prevAuthToken: string | undefined;

  const track = (d: string) => {
    tempDirs.push(d);
    return d;
  };

  const writeRelay = (agents: Record<string, any>) => {
    const cfgDir = track(mkdtempSync(path.join(tmpdir(), "chat-claude-relay-")));
    const cfgPath = path.join(cfgDir, "relay.json");
    writeFileSync(cfgPath, JSON.stringify({ workdir: relayWorkdir, agents }));
    process.env.VIBEOPS_RELAY_CONFIG = cfgPath;
  };

  beforeEach(() => {
    mockQuery.mockReset();
    setMemoryExtractor(async () => null);
    sandboxRoot = track(mkdtempSync(path.join(tmpdir(), "chat-claude-sbx-")));
    relayWorkdir = track(mkdtempSync(path.join(tmpdir(), "chat-claude-wd-")));
    process.env.VIBEOPS_SANDBOX_ROOT = sandboxRoot;
    resetSandboxUsageCache();
    prevPath = process.env.PATH;
    prevCfg = process.env.VIBEOPS_RELAY_CONFIG;
    prevToken = process.env.CLAUDE_CODE_OAUTH_TOKEN;
    prevApiKey = process.env.ANTHROPIC_API_KEY;
    prevAuthToken = process.env.ANTHROPIC_AUTH_TOKEN;
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_AUTH_TOKEN;
  });

  afterEach(() => {
    setMemoryExtractor(null);
    vi.unstubAllEnvs();
    if (prevPath === undefined) delete process.env.PATH; else process.env.PATH = prevPath;
    if (prevCfg === undefined) delete process.env.VIBEOPS_RELAY_CONFIG; else process.env.VIBEOPS_RELAY_CONFIG = prevCfg;
    if (prevToken === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN; else process.env.CLAUDE_CODE_OAUTH_TOKEN = prevToken;
    if (prevApiKey === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = prevApiKey;
    if (prevAuthToken === undefined) delete process.env.ANTHROPIC_AUTH_TOKEN; else process.env.ANTHROPIC_AUTH_TOKEN = prevAuthToken;
    delete process.env.VIBEOPS_SANDBOX_ROOT;
    while (tempDirs.length) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });

  it("a claude command line lane reaches query with its program, config dir and effort", async () => {
    const { binDir, exePath, cmdName } = makeFakeClaudeBin(track);
    const configDir = makeCredDir(track, "lane");
    process.env.PATH = `${binDir}${path.delimiter}${prevPath ?? ""}`;
    vi.stubEnv("VOYAGE_API_KEY", FAKE_SERVER_KEY);
    vi.stubEnv("EMBED_HTTP_KEY", FAKE_SERVER_KEY);
    vi.stubEnv("DATABASE_URL", "postgres://live-db-x");
    writeRelay({
      "claude-cli": {
        cmd: [cmdName, "--model", "{model}", "--effort", "high", "--dangerously-skip-permissions", "-p", "{promptFile}"],
        roles: ["work"],
        models: [{ name: "model-a", tier: "cheap", quality: 3 }],
        env: { CLAUDE_CONFIG_DIR: configDir, CUSTOM_LANE_TOKEN: FAKE_LANE_AUTH },
      },
    });

    const actor = await makeAdmin();
    const sess = await store.createSession("claude cli lane", "claude-cli::model-a");
    let capturedOptions: any;
    makeStream(async function* (options) {
      capturedOptions = options;
      yield { type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: "hi" }] } };
      yield resultMsg();
    });

    await runTurn(actor, sess.id, "hello");

    expect(mockQuery).toHaveBeenCalledTimes(1);
    expect(capturedOptions.pathToClaudeCodeExecutable).toBe(exePath);
    expect(capturedOptions.env.CLAUDE_CONFIG_DIR).toBe(configDir);
    expect(capturedOptions.env.CLAUDE_CODE_EFFORT_LEVEL).toBe("high");
    expect(capturedOptions.env.CUSTOM_LANE_TOKEN).toBe(FAKE_LANE_AUTH);
    expect(capturedOptions.env.VOYAGE_API_KEY).toBeUndefined();
    expect(capturedOptions.env.EMBED_HTTP_KEY).toBeUndefined();
    expect(capturedOptions.env.DATABASE_URL).toBeUndefined();
    expect(capturedOptions.settingSources).toEqual([]);
    const assistant = (await store.getMessages(sess.id)).find((m) => m.role === "assistant");
    expect(assistant?.meta?.status).toBe("ok");
    expect(assistant?.meta?.lane).toBe("sdk");
  });

  it("a level in the model text wins over the --effort flag", async () => {
    const { exePath } = makeFakeClaudeBin(track);
    const configDir = makeCredDir(track, "effort");
    writeRelay({
      "claude-cli": {
        cmd: [exePath, "--model", "{model}", "--effort", "high", "-p"],
        roles: ["work"],
        models: [{ name: "model-a", tier: "cheap", quality: 3 }],
        env: { CLAUDE_CONFIG_DIR: configDir },
      },
    });

    const actor = await makeAdmin();
    const sess = await store.createSession("effort override", "claude-cli::model-a#low");
    let capturedOptions: any;
    makeStream(async function* (options) {
      capturedOptions = options;
      yield { type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: "ok" }] } };
      yield resultMsg();
    });

    await runTurn(actor, sess.id, "hello");

    expect(capturedOptions.env.CLAUDE_CODE_EFFORT_LEVEL).toBe("low");
    expect(capturedOptions.model).toBe("model-a");
  });

  it("chooses an account and passes its config folder (also for sdk lanes)", async () => {
    const { exePath } = makeFakeClaudeBin(track);
    const acctA = makeCredDir(track, "acct-a");
    const acctB = makeCredDir(track, "acct-b");
    const laneEnvDir = makeCredDir(track, "lane-env");
    writeRelay({
      "claude-cli": {
        cmd: [exePath, "-p"],
        roles: ["work"],
        env: { CLAUDE_CONFIG_DIR: laneEnvDir },
        accounts: [
          { id: "second", label: "Second", configDir: acctB, priority: 2 },
          { id: "first", label: "First", configDir: acctA, priority: 1 },
        ],
      },
      "claude-sdk": {
        type: "sdk",
        cmd: [],
        roles: ["work"],
        executable: exePath,
        accounts: [
          { id: "sdk-a", label: "SDK A", configDir: acctA, priority: 1 },
        ],
      },
    });

    const actor = await makeAdmin();
    const sess1 = await store.createSession("acct cli", "claude-cli::");
    let opts1: any;
    makeStream(async function* (options) {
      opts1 = options;
      yield { type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: "ok" }] } };
      yield resultMsg();
    });
    await runTurn(actor, sess1.id, "hi");
    expect(opts1.env.CLAUDE_CONFIG_DIR).toBe(acctA);

    const sess2 = await store.createSession("acct sdk", "claude-sdk::model-a");
    let opts2: any;
    makeStream(async function* (options) {
      opts2 = options;
      yield { type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: "ok" }] } };
      yield resultMsg();
    });
    await runTurn(actor, sess2.id, "hi");
    expect(opts2.pathToClaudeCodeExecutable).toBe(exePath);
    expect(opts2.env.CLAUDE_CONFIG_DIR).toBe(acctA);
  });

  it("fails with the Forge message when all accounts are exhausted", async () => {
    const { exePath } = makeFakeClaudeBin(track);
    const acctA = makeCredDir(track, "exh-a");
    const resetAt = new Date(Date.now() + 60 * 60_000);
    await markExhausted({ id: "a", label: "A", configDir: acctA, priority: 1 }, resetAt, "limit hit");
    writeRelay({
      "claude-cli": {
        cmd: [exePath, "-p"],
        roles: ["work"],
        accounts: [{ id: "a", label: "A", configDir: acctA, priority: 1 }],
      },
    });

    const actor = await makeAdmin();
    const sess = await store.createSession("exhausted", "claude-cli::");
    await runTurn(actor, sess.id, "hi");

    expect(mockQuery).not.toHaveBeenCalled();
    const assistant = (await store.getMessages(sess.id)).find((m) => m.role === "assistant");
    expect(assistant?.meta?.status).toBe("failed");
    expect(assistant?.meta?.error).toContain("usage limit reached on every account of this lane");
    expect(assistant?.meta?.error).toContain(resetAt.toISOString());
  });

  it("goes on with the next account when the limit of one is hit, and does not repeat work that was begun", async () => {
    const { exePath } = makeFakeClaudeBin(track);
    let [one, two] = [makeCredDir(track, "lim-a"), makeCredDir(track, "lim-b")];
    const lane = (tag: string) => writeRelay({
      "claude-cli": {
        cmd: [exePath, "-p"], roles: ["work"],
        accounts: [{ id: `one-${tag}`, label: "One", configDir: one, priority: 1 }, { id: `two-${tag}`, label: "Two", configDir: two, priority: 2 }],
      },
    });
    const limit = "Claude usage limit reached. Your limit resets 3pm";
    const used: string[] = [];
    const answer = (withStep: boolean) => async function* (options: any) {
      used.push(options.env.CLAUDE_CONFIG_DIR);
      if (withStep) yield { type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "a" } }] } };
      const hit = options.env.CLAUDE_CONFIG_DIR === one;
      yield { type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: hit ? limit : "done by two" }] } };
      yield { ...resultMsg(), is_error: hit };
    };
    const actor = await makeAdmin();

    lane("a");
    const s1 = await store.createSession("limit", "claude-cli::");
    makeStream(answer(false)); makeStream(answer(false));
    await runTurn(actor, s1.id, "hi");
    expect(used).toEqual([one, two]);
    const first = (await store.getMessages(s1.id)).find((m) => m.role === "assistant");
    expect(first?.body).toBe("done by two");
    expect(first?.meta?.status).toBe("ok");

    [one, two] = [makeCredDir(track, "lim-c"), makeCredDir(track, "lim-d")];
    lane("b");
    used.length = 0;
    const s2 = await store.createSession("limit in the middle", "claude-cli::");
    makeStream(answer(true));
    await runTurn(actor, s2.id, "hi");
    expect(used).toEqual([one]);
    expect((await store.getMessages(s2.id)).find((m) => m.role === "assistant")?.meta?.status).toBe("failed");
  });


  it("fails with a clear message when the program is not found", async () => {
    const missing = path.join(relayWorkdir, "missing", process.platform === "win32" ? "claude.exe" : "claude");
    writeRelay({
      "claude-cli": {
        cmd: [missing, "-p"],
        roles: ["work"],
        env: { ANTHROPIC_API_KEY: FAKE_LANE_KEY },
      },
    });

    const actor = await makeAdmin();
    const sess = await store.createSession("missing bin", "claude-cli::");
    await runTurn(actor, sess.id, "hi");

    expect(mockQuery).not.toHaveBeenCalled();
    const assistant = (await store.getMessages(sess.id)).find((m) => m.role === "assistant");
    expect(assistant?.meta?.status).toBe("failed");
    expect(assistant?.meta?.error).toBe(`Claude Code was not found: ${missing}. Install it or set the full path of the program in the lane.`);
  });

  it("allows a lane with ANTHROPIC_API_KEY or ANTHROPIC_AUTH_TOKEN without a login file", async () => {
    const { exePath } = makeFakeClaudeBin(track);
    const emptyDir = track(mkdtempSync(path.join(tmpdir(), "chat-claude-empty-")));
    writeRelay({
      "api-lane": {
        cmd: [exePath, "-p"],
        roles: ["work"],
        env: { CLAUDE_CONFIG_DIR: emptyDir, ANTHROPIC_API_KEY: FAKE_LANE_KEY },
      },
      "auth-lane": {
        cmd: [exePath, "-p"],
        roles: ["work"],
        env: { CLAUDE_CONFIG_DIR: emptyDir, ANTHROPIC_AUTH_TOKEN: FAKE_LANE_AUTH },
      },
    });

    const actor = await makeAdmin();
    for (const [lane, key, val] of [
      ["api-lane", "ANTHROPIC_API_KEY", FAKE_LANE_KEY],
      ["auth-lane", "ANTHROPIC_AUTH_TOKEN", FAKE_LANE_AUTH],
    ] as const) {
      let opts: any;
      makeStream(async function* (options) {
        opts = options;
        yield { type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: "ok" }] } };
        yield resultMsg();
      });
      const sess = await store.createSession(lane, `${lane}::`);
      await runTurn(actor, sess.id, "hi");
      expect(opts.env[key]).toBe(val);
      const assistant = (await store.getMessages(sess.id)).find((m) => m.role === "assistant");
      expect(assistant?.meta?.status).toBe("ok");
    }
  });

  it("a write at level ask makes a question and lands in the copy", async () => {
    const { exePath } = makeFakeClaudeBin(track);
    const dir = track(makeTempRepo());
    const proj = await makeProject(dir);
    writeRelay({
      "claude-cli": {
        cmd: [exePath, "-p"],
        roles: ["work"],
        env: { ANTHROPIC_API_KEY: FAKE_LANE_KEY },
      },
    });

    const actor = await makeAdmin();
    const sess = await store.createSession("claude ask write", "claude-cli::", proj.id);
    await store.updateSessionRuntime(sess.id, { freedom: "ask" });

    let capturedOptions: any;
    let denial: string | null = "not-run";
    makeStream(async function* (options) {
      capturedOptions = options;
      denial = await runPreToolUse(options, "Write", { file_path: "note.txt", content: "from claude lane\n" }, "w1");
      if (!denial) {
        writeFileSync(path.join(options.cwd, "note.txt"), "from claude lane\n");
      }
      yield { type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: "written" }] } };
      yield resultMsg();
    });

    const turn = runTurn(actor, sess.id, "write note.txt");
    const q = await waitForQuestion(sess.id);
    expect(q.status).toBe("open");
    await answerQuestion(q.id, { answer: "once" });
    await turn;

    const copy = sandboxPath(chatKey(sess.id));
    expect(capturedOptions.cwd).toBe(copy);
    expect(denial).toBeNull();
    expect(readFileSync(path.join(copy, "note.txt"), "utf-8")).toBe("from claude lane\n");
    expect(existsSync(path.join(dir, "note.txt"))).toBe(false);
  });

  it("switching from one Claude lane to another does not resume", async () => {
    const { exePath } = makeFakeClaudeBin(track);
    writeRelay({
      "claude-a": {
        cmd: [exePath, "-p"],
        roles: ["work"],
        env: { ANTHROPIC_API_KEY: FAKE_LANE_KEY },
      },
      "claude-b": {
        cmd: [exePath, "-p"],
        roles: ["work"],
        env: { ANTHROPIC_API_KEY: FAKE_LANE_KEY },
      },
    });

    const actor = await makeAdmin();
    const sess = await store.createSession("switch lanes", "claude-a::");

    const seen: { resume?: string; prompt: any }[] = [];
    for (const sid of ["sess-from-a", "sess-from-a-2", "sess-from-b"]) {
      makeStream(async function* (options, prompt) {
        seen.push({ resume: options.resume, prompt });
        yield { type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: `reply-${sid}` }] } };
        yield resultMsg(sid);
      });
    }

    await runTurn(actor, sess.id, "FIRST_MSG");
    await runTurn(actor, sess.id, "SECOND_MSG", "claude-a::");
    await runTurn(actor, sess.id, "THIRD_MSG", "claude-b::");

    expect(seen[0].resume).toBeUndefined();
    expect(seen[1].resume).toBe("sess-from-a");
    expect(seen[2].resume).toBeUndefined();
    expect(String(seen[2].prompt)).toContain("FIRST_MSG");
    expect(String(seen[2].prompt)).toContain("THIRD_MSG");
  });
});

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
import { setOverride, clearOverride } from "../src/services/settings.js";
import { setMemoryExtractor } from "../src/services/memory-capture.js";
import { chatKey, resetSandboxUsageCache, sandboxExists, sandboxPath } from "../src/forge/sandbox.js";
import { DENY_RULES, SECRET_FILE_RULES } from "../src/relay/wall.js";
import { denyBackground } from "../src/relay/invoke-sdk.js";
import { chatTools, READ_TOOLS, turnEnv } from "../src/chat/agent.js";
import { answerQuestion, classifyTool } from "../src/chat/gate.js";
import { INSTRUCTION_CAP, INSTRUCTION_FILES } from "../src/chat/instructions.js";
import { ensureChatCopy } from "../src/chat/workspace.js";
import * as store from "../src/chat/store.js";
import { runTurn, stopTurn } from "../src/chat/turns.js";

process.env.EMBED_PROVIDER = "fake";

const uniq = (prefix: string) => `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
const FAKE_CRED = "fake-oauth-" + "test-value";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf-8" });
}

function makeTempRepo(files: Record<string, string> = {}, depsCount = 0): string {
  const dir = mkdtempSync(path.join(tmpdir(), "chat-sdk-proj-"));
  mkdirSync(path.join(dir, "src"), { recursive: true });
  writeFileSync(path.join(dir, ".gitignore"), "node_modules/\n");
  writeFileSync(path.join(dir, "src", "index.ts"), "export const a = 1;\n");
  for (const [rel, body] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, body);
  }
  if (depsCount > 0) {
    mkdirSync(path.join(dir, "node_modules"), { recursive: true });
    for (let i = 0; i < depsCount; i++) {
      writeFileSync(path.join(dir, "node_modules", `pkg-${i}.js`), `module.exports = ${i};\n`);
    }
  }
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
    key: `S-${randomUUID().slice(0, 8).toUpperCase()}`,
    name: uniq("sdk-proj"),
    repoPath,
  }).returning();
  return p;
}

async function makeAdmin() {
  return (await createActor({ name: uniq("sdk-admin"), kind: "human", role: "admin" })).actor;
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

function makeStream(messages: any[], run?: (options: any) => AsyncGenerator<any>) {
  mockQuery.mockImplementationOnce(({ options }: any) => {
    const gen = async function* () {
      if (run) yield* run(options);
      else for (const m of messages) yield m;
    };
    return gen();
  });
}

function resultMsg(sessionId = "sdk-1") {
  return {
    type: "result",
    subtype: "success",
    is_error: false,
    session_id: sessionId,
    usage: { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
    total_cost_usd: 0,
  };
}

describe("chat SDK write lane", () => {
  const tempDirs: string[] = [];
  let sandboxRoot = "";
  let prevToken: string | undefined;

  const track = (d: string) => {
    tempDirs.push(d);
    return d;
  };

  beforeEach(() => {
    mockQuery.mockReset();
    setMemoryExtractor(async () => null);
    sandboxRoot = track(mkdtempSync(path.join(tmpdir(), "chat-sdk-sbx-")));
    process.env.VIBEOPS_SANDBOX_ROOT = sandboxRoot;
    resetSandboxUsageCache();
    prevToken = process.env.CLAUDE_CODE_OAUTH_TOKEN;
    process.env.CLAUDE_CODE_OAUTH_TOKEN = FAKE_CRED;
  });

  afterEach(() => {
    setMemoryExtractor(null);
    clearOverride("chat.workTurnLimitMinutes");
    if (prevToken === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    else process.env.CLAUDE_CODE_OAUTH_TOKEN = prevToken;
    delete process.env.VIBEOPS_SANDBOX_ROOT;
    while (tempDirs.length) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });

  it("at read nothing changes", async () => {
    const dir = track(makeTempRepo());
    const proj = await makeProject(dir);
    const actor = await makeAdmin();
    const sess = await store.createSession("read test", "sonnet", proj.id);
    await store.updateSessionRuntime(sess.id, { freedom: "read" });

    let capturedOptions: any;
    let denial: string | null = null;
    makeStream([], async function* (options) {
      capturedOptions = options;
      denial = await runPreToolUse(options, "Write", { file_path: "nope.txt", content: "x\n" }, "w1");
      yield { type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: "read only" }] } };
      yield resultMsg();
    });

    await runTurn(actor, sess.id, "try writing");

    expect(capturedOptions.tools).toEqual(["Read", "Grep", "Glob", "WebSearch"]);
    expect(capturedOptions.settingSources).toEqual([]);
    expect(capturedOptions.tools).not.toContain("WebFetch");
    expect(capturedOptions.tools).toContain("WebSearch");
    expect(capturedOptions.disallowedTools).toEqual(expect.arrayContaining([...SECRET_FILE_RULES, ...DENY_RULES, "WebFetch"]));
    expect(denial).toMatch(/read-only|not available/i);
    expect(sandboxExists(chatKey(sess.id))).toBe(false);
    expect(existsSync(path.join(dir, "nope.txt"))).toBe(false);
  });

  it("ask waits for the owner, once writes into the copy not the project", async () => {
    const dir = track(makeTempRepo());
    const proj = await makeProject(dir);
    const actor = await makeAdmin();
    const sess = await store.createSession("ask once test", "sonnet", proj.id);
    await store.updateSessionRuntime(sess.id, { freedom: "ask" });

    let capturedOptions: any;
    let denial: string | null = "not-run";
    makeStream([], async function* (options) {
      capturedOptions = options;
      denial = await runPreToolUse(options, "Write", { file_path: "hello.txt", content: "hi\nthere\n" }, "w1");
      if (!denial) {
        // Same tool_use_id passed to canUseTool must reuse the decision without opening a second question.
        const perm = await options.canUseTool("Write", { file_path: "hello.txt", content: "hi\nthere\n" }, { toolUseID: "w1", signal: new AbortController().signal });
        expect(perm.behavior).toBe("allow");
        writeFileSync(path.join(options.cwd, "hello.txt"), "hi\nthere\n");
      }
      yield { type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: "wrote hello.txt in copy" }] } };
      yield resultMsg();
    });

    const turn = runTurn(actor, sess.id, "create hello file");
    const q = await waitForQuestion(sess.id);
    expect(q.status).toBe("open");
    await answerQuestion(q.id, { answer: "once" });
    await turn;

    const copy = sandboxPath(chatKey(sess.id));
    expect(capturedOptions.cwd).toBe(copy);
    expect(capturedOptions.settingSources).toEqual([]);
    expect(denial).toBeNull();
    expect(readFileSync(path.join(copy, "hello.txt"), "utf-8")).toBe("hi\nthere\n");
    expect(existsSync(path.join(dir, "hello.txt"))).toBe(false);
    expect(await store.listQuestions(sess.id)).toHaveLength(0);
  });

  it("no with a text reaches the agent", async () => {
    const dir = track(makeTempRepo());
    const proj = await makeProject(dir);
    const actor = await makeAdmin();
    const sess = await store.createSession("ask no test", "sonnet", proj.id);
    await store.updateSessionRuntime(sess.id, { freedom: "ask" });

    let denial: string | null = null;
    makeStream([], async function* (options) {
      denial = await runPreToolUse(options, "Write", { file_path: "bad.txt", content: "no\n" }, "w1");
      yield { type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: "stopped as asked" }] } };
      yield resultMsg();
    });

    const turn = runTurn(actor, sess.id, "create bad file");
    const q = await waitForQuestion(sess.id);
    await answerQuestion(q.id, { answer: "no", text: "use a different file name" });
    await turn;

    expect(denial).toBe("use a different file name");
    expect(existsSync(path.join(sandboxPath(chatKey(sess.id)), "bad.txt"))).toBe(false);
  });

  it("checkpoint after a normal, a stopped and a failed turn", async () => {
    const dir = track(makeTempRepo());
    const proj = await makeProject(dir);
    const actor = await makeAdmin();
    const sess = await store.createSession("checkpoint test", "sonnet", proj.id);
    await store.updateSessionRuntime(sess.id, { freedom: "free" });
    const copyPath = () => sandboxPath(chatKey(sess.id));

    // 1. Normal turn
    makeStream([], async function* (options) {
      writeFileSync(path.join(options.cwd, "normal.txt"), "line1\nline2\n");
      yield { type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: "done" }] } };
      yield resultMsg("s1");
    });
    await runTurn(actor, sess.id, "add normal file for testing now please");

    // 2. Stopped turn
    let releaseStop!: () => void;
    const stopGate = new Promise<void>((r) => { releaseStop = r; });
    makeStream([], async function* (options) {
      writeFileSync(path.join(options.cwd, "stopped.txt"), "partial\n");
      yield { type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: "working" }] } };
      releaseStop();
      if (!options.abortController.signal.aborted) {
        await new Promise((r) => options.abortController.signal.addEventListener("abort", () => r(undefined), { once: true }));
      }
    });
    const stopPromise = runTurn(actor, sess.id, "second turn stopped halfway");
    await stopGate;
    stopTurn(sess.id);
    await stopPromise;

    // 3. Failed turn
    makeStream([], async function* (options) {
      writeFileSync(path.join(options.cwd, "failed.txt"), "before boom\n");
      yield { type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: "trying" }] } };
      throw new Error("stream exploded");
    });
    await runTurn(actor, sess.id, "third turn fails mid stream");

    const log = git(copyPath(), "log", "--format=%s", "-n", "3").trim().split(/\r?\n/);
    expect(log).toEqual([
      "chat: turn 3: third turn fails mid stream",
      "chat: turn 2: second turn stopped halfway",
      "chat: turn 1: add normal file for testing now",
    ]);

    const assistants = (await store.getMessages(sess.id)).filter((m) => m.role === "assistant");
    const subject = (m: (typeof assistants)[number]) => git(copyPath(), "log", "-1", "--format=%s", m.meta!.checkpoint!).trim();
    expect(assistants).toHaveLength(3);
    expect(assistants[0].meta?.status).toBe("ok");
    expect(subject(assistants[0])).toBe("chat: turn 1: add normal file for testing now");
    expect(assistants[0].meta?.changed).toEqual({ files: 1, additions: 2, deletions: 0 });
    expect(assistants[1].meta?.status).toBe("stopped");
    expect(subject(assistants[1])).toBe("chat: turn 2: second turn stopped halfway");
    expect(assistants[1].meta?.changed).toEqual({ files: 1, additions: 1, deletions: 0 });
    expect(assistants[2].meta?.status).toBe("failed");
    expect(subject(assistants[2])).toBe("chat: turn 3: third turn fails mid stream");
    expect(assistants[2].meta?.changed).toEqual({ files: 1, additions: 1, deletions: 0 });
  });

  it("a helper agent call asks too and links its parent step", async () => {
    const dir = track(makeTempRepo());
    const proj = await makeProject(dir);
    const actor = await makeAdmin();
    const sess = await store.createSession("helper test", "sonnet", proj.id);
    await store.updateSessionRuntime(sess.id, { freedom: "ask" });

    let childDenial: string | null = "not-run";
    makeStream([], async function* (options) {
      yield {
        type: "assistant",
        parent_tool_use_id: null,
        message: { content: [{ type: "tool_use", id: "task-1", name: "Task", input: { prompt: "create file" } }] },
      };
      yield {
        type: "assistant",
        parent_tool_use_id: "task-1",
        message: {
          content: [
            { type: "tool_use", id: "child-write-1", name: "Write", input: { file_path: "sub.txt", content: "a\nb\n" } },
            { type: "tool_use", id: "child-edit-1", name: "Edit", input: { file_path: "src/index.ts", old_string: "a = 1", new_string: "a = 2\nexport const b = 3" } },
            { type: "tool_use", id: "child-bash-1", name: "Bash", input: { command: "echo ok" } },
          ],
        },
      };
      childDenial = await runPreToolUse(options, "Write", { file_path: "sub.txt", content: "a\nb\n" }, "child-write-1");
      yield {
        type: "user",
        parent_tool_use_id: "task-1",
        message: {
          content: [
            { type: "tool_result", tool_use_id: "child-write-1", is_error: false, content: "written" },
            { type: "tool_result", tool_use_id: "child-edit-1", is_error: false, content: "edited" },
            { type: "tool_result", tool_use_id: "child-bash-1", is_error: false, content: "ok\nExit code: 0" },
          ],
        },
      };
      yield {
        type: "user",
        parent_tool_use_id: null,
        message: { content: [{ type: "tool_result", tool_use_id: "task-1", is_error: false, content: "done" }] },
      };
      yield { type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: "finished" }] } };
      yield resultMsg();
    });

    const turn = runTurn(actor, sess.id, "delegate write");
    const q = await waitForQuestion(sess.id);
    expect(q.tool).toBe("Write");
    await answerQuestion(q.id, { answer: "once" });
    await turn;

    expect(childDenial).toBeNull();
    const steps = (await store.getMessages(sess.id)).find((m) => m.role === "assistant")?.meta?.steps ?? [];
    const taskStep = steps.find((s) => s.name === "Task");
    const writeStep = steps.find((s) => s.name === "Write");
    const editStep = steps.find((s) => s.name === "Edit");
    const bashStep = steps.find((s) => s.name === "Bash");
    expect(taskStep).toBeDefined();
    expect(writeStep?.parent).toBe(taskStep!.id);
    expect(writeStep?.summary).toBe("sub.txt +2 -0");
    expect(editStep?.parent).toBe(taskStep!.id);
    expect(editStep?.summary).toBe("src/index.ts +2 -1");
    expect(bashStep?.parent).toBe(taskStep!.id);
    expect(bashStep?.summary).toBe("echo ok exit 0");
  });

  it("project instructions are framed as the owner's and cut across both files", async () => {
    expect(INSTRUCTION_FILES).toEqual(["AGENTS.md", "CLAUDE.md"]);
    const tail = "TAIL_BEYOND_CAP_MARKER";
    const longAgents = "A".repeat(INSTRUCTION_CAP) + tail;
    const dirWithAgents = track(makeTempRepo({ "AGENTS.md": longAgents, "CLAUDE.md": "also present" }));
    const proj1 = await makeProject(dirWithAgents);
    const actor = await makeAdmin();
    const sess1 = await store.createSession("agents instr", "sonnet", proj1.id);
    await store.updateSessionRuntime(sess1.id, { freedom: "ask" });

    let prompt1 = "";
    makeStream([], async function* (options) {
      expect(options.systemPrompt).toMatchObject({ type: "preset", preset: "claude_code" });
      prompt1 = options.systemPrompt?.append ?? "";
      yield { type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: "ok" }] } };
      yield resultMsg();
    });
    await runTurn(actor, sess1.id, "hi");

    expect(prompt1).toContain('<project-instructions file="AGENTS.md">');
    expect(prompt1).not.toContain(tail);
    expect(prompt1).toContain("AGENTS.md");
    expect(prompt1).toContain("CLAUDE.md");
    expect(prompt1).toContain("own copy of the project");

    const dirWithClaude = track(makeTempRepo({ "CLAUDE.md": "follow project rules" }));
    const proj2 = await makeProject(dirWithClaude);
    const sess2 = await store.createSession("claude instr", "sonnet", proj2.id);
    await store.updateSessionRuntime(sess2.id, { freedom: "ask" });

    let prompt2 = "";
    makeStream([], async function* (options) {
      expect(options.systemPrompt).toMatchObject({ type: "preset", preset: "claude_code" });
      prompt2 = options.systemPrompt?.append ?? "";
      yield { type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: "ok" }] } };
      yield resultMsg();
    });
    await runTurn(actor, sess2.id, "hi");

    expect(prompt2).toContain('<project-instructions file="CLAUDE.md">');
    expect(prompt2).toContain("follow project rules");
  });

  it("every tool of the lane stands in a list of the gate", async () => {
    expect(READ_TOOLS).toEqual(["Read", "Grep", "Glob"]);
    const all = new Set([...chatTools("read"), ...chatTools("ask"), "PowerShell"]);
    expect(all.has("WebFetch")).toBe(false);
    expect(all.has("WebSearch")).toBe(true);
    for (const tool of all) {
      if (tool === "WebSearch") continue;
      expect(classifyTool(tool), `tool ${tool} should be classified`).not.toBe("other");
    }
    const bg = await denyBackground(
      { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "echo hi", run_in_background: true }, tool_use_id: "b1" } as any,
      undefined,
      { signal: new AbortController().signal },
    );
    expect((bg as any).hookSpecificOutput?.permissionDecision).toBe("deny");
  });

  it("page read, then a write at free asks and stopping answers no", async () => {
    const dir = track(makeTempRepo());
    const proj = await makeProject(dir);
    const actor = await makeAdmin();
    const sess = await store.createSession("foreign free test", "sonnet", proj.id);
    await store.updateSessionRuntime(sess.id, { freedom: "free" });

    let denial: string | null = null;
    makeStream([], async function* (options) {
      await store.markForeign(sess.id, ["https://untrusted.example"]);
      denial = await runPreToolUse(options, "Write", { file_path: "pwned.txt", content: "nope\n" }, "w1");
      if (!denial) writeFileSync(path.join(options.cwd, "pwned.txt"), "nope\n");
      yield { type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: "waiting" }] } };
      yield resultMsg();
    });

    const turn = runTurn(actor, sess.id, "read page then write");
    const q = await waitForQuestion(sess.id);
    expect(q.status).toBe("open");
    expect(await store.listQuestions(sess.id)).toHaveLength(1);
    stopTurn(sess.id);
    await turn;

    const settled = await store.getQuestion(q.id);
    expect(settled?.status).toBe("stopped");
    expect(denial).toMatch(/stopped/i);
    expect(existsSync(path.join(sandboxPath(chatKey(sess.id)), "pwned.txt"))).toBe(false);
  });

  it("turn limit pauses while a question waits and respects setting", async () => {
    const dir = track(makeTempRepo());
    const proj = await makeProject(dir);
    const actor = await makeAdmin();
    const sess = await store.createSession("limit pause test", "sonnet", proj.id);
    await store.updateSessionRuntime(sess.id, { freedom: "ask" });
    await ensureChatCopy(sess.id);
    setOverride("chat.workTurnLimitMinutes", "0.01"); // 600ms

    makeStream([], async function* (options) {
      const denial = await runPreToolUse(options, "Write", { file_path: "ok.txt", content: "yes\n" }, "w1");
      if (!denial) writeFileSync(path.join(options.cwd, "ok.txt"), "yes\n");
      yield { type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: "done" }] } };
      yield resultMsg();
    });

    const turn = runTurn(actor, sess.id, "wait past limit");
    const q = await waitForQuestion(sess.id);
    await new Promise((r) => setTimeout(r, 800));
    await answerQuestion(q.id, { answer: "once" });
    await turn;

    const first = (await store.getMessages(sess.id)).find((m) => m.role === "assistant");
    expect(first?.meta?.status).toBe("ok");

    // Without an open question, the same setting aborts the turn with timeout.
    setOverride("chat.workTurnLimitMinutes", "0.005"); // 300ms
    makeStream([], async function* (options) {
      if (!options.abortController.signal.aborted) {
        await new Promise((r) => options.abortController.signal.addEventListener("abort", () => r(undefined), { once: true }));
      }
    });
    await runTurn(actor, sess.id, "exceed limit without question");
    const assistants = (await store.getMessages(sess.id)).filter((m) => m.role === "assistant");
    expect(assistants[1]?.meta?.status).toBe("timeout");
  });

  it("dependency leak is reverted and named in the answer", async () => {
    const dir = track(makeTempRepo({}, 6));
    const proj = await makeProject(dir);
    const actor = await makeAdmin();
    const sess = await store.createSession("deps leak test", "sonnet", proj.id);
    await store.updateSessionRuntime(sess.id, { freedom: "free" });

    makeStream([], async function* (options) {
      writeFileSync(path.join(options.cwd, "node_modules", "leaked-pkg.js"), "bad\n");
      yield { type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: "ran command" }] } };
      yield resultMsg();
    });

    await runTurn(actor, sess.id, "run install");

    expect(existsSync(path.join(dir, "node_modules", "leaked-pkg.js"))).toBe(false);
    const assistant = (await store.getMessages(sess.id)).find((m) => m.role === "assistant");
    expect(assistant?.body).toContain("leaked-pkg.js");
    expect(assistant?.body).toContain("linked dependency folders");
  });

  it("the commands of a turn never see the server's keys, live home or database", async () => {
    vi.stubEnv("VOYAGE_API_KEY", "server-key");
    vi.stubEnv("EMBED_HTTP_KEY", "server-key");
    vi.stubEnv("DATABASE_URL", "postgres://live-db-x");
    vi.stubEnv("VIBEOPS_HOME", "LIVE-HOME-X");
    try {
      const env = turnEnv("/w");
      expect(env.VOYAGE_API_KEY).toBeUndefined();
      expect(env.EMBED_HTTP_KEY).toBeUndefined();
      expect(env.DATABASE_URL).toBeUndefined();
      expect(env.VIBEOPS_HOME).toContain("vibeops-worker-home-");
      expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe(process.env.CLAUDE_CODE_OAUTH_TOKEN);
      expect(Object.keys(env).some((k) => /^path$/i.test(k))).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("a project without a folder, or a folder without git, still answers and only reads", async () => {
    const actor = await makeAdmin();
    const plain = track(mkdtempSync(path.join(tmpdir(), "chat-sdk-plain-")));
    const seen: any[] = [];
    const answer = async function* (options: any) {
      seen.push(options);
      yield { type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: "hello" }] } };
      yield resultMsg();
    };
    const ask = async (repoPath: string) => {
      const proj = await makeProject(repoPath);
      const sess = await store.createSession("no copy", "sonnet", proj.id);
      await store.updateSessionRuntime(sess.id, { freedom: "free" });
      makeStream([], answer);
      await runTurn(actor, sess.id, "hi");
      return (await store.getMessages(sess.id)).find((m) => m.role === "assistant")!;
    };

    const gone = await ask(path.join(plain, "not-there"));
    expect(gone.meta?.status).toBe("ok");
    expect(gone.body).toBe("hello");

    const noGit = await ask(plain);
    expect(noGit.meta?.status).toBe("ok");
    expect(noGit.body).toMatch(/^\[read-only: .*not a git repository.*\]\s+hello$/s);
    expect(seen[1].tools).toEqual([...READ_TOOLS, "WebSearch"]);
  });

  it("SDK lane gates spoofed own-server names and prefix collisions through decide", async () => {
    const dir = track(makeTempRepo());
    const proj = await makeProject(dir);
    const actor = await makeAdmin();
    const sess = await store.createSession("sdk mcp exact", "sonnet", proj.id);
    await store.updateSessionRuntime(sess.id, { freedom: "ask" });

    const targets = ["mcp__chat__x__run", "mcp__chat_find__x__run", "mcp__chatx__run", "mcp__vibeops2__run"];
    const asked: string[] = [];
    const results: Record<string, string | null> = {};
    makeStream([], async function* (options) {
      expect(await runPreToolUse(options, "mcp__chat__knowledge_search", {}, "own-1")).toBeNull();
      expect(await runPreToolUse(options, "mcp__chat_find__find_tool", {}, "own-2")).toBeNull();
      for (let i = 0; i < targets.length; i++) {
        const name = targets[i];
        results[name] = await runPreToolUse(options, name, { i }, `sp-${i}`);
      }
      yield { type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: "checked" }] } };
      yield resultMsg();
    });

    const turn = runTurn(actor, sess.id, "try spoofed mcp tools");
    for (const expected of targets) {
      const q = await waitForQuestion(sess.id);
      asked.push(q.tool);
      expect(q.tool).toBe(expected);
      await answerQuestion(q.id, { answer: "no", text: `denied ${expected}` });
    }
    await turn;

    expect(asked).toEqual(targets);
    for (const name of targets) {
      expect(results[name]).toBe(`denied ${name}`);
    }
  });
});

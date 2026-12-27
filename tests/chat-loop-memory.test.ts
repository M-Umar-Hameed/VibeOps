import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { db } from "../src/db/client.js";
import { projects } from "../src/db/schema.js";
import { createActor } from "../src/services/actors.js";
import { deleteSetting } from "../src/services/settings.js";
import * as recallMod from "../src/services/recall.js";
import * as configMod from "../src/relay/config.js";
import * as store from "../src/chat/store.js";
import { runTurn, stopTurn } from "../src/chat/turns.js";
import { compactChat } from "../src/chat/compact.js";
import {
  checkpoint,
  discardChatCopy,
  ensureChatCopy,
  takeOver,
  undoLast,
  updateFromBase,
} from "../src/chat/workspace.js";
import {
  MAX_CHARS,
  MAX_CHATS,
  completePairs,
  forgetLoop,
  keepLoop,
  recallLoop,
  type LoopEntry,
} from "../src/chat/loop-memory.js";
import { CATALOG_CACHE } from "../src/chat/catalog.js";
import { resetSandboxUsageCache } from "../src/forge/sandbox.js";

process.env.EMBED_PROVIDER = "fake";

const uniq = (prefix: string) => `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", ...args], {
    cwd,
    encoding: "utf8",
  });
}

function makeTempProjectDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "chat-loop-mem-proj-"));
  mkdirSync(path.join(dir, "src"), { recursive: true });
  writeFileSync(path.join(dir, "src", "note.txt"), "ALPHA_FILE_MARKER\n");
  git(dir, "init", "-b", "main");
  git(dir, "config", "user.name", "t");
  git(dir, "config", "user.email", "t@example.test");
  git(dir, "config", "core.autocrlf", "false");
  git(dir, "add", ".");
  git(dir, "commit", "-m", "start");
  return dir;
}

async function makeProject(repoPath: string) {
  const [p] = await db.insert(projects).values({
    key: `LM-${randomUUID().slice(0, 8).toUpperCase()}`,
    name: uniq("loop-mem-proj"),
    repoPath,
  }).returning();
  return p;
}

function writeSse(
  res: any,
  opts: { content?: string; reasoning?: string; toolCalls?: { id: string; name: string; args: string }[]; usage?: any },
) {
  res.writeHead(200, { "Content-Type": "text/event-stream", Connection: "close" });
  if (opts.reasoning) {
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: opts.reasoning } }] })}\n\n`);
  }
  if (opts.content) {
    const mid = Math.ceil(opts.content.length / 2);
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: opts.content.slice(0, mid) } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: opts.content.slice(mid) } }] })}\n\n`);
  }
  if (opts.toolCalls?.length) {
    opts.toolCalls.forEach((tc, index) => {
      const split = Math.max(1, Math.floor(tc.args.length / 2));
      res.write(`data: ${JSON.stringify({
        choices: [{ index: 0, delta: { tool_calls: [{ index, id: tc.id, type: "function", function: { name: tc.name, arguments: tc.args.slice(0, split) } }] } }],
      })}\n\n`);
      res.write(`data: ${JSON.stringify({
        choices: [{ index: 0, delta: { tool_calls: [{ index, function: { arguments: tc.args.slice(split) } }] } }],
      })}\n\n`);
    });
  }
  res.write(`data: ${JSON.stringify({
    choices: [{ index: 0, delta: {}, finish_reason: opts.toolCalls?.length ? "tool_calls" : "stop" }],
    ...(opts.usage ? { usage: opts.usage } : {}),
  })}\n\n`);
  res.write("data: [DONE]\n\n");
  res.end();
}

function makeEntry(answerId: string, over: Partial<LoopEntry> = {}): LoopEntry {
  return {
    answerId,
    agent: "loc",
    model: "local-test",
    project: null,
    group: "read",
    system: "sys",
    skillBlock: "",
    projInstr: "",
    messages: [{ role: "user", content: "hi" }, { role: "assistant", content: "hello" }],
    ...over,
  };
}

function hasToolMessages(body: any): boolean {
  return (body.messages ?? []).some((m: any) => m.role === "tool");
}

// Memory stands in front of the message, so that the system text is the same for every chat of a project.
function askedOf(body: any): string {
  return [...(body.messages ?? [])].reverse().find((m: any) => m.role === "user")?.content ?? "";
}

function systemOf(body: any): string {
  return (body.messages ?? []).find((m: any) => m.role === "system")?.content ?? "";
}

describe("loop-memory store", () => {
  const createdIds: string[] = [];
  const trackId = (id: string) => {
    createdIds.push(id);
    return id;
  };

  afterEach(() => {
    while (createdIds.length) forgetLoop(createdIds.pop()!);
  });

  it("evicts the oldest chat when more than MAX_CHATS are stored", () => {
    for (let i = 0; i < MAX_CHATS; i++) {
      keepLoop(trackId(`evict-${i}`), makeEntry(`ans-${i}`));
    }
    expect(recallLoop("evict-0")?.answerId).toBe("ans-0");
    keepLoop(trackId(`evict-${MAX_CHATS}`), makeEntry(`ans-${MAX_CHATS}`));
    expect(recallLoop("evict-0")).toBeUndefined();
    expect(recallLoop("evict-1")?.answerId).toBe("ans-1");
    expect(recallLoop(`evict-${MAX_CHATS}`)?.answerId).toBe(`ans-${MAX_CHATS}`);
  });

  it("refreshes a chat's age when keepLoop updates an existing chat", () => {
    for (let i = 0; i < MAX_CHATS; i++) {
      keepLoop(trackId(`age-${i}`), makeEntry(`ans-${i}`));
    }
    // Touch the oldest entry so it becomes the newest.
    keepLoop("age-0", makeEntry("ans-0-refreshed"));
    keepLoop(trackId(`age-${MAX_CHATS}`), makeEntry(`ans-${MAX_CHATS}`));
    expect(recallLoop("age-0")?.answerId).toBe("ans-0-refreshed");
    expect(recallLoop("age-1")).toBeUndefined();
  });

  it("does not keep an entry larger than MAX_CHARS and removes the chat's previous entry", () => {
    const id = trackId("oversize-chat");
    keepLoop(id, makeEntry("small"));
    expect(recallLoop(id)?.answerId).toBe("small");

    keepLoop(id, makeEntry("big", {
      messages: [{ role: "user", content: "x".repeat(MAX_CHARS + 1) }],
    }));
    expect(recallLoop(id)).toBeUndefined();
  });

  it("completePairs drops incomplete trailing tool calls and partial tool results", () => {
    expect(completePairs([
      { role: "user", content: "u" },
      { role: "assistant", content: null, tool_calls: [{ id: "c1" }] },
    ])).toEqual([{ role: "user", content: "u" }]);

    expect(completePairs([
      { role: "user", content: "u" },
      { role: "assistant", content: null, tool_calls: [{ id: "c1" }, { id: "c2" }] },
      { role: "tool", tool_call_id: "c1", content: "ok" },
    ])).toEqual([{ role: "user", content: "u" }]);

    const full = [
      { role: "user", content: "u" },
      { role: "assistant", content: null, tool_calls: [{ id: "c1" }, { id: "c2" }] },
      { role: "tool", tool_call_id: "c1", content: "ok1" },
      { role: "tool", tool_call_id: "c2", content: "ok2" },
    ];
    expect(completePairs(full)).toEqual(full);
  });
});

describe("chat loop memory", () => {
  let server: Server;
  let base: string;
  let sandboxRoot: string;
  let round = 0;
  let bodies: any[] = [];
  let rawBodies: string[] = [];
  let modelsPayload: any = { data: [] };
  let handler: (round: number, body: any, res: any) => void = () => {};
  const tempDirs: string[] = [];
  const sessions: string[] = [];
  const track = (d: string) => { tempDirs.push(d); return d; };
  const trackSess = (id: string) => { sessions.push(id); return id; };

  beforeEach(async () => {
    round = 0;
    bodies = [];
    rawBodies = [];
    modelsPayload = {
      data: [
        { id: "local-test", context_length: 16000 },
        { id: "local-other", context_length: 16000 },
      ],
    };
    sandboxRoot = track(mkdtempSync(path.join(tmpdir(), "chat-loop-mem-sbx-")));
    process.env.VIBEOPS_SANDBOX_ROOT = sandboxRoot;
    resetSandboxUsageCache();
    CATALOG_CACHE.clear();
    server = createServer((req, res) => {
      let raw = "";
      req.on("data", (c: Buffer) => (raw += c));
      req.on("end", () => {
        if (req.method === "GET" && req.url?.includes("/models")) {
          res.writeHead(200, { "Content-Type": "application/json", Connection: "close" });
          res.end(JSON.stringify(modelsPayload));
          return;
        }
        if (req.method === "GET") {
          res.writeHead(404, { Connection: "close" });
          res.end();
          return;
        }
        round++;
        const body = raw ? JSON.parse(raw) : {};
        rawBodies.push(raw);
        bodies.push(body);
        handler(round, body, res);
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
    vi.spyOn(recallMod, "recallBlock").mockResolvedValue("");
  });

  afterEach(async () => {
    await new Promise((r) => server.close(r));
    while (sessions.length) forgetLoop(sessions.pop()!);
    vi.restoreAllMocks();
    await deleteSetting("chat.maxRounds");
    delete process.env.VIBEOPS_SANDBOX_ROOT;
    while (tempDirs.length) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });

  function mockLocalLane(contextTokens = 16000) {
    vi.spyOn(configMod, "loadRelayConfig").mockReturnValue({
      workdir: tmpdir(),
      agents: {
        loc: {
          cmd: ["node"],
          roles: ["work"],
          local: true,
          baseUrl: base,
          contextTokens,
          models: [
            { name: "local-test", tier: "free", quality: 1 },
            { name: "local-other", tier: "free", quality: 1 },
          ],
        },
      },
    });
  }

  async function runFirstTurnWithTool(actor: any, sessionId: string, text = "read note") {
    round = 0;
    bodies = [];
    rawBodies = [];
    handler = (r, body, res) => {
      if (body.stream === false) {
        res.writeHead(200, { "Content-Type": "application/json", Connection: "close" });
        res.end(JSON.stringify({ choices: [{ message: { content: "Compact summary." } }] }));
        return;
      }
      if (r === 1) {
        writeSse(res, {
          reasoning: "secret-thought-not-stored",
          toolCalls: [{ id: "tc1", name: "read_file", args: JSON.stringify({ path: "src/note.txt" }) }],
          usage: { prompt_tokens: 200, completion_tokens: 25 },
        });
      } else {
        writeSse(res, {
          content: "I read the note.",
          usage: { prompt_tokens: 260, completion_tokens: 15 },
        });
      }
    };
    await runTurn(actor, sessionId, text);
    const turn1LastRaw = rawBodies.at(-1)!;
    const turn1LastBody = bodies.at(-1)!;
    expect(hasToolMessages(turn1LastBody)).toBe(true);
    return { turn1LastRaw, turn1LastBody };
  }

  async function runFollowup(actor: any, sessionId: string, text = "follow up", model?: string, opts?: Parameters<typeof runTurn>[4]) {
    round = 0;
    bodies = [];
    rawBodies = [];
    handler = (_r, _b, res) => {
      writeSse(res, {
        content: "Follow-up answer.",
        usage: {
          prompt_tokens: 500,
          completion_tokens: 20,
          prompt_tokens_details: { cached_tokens: 420 },
        },
      });
    };
    await runTurn(actor, sessionId, text, model, opts);
    return { body: bodies[0], raw: rawBodies[0] };
  }

  async function setupSession(opts: { freedom?: "read" | "ask" | "free"; model?: string; dir?: string } = {}) {
    const dir = opts.dir ?? track(makeTempProjectDir());
    const proj = await makeProject(dir);
    const { actor } = await createActor({ name: uniq("lm"), kind: "human" });
    const sess = await store.createSession("loop-mem", opts.model ?? "loc::local-test", proj.id);
    trackSess(sess.id);
    await store.updateSessionRuntime(sess.id, { freedom: opts.freedom ?? "read" });
    mockLocalLane(16000);
    return { dir, proj, actor, sess };
  }

  it("second turn continues from first turn bytes", async () => {
    const { actor, sess } = await setupSession();
    const { turn1LastRaw, turn1LastBody } = await runFirstTurnWithTool(actor, sess.id);

    const kept = recallLoop(sess.id);
    expect(kept).toBeDefined();
    expect(JSON.stringify(kept!.messages)).not.toContain("secret-thought-not-stored");

    const { body: turn2Body, raw: turn2Raw } = await runFollowup(actor, sess.id, "now summarize what you read");

    // Prefix up to turn 1's last message entry matches byte-for-byte.
    const msgsMarker = '"messages":';
    const turn1MsgsPrefix = JSON.stringify(turn1LastBody.messages).slice(0, -1);
    const turn1Prefix = turn1LastRaw.slice(0, turn1LastRaw.indexOf(msgsMarker) + msgsMarker.length + turn1MsgsPrefix.length);
    expect(turn2Raw.startsWith(turn1Prefix)).toBe(true);
    expect(systemOf(turn2Body)).toBe(systemOf(turn1LastBody));
    expect(JSON.stringify(turn2Body.tools)).toBe(JSON.stringify(turn1LastBody.tools));
    expect(hasToolMessages(turn2Body)).toBe(true);
    expect(turn2Body.messages.at(-1)).toEqual({ role: "user", content: "now summarize what you read" });

    // Point 5: use.in counts only new tokens (prompt_tokens - cached_tokens).
    const msgs = await store.getMessages(sess.id);
    const lastAssistant = msgs.filter((m) => m.role === "assistant").at(-1)!;
    expect(lastAssistant.meta?.use?.in).toBe(80);
    expect(lastAssistant.meta?.use?.cached).toBe(420);
  });

  it("continues when only the model effort level changes", async () => {
    const { actor, sess } = await setupSession({ model: "loc::local-test#low" });
    const { turn1LastBody } = await runFirstTurnWithTool(actor, sess.id);

    const { body: turn2Body } = await runFollowup(actor, sess.id, "deeper check", "loc::local-test#high");
    expect(hasToolMessages(turn2Body)).toBe(true);
    expect(systemOf(turn2Body)).toBe(systemOf(turn1LastBody));
  });

  it("puts new memory block and /name skill text in front of the new user message without changing system", async () => {
    const dir = track(makeTempProjectDir());
    const skillDir = path.join(dir, ".claude", "skills", "quick-check");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(path.join(skillDir, "SKILL.md"), "---\nname: quick-check\ndescription: Quick check skill\n---\nSKILL_BODY_MARKER\n");

    // Outdated fixture: memory lines are compared by their "- [" form (the shape recall gives), so each fixture carries one.
    const recallSpy = vi.spyOn(recallMod, "recallBlock");
    recallSpy.mockResolvedValueOnce("- [global] MEM_TURN_1");
    const { actor, sess } = await setupSession({ dir });
    const { turn1LastBody } = await runFirstTurnWithTool(actor, sess.id);
    const turn1Sys = systemOf(turn1LastBody);
    expect(turn1Sys).not.toContain("MEM_TURN_1");
    expect(askedOf(turn1LastBody)).toContain("MEM_TURN_1");

    recallSpy.mockResolvedValueOnce("- [global] MEM_TURN_2");
    const { body: turn2Body } = await runFollowup(actor, sess.id, "/quick-check inspect");
    expect(hasToolMessages(turn2Body)).toBe(true);
    expect(systemOf(turn2Body)).toBe(turn1Sys);
    expect(systemOf(turn2Body)).not.toContain("MEM_TURN_2");
    expect(systemOf(turn2Body)).not.toContain("SKILL_BODY_MARKER");

    const lastUser = turn2Body.messages.at(-1);
    expect(lastUser.role).toBe("user");
    expect(lastUser.content).toContain("MEM_TURN_2");
    expect(lastUser.content).toContain("SKILL_BODY_MARKER");
    expect(lastUser.content.endsWith("\n\nThe owner's message:\n/quick-check inspect")).toBe(true);

    // The same memory again is not sent twice.
    recallSpy.mockResolvedValueOnce("- [global] MEM_TURN_2");
    const { body: turn3Body } = await runFollowup(actor, sess.id, "and now");
    expect(turn3Body.messages.at(-1).content).not.toContain("MEM_TURN_2");
  });

  it("two chats with the same model do not share a list", async () => {
    const { actor, sess: s1 } = await setupSession();
    const s2 = await store.createSession("loop-mem-2", "loc::local-test", s1.projectId);
    trackSess(s2.id);
    await store.updateSessionRuntime(s2.id, { freedom: "read" });

    await runFirstTurnWithTool(actor, s1.id, "chat one");
    const { body: s2Body } = await runFollowup(actor, s2.id, "chat two");
    expect(hasToolMessages(s2Body)).toBe(false);
    expect(JSON.stringify(s2Body.messages)).not.toContain("ALPHA_FILE_MARKER");
  });

  it("begins anew after another agent answered in between", async () => {
    const recallSpy = vi.spyOn(recallMod, "recallBlock").mockResolvedValueOnce("MEM_A");
    const { actor, sess } = await setupSession();
    await runFirstTurnWithTool(actor, sess.id);

    await store.appendMessage({ sessionId: sess.id, role: "assistant", body: "other agent reply", meta: { status: "ok" } });
    recallSpy.mockResolvedValueOnce("MEM_B");
    const { body } = await runFollowup(actor, sess.id);
    expect(hasToolMessages(body)).toBe(false);
    expect(askedOf(body)).toContain("MEM_B");
    expect(askedOf(body)).not.toContain("MEM_A");
  });

  it("begins anew on runTurn with replaceFrom (Edit or Try again)", async () => {
    const recallSpy = vi.spyOn(recallMod, "recallBlock").mockResolvedValueOnce("MEM_A");
    const { actor, sess } = await setupSession();
    await runFirstTurnWithTool(actor, sess.id);
    const firstUser = (await store.getMessages(sess.id)).find((m) => m.role === "user")!;

    recallSpy.mockResolvedValueOnce("MEM_B");
    const { body } = await runFollowup(actor, sess.id, "retried", undefined, { replaceFrom: firstUser.id });
    expect(hasToolMessages(body)).toBe(false);
    expect(askedOf(body)).toContain("MEM_B");
    expect(askedOf(body)).not.toContain("MEM_A");
  });

  it("begins anew after compactChat", async () => {
    const recallSpy = vi.spyOn(recallMod, "recallBlock").mockResolvedValueOnce("MEM_A");
    const { actor, sess } = await setupSession();
    for (let i = 0; i < 6; i++) {
      await store.appendMessage({
        sessionId: sess.id,
        role: i % 2 === 0 ? "user" : "assistant",
        body: `seed-${i}`,
        ...(i % 2 === 1 ? { meta: { status: "ok" as const } } : {}),
      });
    }
    await runFirstTurnWithTool(actor, sess.id);
    const res = await compactChat(sess.id);
    expect(res.ok).toBe(true);
    expect(recallLoop(sess.id)).toBeUndefined();

    recallSpy.mockResolvedValueOnce("MEM_B");
    const { body } = await runFollowup(actor, sess.id);
    expect(hasToolMessages(body)).toBe(false);
    expect(askedOf(body)).toContain("MEM_B");
    expect(askedOf(body)).not.toContain("MEM_A");
  });

  it("begins anew after undoLast, takeOver, updateFromBase, and discardChatCopy", async () => {
    const recallSpy = vi.spyOn(recallMod, "recallBlock");
    const { dir, actor, sess } = await setupSession({ freedom: "free" });
    const copy = await ensureChatCopy(sess.id);

    // undoLast
    recallSpy.mockResolvedValueOnce("MEM_UNDO_1");
    await runFirstTurnWithTool(actor, sess.id);
    writeFileSync(path.join(copy, "u.txt"), "undo\n");
    await checkpoint(sess.id, "u");
    await undoLast(sess.id);
    expect(recallLoop(sess.id)).toBeUndefined();
    recallSpy.mockResolvedValueOnce("MEM_UNDO_2");
    const afterUndo = await runFollowup(actor, sess.id);
    expect(hasToolMessages(afterUndo.body)).toBe(false);
    expect(askedOf(afterUndo.body)).toContain("MEM_UNDO_2");

    // updateFromBase
    recallSpy.mockResolvedValueOnce("MEM_UPD_1");
    await runFirstTurnWithTool(actor, sess.id);
    writeFileSync(path.join(dir, "base.txt"), "from base\n");
    git(dir, "add", ".");
    git(dir, "commit", "-m", "base change");
    await updateFromBase(sess.id);
    expect(recallLoop(sess.id)).toBeUndefined();
    recallSpy.mockResolvedValueOnce("MEM_UPD_2");
    const afterUpdate = await runFollowup(actor, sess.id);
    expect(hasToolMessages(afterUpdate.body)).toBe(false);
    expect(askedOf(afterUpdate.body)).toContain("MEM_UPD_2");

    // takeOver
    recallSpy.mockResolvedValueOnce("MEM_TAKE_1");
    await runFirstTurnWithTool(actor, sess.id);
    writeFileSync(path.join(copy, "t.txt"), "take\n");
    await checkpoint(sess.id, "t");
    await takeOver(sess.id);
    expect(recallLoop(sess.id)).toBeUndefined();
    recallSpy.mockResolvedValueOnce("MEM_TAKE_2");
    const afterTake = await runFollowup(actor, sess.id);
    expect(hasToolMessages(afterTake.body)).toBe(false);
    expect(askedOf(afterTake.body)).toContain("MEM_TAKE_2");

    // discardChatCopy
    await ensureChatCopy(sess.id);
    recallSpy.mockResolvedValueOnce("MEM_DISC_1");
    await runFirstTurnWithTool(actor, sess.id);
    await discardChatCopy(sess.id);
    expect(recallLoop(sess.id)).toBeUndefined();
    recallSpy.mockResolvedValueOnce("MEM_DISC_2");
    const afterDiscard = await runFollowup(actor, sess.id);
    expect(hasToolMessages(afterDiscard.body)).toBe(false);
    expect(askedOf(afterDiscard.body)).toContain("MEM_DISC_2");
  });

  it("begins anew when project, model name, or freedom group changes", async () => {
    const recallSpy = vi.spyOn(recallMod, "recallBlock");
    const { actor, sess } = await setupSession({ freedom: "read" });
    const otherProj = await makeProject(track(makeTempProjectDir()));

    // Different project
    recallSpy.mockResolvedValueOnce("MEM_P1");
    await runFirstTurnWithTool(actor, sess.id);
    await store.updateSessionRuntime(sess.id, { projectId: otherProj.id });
    recallSpy.mockResolvedValueOnce("MEM_P2");
    const afterProj = await runFollowup(actor, sess.id);
    expect(hasToolMessages(afterProj.body)).toBe(false);
    expect(askedOf(afterProj.body)).toContain("MEM_P2");

    // Different model name
    recallSpy.mockResolvedValueOnce("MEM_M1");
    await runFirstTurnWithTool(actor, sess.id);
    recallSpy.mockResolvedValueOnce("MEM_M2");
    const afterModel = await runFollowup(actor, sess.id, "other model", "loc::local-other");
    expect(hasToolMessages(afterModel.body)).toBe(false);
    expect(askedOf(afterModel.body)).toContain("MEM_M2");

    // Different freedom group (read vs working)
    await store.updateSessionRuntime(sess.id, { freedom: "read" });
    recallSpy.mockResolvedValueOnce("MEM_F1");
    await runFirstTurnWithTool(actor, sess.id);
    await store.updateSessionRuntime(sess.id, { freedom: "free" });
    recallSpy.mockResolvedValueOnce("MEM_F2");
    const afterFreedom = await runFollowup(actor, sess.id);
    expect(hasToolMessages(afterFreedom.body)).toBe(false);
    expect(askedOf(afterFreedom.body)).toContain("MEM_F2");
  });

  it("keeps complete pairs on a stopped turn so the next turn sends a valid request", async () => {
    const { actor, sess } = await setupSession({ freedom: "free" });
    const copy = await ensureChatCopy(sess.id);
    const pidFile = path.join(copy, "slow.pid");
    const cmd = `node -e "require('fs').writeFileSync('slow.pid', String(process.pid)); setTimeout(()=>{}, 60000)"`;

    handler = (r, _body, res) => {
      if (r === 1) {
        writeSse(res, {
          toolCalls: [{ id: "tc_done", name: "read_file", args: JSON.stringify({ path: "src/note.txt" }) }],
        });
      } else {
        writeSse(res, {
          toolCalls: [{ id: "tc_cut", name: "run", args: JSON.stringify({ command: cmd }) }],
        });
      }
    };

    const turnPromise = runTurn(actor, sess.id, "read then wait");
    const deadline = Date.now() + 5000;
    while (!existsSync(pidFile) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(existsSync(pidFile)).toBe(true);
    const childPid = Number(readFileSync(pidFile, "utf8").trim());
    stopTurn(sess.id);
    await turnPromise;
    const killDeadline = Date.now() + 5000;
    while (Date.now() < killDeadline) {
      try { process.kill(childPid, 0); } catch { break; }
      await new Promise((r) => setTimeout(r, 50));
    }

    const kept = recallLoop(sess.id);
    expect(kept).toBeDefined();
    expect(kept!.messages.some((m) => m.role === "tool" && m.tool_call_id === "tc_done")).toBe(true);
    expect(JSON.stringify(kept!.messages)).not.toContain("tc_cut");
    expect(kept!.messages.at(-1)?.role).toBe("tool");

    const { body: nextBody } = await runFollowup(actor, sess.id, "continue after stop");
    expect(nextBody.messages.some((m: any) => m.role === "tool" && m.tool_call_id === "tc_done")).toBe(true);
    expect(JSON.stringify(nextBody.messages)).not.toContain("tc_cut");
  });
});

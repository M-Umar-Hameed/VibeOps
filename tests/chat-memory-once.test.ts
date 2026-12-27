import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

const runAgentMock = vi.hoisted(() => vi.fn());
const recallBlockMock = vi.hoisted(() => vi.fn());
const configRef = vi.hoisted(() => ({ current: undefined as any }));

vi.mock("../src/relay/invoke.js", () => ({
  runAgent: (...args: any[]) => runAgentMock(...args),
  substituteCmd: (cmd: string[]) => cmd,
  killTree: () => {},
  dropTestHome: () => {},
}));

vi.mock("../src/relay/doctor.js", async (orig) => ({
  ...(await orig<typeof import("../src/relay/doctor.js")>()),
  mcpRegistration: vi.fn().mockResolvedValue({ registered: true, addCommand: "" }),
}));

vi.mock("../src/relay/config.js", async (orig) => ({
  ...(await orig<typeof import("../src/relay/config.js")>()),
  loadRelayConfig: () => configRef.current,
  resolveCmd: (agent: any) => agent.cmd,
}));

vi.mock("../src/services/recall.js", async (orig) => ({
  ...(await orig<typeof import("../src/services/recall.js")>()),
  recallBlock: (...args: any[]) => recallBlockMock(...args),
}));

import { db } from "../src/db/client.js";
import { projects, type Actor } from "../src/db/schema.js";
import { createActor } from "../src/services/actors.js";
import * as store from "../src/chat/store.js";
import { runTurn, setChatAgent } from "../src/chat/turns.js";
import { runChatTurn } from "../src/chat/agent.js";
import { CATALOG_CACHE } from "../src/chat/catalog.js";
import { forgetLoop } from "../src/chat/loop-memory.js";
import { LOOP_INSTRUCTIONS } from "../src/chat/loop.js";
import { UNTRUSTED_CLAUSE } from "../src/relay/prompts.js";
import { deleteNote, saveNote } from "../src/services/notes.js";
import { rulesInForce } from "../src/services/recall.js";

process.env.EMBED_PROVIDER = "fake";

const uniq = (p: string) => `${p}-${Date.now()}-${Math.random().toString(36).slice(2)}`;

// The blocks below have the shape formatRecall gives: a head line, then sections of "- [" lines.
const HEAD = "Memory (rules fire for: global only): evidence from prior work, verify against live state before acting;";
const KEEP = "- [global] RULE_KEEP_ME never call the vendor API from tests (owner)";
const DROP = "- [global] RULE_DROP_ME always name the branch in the report (owner)";
const DECISION = "- [global] DECISION_NEW_ONE. Rationale: the owner chose it";
const block = (...sections: string[]) => [HEAD, ...sections].join("\n");
const rules = (...lines: string[]) => ["Rules:", ...lines].join("\n");
const decisions = (...lines: string[]) => ["Decisions:", ...lines].join("\n");
const M1 = block(rules(KEEP, DROP));
const STILL_HOLDS = "(what you were given earlier in this chat still holds)";

describe("chat memory goes to a program session once", () => {
  const tempDirs: string[] = [];
  const calls: { userBody: string; resume?: string }[] = [];
  let claudeN = 0;
  let server: Server | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    calls.length = 0;
    claudeN = 0;
    CATALOG_CACHE.clear();
    configRef.current = {
      workdir: mkdtempSync(path.join(tmpdir(), "chat-once-wd-")),
      agents: {
        codex: { cmd: ["codex", "exec", "-C", "{workdir}", "--model", "{model}", "{prompt}"], roles: ["work"] },
      },
    };
    tempDirs.push(configRef.current.workdir);
  });

  afterEach(async () => {
    setChatAgent(runChatTurn);
    if (server) {
      await new Promise((r) => server!.close(r));
      server = undefined;
    }
    while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  // Fake Claude: a resumed session keeps its id. stale: a resume is refused, the next call starts a new session.
  function fakeClaude(stale = false) {
    setChatAgent(async (params) => {
      calls.push({ userBody: params.userBody, resume: params.resume });
      if (stale && params.resume) return { ok: false, text: "", error: "session not found" };
      return { ok: true, text: "ok", sessionId: params.resume ?? `claude-sess-${++claudeN}` };
    });
  }

  async function setup() {
    const dir = mkdtempSync(path.join(tmpdir(), "chat-once-proj-"));
    tempDirs.push(dir);
    const [proj] = await db.insert(projects).values({
      key: `F-${randomUUID().slice(0, 8).toUpperCase()}`,
      name: uniq("once-proj"),
      repoPath: dir,
    }).returning();
    const { actor } = await createActor({ name: uniq("once-actor"), kind: "human" });
    return { proj, actor };
  }

  function turn(actor: Actor, sessionId: string, body: string, memory: string, model?: string) {
    recallBlockMock.mockResolvedValueOnce(memory);
    return runTurn(actor, sessionId, body, model);
  }

  async function assistants(sessionId: string) {
    return (await store.getMessages(sessionId)).filter((m) => m.role === "assistant");
  }

  it("second message with the same rules brings no block", async () => {
    fakeClaude();
    const { proj, actor } = await setup();
    const sess = await store.createSession("once", "sonnet", proj.id, "read");

    await turn(actor, sess.id, "first question", M1);
    await turn(actor, sess.id, "second question", M1);

    expect(calls[0].userBody).toContain("RULE_KEEP_ME");
    expect(calls[1].userBody).toBe("second question");
    expect((await assistants(sess.id))[1].meta?.memory).toBeUndefined();
  });

  it("a new decision comes alone, and the block says what was given earlier still holds", async () => {
    fakeClaude();
    const { proj, actor } = await setup();
    const sess = await store.createSession("once decision", "sonnet", proj.id, "read");

    await turn(actor, sess.id, "first question", M1);
    await turn(actor, sess.id, "second question", block(rules(KEEP, DROP), decisions(DECISION)));

    expect(calls[1].userBody).toContain(DECISION);
    expect(calls[1].userBody).not.toContain("RULE_KEEP_ME");
    expect(calls[1].userBody).toContain(STILL_HOLDS);
    expect(calls[1].userBody).toContain(UNTRUSTED_CLAUSE);
    expect((await assistants(sess.id))[1].meta?.memory).toBe(1);
  });

  it("a rule removed between turns is named once as no longer valid", async () => {
    fakeClaude();
    const { proj, actor } = await setup();
    const sess = await store.createSession("once removed", "sonnet", proj.id, "read");

    await turn(actor, sess.id, "first question", M1);
    await turn(actor, sess.id, "second question", block(rules(KEEP)));
    await turn(actor, sess.id, "third question", block(rules(KEEP)));

    expect(calls[1].userBody).toContain(`No longer valid:\n${DROP}`);
    expect((await assistants(sess.id))[1].meta?.memory).toBe(1);
    expect(calls[2].userBody).toBe("third question");
  });

  it("a rule that does not fire for the next question still holds; it is named when it is deleted", async () => {
    fakeClaude();
    const { proj, actor } = await setup();
    const sess = await store.createSession("once in force", "sonnet", proj.id, "read");
    const rule = await saveNote(actor.id, { body: "RULE_FOR_TESTS_ONLY run one file at a time", kind: "rule", domain: "testing", scope: "project", refId: proj.id });
    const [LINE] = [...await rulesInForce(proj.id)].filter((l) => l.includes("RULE_FOR_TESTS_ONLY"));

    await turn(actor, sess.id, "first question", block(rules(KEEP, LINE)));
    await turn(actor, sess.id, "second question", block(rules(KEEP)));
    await turn(actor, sess.id, "third question", "");
    expect(calls[1].userBody).toBe("second question");
    expect(calls[2].userBody).not.toContain("RULE_FOR_TESTS_ONLY");

    await deleteNote(actor.id, rule.id, rule.version);
    await turn(actor, sess.id, "fourth question", block(rules(KEEP)));
    expect(calls[3].userBody).toContain(`No longer valid:\n${LINE}`);
  });

  it("a stale program session gets everything again: the refused resume is followed by a full retry", async () => {
    fakeClaude(true);
    const { proj, actor } = await setup();
    const sess = await store.createSession("once stale", "sonnet", proj.id, "read");

    await turn(actor, sess.id, "first question", M1);
    await turn(actor, sess.id, "second question", M1);
    await turn(actor, sess.id, "third question", M1);

    expect(calls[1].resume).toBe("claude-sess-1");
    expect(calls[1].userBody).toBe("second question");
    expect(calls[2].resume).toBeUndefined();
    expect(calls[2].userBody).toContain("RULE_KEEP_ME");
    expect(calls[3].resume).toBe("claude-sess-2");
    expect(calls[3].userBody).toBe("third question");
  });

  it("a resumed session that answers under a new id is not taken to hold the whole block", async () => {
    setChatAgent(async (params) => {
      calls.push({ userBody: params.userBody, resume: params.resume });
      return { ok: true, text: "ok", sessionId: params.resume ? "claude-sess-9" : "claude-sess-1" };
    });
    const { proj, actor } = await setup();
    const sess = await store.createSession("once new id", "sonnet", proj.id, "read");

    await turn(actor, sess.id, "first question", M1);
    await turn(actor, sess.id, "second question", M1);
    await turn(actor, sess.id, "third question", M1);

    expect(calls[1].userBody).toBe("second question");
    expect(calls[2].resume).toBe("claude-sess-9");
    expect(calls[2].userBody).toContain("RULE_KEEP_ME");
  });

  it("an edited message starts everything again", async () => {
    fakeClaude();
    const { proj, actor } = await setup();
    const sess = await store.createSession("once edit", "sonnet", proj.id, "read");

    await turn(actor, sess.id, "first question", M1);
    await turn(actor, sess.id, "second question", M1);
    const second = (await store.getMessages(sess.id)).filter((m) => m.role === "user")[1];
    recallBlockMock.mockResolvedValueOnce(M1);
    await runTurn(actor, sess.id, "second question, edited", undefined, { replaceFrom: second.id });

    expect(calls[1].userBody).toBe("second question");
    expect(calls[2].resume).toBeUndefined();
    expect(calls[2].userBody).toContain("RULE_KEEP_ME");
  });

  it("a Codex turn after a Claude turn carries the rules, and the next Codex turn goes on without them", async () => {
    fakeClaude();
    const { proj, actor } = await setup();
    const sess = await store.createSession("once lanes", "sonnet", proj.id, "read");
    const prompts: { prompt: string; resumed: boolean }[] = [];
    runAgentMock.mockImplementation(async (agent: any, prompt: string, _cwd: string, onData?: (s: string) => void) => {
      prompts.push({ prompt, resumed: agent.cmd.includes("resume") });
      const out = [
        JSON.stringify({ type: "thread.started", thread_id: "codex-thread-1" }),
        JSON.stringify({ type: "item.completed", item: { id: "m1", type: "agent_message", text: "ok" } }),
      ].join("\n") + "\n";
      onData?.(out);
      return { ok: true, output: out };
    });

    await turn(actor, sess.id, "first question", M1);
    await turn(actor, sess.id, "second question", M1, "codex::default");
    await turn(actor, sess.id, "third question", M1, "codex::default");

    expect(prompts).toHaveLength(2);
    expect(prompts[0].resumed).toBe(false);
    expect(prompts[0].prompt).toContain("RULE_KEEP_ME");
    expect(prompts[1].resumed).toBe(true);
    expect(prompts[1].prompt).toBe("third question");
  });

  it("two chats do not share what was sent", async () => {
    fakeClaude();
    const { proj, actor } = await setup();
    const a = await store.createSession("once a", "sonnet", proj.id, "read");
    const b = await store.createSession("once b", "sonnet", proj.id, "read");

    await turn(actor, a.id, "a first", M1);
    await turn(actor, b.id, "b first", M1);
    await turn(actor, a.id, "a second", M1);

    expect(calls[1].userBody).toContain("RULE_KEEP_ME");
    expect(calls[2].userBody).toBe("a second");
  });

  it("after forgetLoop (a restart or a compaction) the rules go out again", async () => {
    fakeClaude();
    const { proj, actor } = await setup();
    const sess = await store.createSession("once forget", "sonnet", proj.id, "read");

    await turn(actor, sess.id, "first question", M1);
    await turn(actor, sess.id, "second question", M1);
    expect(calls[1].userBody).toBe("second question");

    forgetLoop(sess.id);
    await turn(actor, sess.id, "third question", M1);
    expect(calls[2].userBody).toContain("RULE_KEEP_ME");
  });

  it("own loop sends a new decision alone and no block for unchanged rules", async () => {
    const reqs: any[] = [];
    server = createServer((req, res) => {
      let raw = "";
      req.on("data", (c: Buffer) => (raw += c));
      req.on("end", () => {
        if (req.method === "GET" && req.url?.includes("/models")) {
          res.writeHead(200, { "Content-Type": "application/json", Connection: "close" });
          res.end(JSON.stringify({ data: [{ id: "local-test", context_length: 16000 }] }));
          return;
        }
        if (req.method === "GET") {
          res.writeHead(404, { Connection: "close" });
          res.end();
          return;
        }
        reqs.push(JSON.parse(raw));
        res.writeHead(200, { "Content-Type": "text/event-stream", Connection: "close" });
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "ok" } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
      });
    });
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
    configRef.current.agents.loc = {
      cmd: ["node"],
      roles: ["work"],
      local: true,
      baseUrl: base,
      contextTokens: 16_000,
      models: [{ name: "local-test", tier: "free", quality: 1 }],
    };
    const { proj, actor } = await setup();
    const sess = await store.createSession("once loop", "loc::local-test", proj.id, "read");

    await turn(actor, sess.id, "first question", M1);
    await turn(actor, sess.id, "follow up", M1);
    await turn(actor, sess.id, "third question", block(rules(KEEP, DROP), decisions(DECISION)));

    expect(reqs[0].messages[0].content.startsWith(LOOP_INSTRUCTIONS)).toBe(true);
    expect(reqs[1].messages.at(-1).content).toBe("follow up");
    expect(reqs[2].messages.at(-1).content).toContain(DECISION);
    expect(reqs[2].messages.at(-1).content).not.toContain("RULE_KEEP_ME");
    const asst = await assistants(sess.id);
    expect(asst[1].meta?.memory).toBeUndefined();
    expect(asst[2].meta?.memory).toBe(1);
  });
});

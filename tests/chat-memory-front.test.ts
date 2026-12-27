import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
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
import { projects } from "../src/db/schema.js";
import { createActor } from "../src/services/actors.js";
import * as store from "../src/chat/store.js";
import { runTurn, setChatAgent } from "../src/chat/turns.js";
import { runChatTurn } from "../src/chat/agent.js";
import { CATALOG_CACHE } from "../src/chat/catalog.js";
import { LOOP_INSTRUCTIONS } from "../src/chat/loop.js";
import { UNTRUSTED_CLAUSE } from "../src/relay/prompts.js";

process.env.EMBED_PROVIDER = "fake";

const uniq = (p: string) => `${p}-${Date.now()}-${Math.random().toString(36).slice(2)}`;

function makeSkill(root: string, name: string, description: string, body: string) {
  const dir = path.join(root, ".claude", "skills", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`);
}

function writeSseToolCall(res: any, id: string, name: string, args: string) {
  res.writeHead(200, { "Content-Type": "text/event-stream", Connection: "close" });
  res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: args } }] } }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\n`);
  res.write("data: [DONE]\n\n");
  res.end();
}

function writeSse(res: any, content: string) {
  res.writeHead(200, { "Content-Type": "text/event-stream", Connection: "close" });
  res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content } }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
  res.write("data: [DONE]\n\n");
  res.end();
}

describe("chat memory and skills front", () => {
  const tempDirs: string[] = [];
  const track = (d: string) => { tempDirs.push(d); return d; };
  let server: Server | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    CATALOG_CACHE.clear();
    configRef.current = {
      workdir: track(mkdtempSync(path.join(tmpdir(), "chat-front-wd-"))),
      agents: {
        codex: { cmd: ["codex", "exec", "-C", "{workdir}", "--model", "{model}", "{prompt}"], roles: ["work"] },
        agy: { cmd: ["agy", "--model", "{model}", "--dangerously-skip-permissions"], roles: ["work"] },
      },
    };
  });

  afterEach(async () => {
    setChatAgent(runChatTurn);
    if (server) {
      await new Promise((r) => server!.close(r));
      server = undefined;
    }
    while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  async function projectWithSkill(skillName: string, skillBody: string) {
    const dir = track(mkdtempSync(path.join(tmpdir(), "chat-front-proj-")));
    makeSkill(dir, skillName, `Runs ${skillName}.`, skillBody);
    writeFileSync(path.join(dir, "AGENTS.md"), "PROJECT_INSTR_MARKER\n");
    const [proj] = await db.insert(projects).values({
      key: `F-${randomUUID().slice(0, 8).toUpperCase()}`,
      name: uniq("front-proj"),
      repoPath: dir,
    }).returning();
    const { actor } = await createActor({ name: uniq("front-actor"), kind: "human" });
    return { proj, actor, dir };
  }

  it("second message brings its own memory block and skill text on Claude (SDK lane)", async () => {
    const { proj, actor } = await projectWithSkill("deploy-now", "SKILL_BODY_TURN2");
    const sess = await store.createSession("claude front", "sonnet", proj.id, "read");

    const calls: { systemPrompt: string; userBody: string; resume?: string }[] = [];
    setChatAgent(async (params) => {
      calls.push({ systemPrompt: params.systemPrompt ?? "", userBody: params.userBody, resume: params.resume });
      return { ok: true, text: `reply-${calls.length}`, sessionId: "claude-sess-1" };
    });

    recallBlockMock.mockResolvedValueOnce("Memory:\n- [proj] MEM_TURN_ONE\n- [proj] MEM_EXTRA");
    await runTurn(actor, sess.id, "first question");

    recallBlockMock.mockResolvedValueOnce("Memory:\n- [proj] MEM_TURN_TWO");
    const q2 = "please run /deploy-now now";
    await runTurn(actor, sess.id, q2);

    expect(calls).toHaveLength(2);
    expect(calls[1].resume).toBe("claude-sess-1");
    expect(calls[0].systemPrompt).toBe(calls[1].systemPrompt);
    expect(calls[0].systemPrompt).not.toContain("MEM_TURN_ONE");
    expect(calls[1].systemPrompt).not.toContain("MEM_TURN_TWO");
    expect(calls[1].systemPrompt).not.toContain("SKILL_BODY_TURN2");
    expect(calls[0].userBody).toContain("MEM_TURN_ONE");
    expect(calls[1].userBody).toContain("MEM_TURN_TWO");
    expect(calls[1].userBody).toContain("SKILL_BODY_TURN2");
    expect(calls[1].userBody).toContain(UNTRUSTED_CLAUSE);
    expect(calls[1].userBody).toContain(`The owner's message:\n${q2}`);

    const msgs = await store.getMessages(sess.id);
    const user2 = msgs.filter((m) => m.role === "user")[1];
    const asst2 = msgs.filter((m) => m.role === "assistant")[1];
    expect(user2.body).toBe(q2);
    expect(asst2.meta?.memory).toBe(1);
  });

  it("a resumed Claude session gets only the memory it has not been given yet", async () => {
    const { proj, actor } = await projectWithSkill("quiet-skill", "QUIET_SKILL_BODY");
    const sess = await store.createSession("claude delta", "sonnet", proj.id, "read");

    const calls: { userBody: string; resume?: string }[] = [];
    setChatAgent(async (params) => {
      calls.push({ userBody: params.userBody, resume: params.resume });
      return { ok: true, text: `reply-${calls.length}`, sessionId: "claude-sess-delta" };
    });

    const memory = "Memory:\nRules:\n- [proj] DELTA_RULE_STAYS\nDecisions:\n- [proj] DELTA_DECISION_NEW";
    recallBlockMock.mockResolvedValueOnce("Memory:\nRules:\n- [proj] DELTA_RULE_STAYS");
    await runTurn(actor, sess.id, "first question");
    recallBlockMock.mockResolvedValueOnce(memory);
    await runTurn(actor, sess.id, "second question");
    recallBlockMock.mockResolvedValueOnce(memory);
    await runTurn(actor, sess.id, "third question");

    expect(calls).toHaveLength(3);
    expect(calls[0].userBody).toContain("DELTA_RULE_STAYS");
    expect(calls[1].resume).toBe("claude-sess-delta");
    expect(calls[1].userBody).toContain("DELTA_DECISION_NEW");
    expect(calls[1].userBody).toContain("(what you were given earlier in this chat still holds)");
    expect(calls[1].userBody).not.toContain("DELTA_RULE_STAYS");
    expect(calls[2].resume).toBe("claude-sess-delta");
    expect(calls[2].userBody).not.toContain("DELTA_");
    expect(calls[2].userBody).not.toContain("still holds");

    const msgs = await store.getMessages(sess.id);
    const asst = msgs.filter((m) => m.role === "assistant");
    expect(asst[0].meta?.memory).toBe(1);
    expect(asst[1].meta?.memory).toBe(1);
    expect(asst[2].meta?.memory).toBeUndefined();
  });

  it("second message brings its own memory block and skill text on Codex", async () => {
    const { proj, actor } = await projectWithSkill("check-codex", "CODEX_SKILL_TURN2");
    const sess = await store.createSession("codex front", "codex::default", proj.id, "read");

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

    recallBlockMock.mockResolvedValueOnce("Memory:\n- [proj] CODEX_MEM_ONE");
    await runTurn(actor, sess.id, "first question", "codex::default");

    recallBlockMock.mockResolvedValueOnce("Memory:\n- [proj] CODEX_MEM_TWO");
    const q2 = "run /check-codex please";
    await runTurn(actor, sess.id, q2, "codex::default");

    // Also run a fresh chat on the same project to verify the system prefix is byte-identical.
    const sess2 = await store.createSession("codex fresh", "codex::default", proj.id, "read");
    recallBlockMock.mockResolvedValueOnce("Memory:\n- [proj] CODEX_MEM_OTHER");
    await runTurn(actor, sess2.id, "different question", "codex::default");

    expect(prompts).toHaveLength(3);
    expect(prompts[0].resumed).toBe(false);
    expect(prompts[1].resumed).toBe(true);
    expect(prompts[0].prompt).toContain("CODEX_MEM_ONE");
    expect(prompts[1].prompt).toContain("CODEX_MEM_TWO");
    expect(prompts[1].prompt).toContain("CODEX_SKILL_TURN2");
    expect(prompts[1].prompt).toContain(`The owner's message:\n${q2}`);

    const sys1 = prompts[0].prompt.split('\n\n<UNTRUSTED label="memory">')[0];
    const sys3 = prompts[2].prompt.split('\n\n<UNTRUSTED label="memory">')[0];
    expect(sys1).toBe(sys3);
    expect(sys1).not.toContain("CODEX_MEM_ONE");
    expect(sys1).toContain("check-codex");

    const msgs = await store.getMessages(sess.id);
    expect(msgs.filter((m) => m.role === "user")[1].body).toBe(q2);
  });

  it("second message brings its own memory block and skill text on agy", async () => {
    const { proj, actor } = await projectWithSkill("check-agy", "AGY_SKILL_TURN2");
    const sess = await store.createSession("agy front", "agy::default", proj.id, "read");

    const prompts: { prompt: string; resumed: boolean }[] = [];
    runAgentMock.mockImplementation(async (agent: any, prompt: string, _cwd: string, onData?: (s: string) => void) => {
      prompts.push({ prompt, resumed: agent.cmd.includes("--conversation") });
      const out = [
        JSON.stringify({ event: "init", conversation_id: "agy-conv-1" }),
        JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", text_delta: "ok" } }),
        JSON.stringify({ event: "result", result: { status: "SUCCESS", conversation_id: "agy-conv-1", response: "ok" } }),
      ].join("\n") + "\n";
      onData?.(out);
      return { ok: true, output: out };
    });

    recallBlockMock.mockResolvedValueOnce("Memory:\n- [proj] AGY_MEM_ONE");
    await runTurn(actor, sess.id, "first question", "agy::default");

    recallBlockMock.mockResolvedValueOnce("Memory:\n- [proj] AGY_MEM_TWO");
    const q2 = "run /check-agy please";
    await runTurn(actor, sess.id, q2, "agy::default");

    const sess2 = await store.createSession("agy fresh", "agy::default", proj.id, "read");
    recallBlockMock.mockResolvedValueOnce("Memory:\n- [proj] AGY_MEM_OTHER");
    await runTurn(actor, sess2.id, "different question", "agy::default");

    expect(prompts).toHaveLength(3);
    expect(prompts[0].resumed).toBe(false);
    expect(prompts[1].resumed).toBe(true);
    expect(prompts[0].prompt).toContain("AGY_MEM_ONE");
    expect(prompts[1].prompt).toContain("AGY_MEM_TWO");
    expect(prompts[1].prompt).toContain("AGY_SKILL_TURN2");
    expect(prompts[1].prompt).toContain(`The owner's message:\n${q2}`);

    const sys1 = prompts[0].prompt.split('\n\n<UNTRUSTED label="memory">')[0];
    const sys3 = prompts[2].prompt.split('\n\n<UNTRUSTED label="memory">')[0];
    expect(sys1).toBe(sys3);
    expect(sys1).not.toContain("AGY_MEM_ONE");
    expect(sys1).toContain("check-agy");

    const msgs = await store.getMessages(sess.id);
    expect(msgs.filter((m) => m.role === "user")[1].body).toBe(q2);
  });

  it("own loop gives two chats of one project the same system text and drops meta.memory when unchanged", async () => {
    const { proj, actor } = await projectWithSkill("loop-skill", "LOOP_SKILL_BODY");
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
        writeSse(res, "ok");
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

    const sessA = await store.createSession("loop A", "loc::local-test", proj.id, "read");
    const sessB = await store.createSession("loop B", "loc::local-test", proj.id, "read");

    recallBlockMock.mockResolvedValueOnce("Memory:\n- [proj] LOOP_MEM_A");
    await runTurn(actor, sessA.id, "question one with /loop-skill");

    // Turn 2 on sessA with the exact same memory block: meta.memory should be unset because nothing new was sent.
    recallBlockMock.mockResolvedValueOnce("Memory:\n- [proj] LOOP_MEM_A");
    await runTurn(actor, sessA.id, "follow up question");

    recallBlockMock.mockResolvedValueOnce("Memory:\n- [proj] LOOP_MEM_B");
    await runTurn(actor, sessB.id, "completely different question");

    const sysA = reqs[0].messages[0].content as string;
    const sysA2 = reqs[1].messages[0].content as string;
    const sysB = reqs[2].messages[0].content as string;
    expect(sysA).toBe(sysA2);
    expect(sysA).toBe(sysB);
    expect(sysA.indexOf(LOOP_INSTRUCTIONS)).toBe(0);
    expect(sysA.indexOf("PROJECT_INSTR_MARKER")).toBeGreaterThan(sysA.indexOf(LOOP_INSTRUCTIONS));
    expect(sysA.indexOf("Available skills:")).toBeGreaterThan(sysA.indexOf("PROJECT_INSTR_MARKER"));
    expect(sysA).not.toContain("LOOP_MEM_A");
    expect(sysA).not.toContain("LOOP_SKILL_BODY");
    expect(reqs[0].messages.at(-1).content).toContain("LOOP_MEM_A");
    expect(reqs[0].messages.at(-1).content).toContain("LOOP_SKILL_BODY");
    expect(reqs[2].messages.at(-1).content).toContain("LOOP_MEM_B");

    const msgsA = await store.getMessages(sessA.id);
    const assts = msgsA.filter((m) => m.role === "assistant");
    expect(assts[0].meta?.memory).toBe(1);
    expect(assts[1].meta?.memory).toBeUndefined();
    expect(msgsA.filter((m) => m.role === "user")[0].body).toBe("question one with /loop-skill");
  });

  it("own loop sends memBlock to helper and resends changed project instructions on goOn", async () => {
    const { proj, actor, dir } = await projectWithSkill("helper-skill", "HELPER_SKILL_BODY");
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
        const body = JSON.parse(raw);
        reqs.push(body);
        if (reqs.length === 1) {
          writeSseToolCall(res, "hc1", "helper", JSON.stringify({ task: "inspect once", reading_only: true }));
        } else {
          writeSse(res, "done");
        }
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

    const sess = await store.createSession("helper and projInstr", "loc::local-test", proj.id, "read");

    recallBlockMock.mockResolvedValueOnce("Memory:\n- [proj] HELPER_RULE_MARKER");
    await runTurn(actor, sess.id, "run helper");

    // reqs[0]: main turn 1; reqs[1]: helper call; reqs[2]: main turn 1 final answer.
    expect(reqs.length).toBeGreaterThanOrEqual(3);
    const helperSys = reqs[1].messages[0].content as string;
    expect(helperSys).toContain(LOOP_INSTRUCTIONS);
    expect(helperSys).toContain("PROJECT_INSTR_MARKER");
    expect(helperSys).toContain("helper-skill");
    expect(helperSys).toContain("HELPER_RULE_MARKER");

    const mainSys1 = reqs[0].messages[0].content as string;
    const beforeTurn2 = reqs.length;

    // Change AGENTS.md before turn 2 (goOn branch).
    writeFileSync(path.join(dir, "AGENTS.md"), "PROJECT_INSTR_UPDATED_V2\n");
    recallBlockMock.mockResolvedValueOnce("Memory:\n- [proj] HELPER_RULE_MARKER");
    await runTurn(actor, sess.id, "second question after instr change");

    const turn2Req = reqs[beforeTurn2];
    expect(turn2Req.messages[0].content).toBe(mainSys1);
    expect(turn2Req.messages.at(-1).content).toContain("PROJECT_INSTR_UPDATED_V2");
    expect(turn2Req.messages.at(-1).content).toContain("The owner's message:\nsecond question after instr change");

    // Turn 3 with unchanged updated AGENTS.md does not resend it.
    const beforeTurn3 = reqs.length;
    recallBlockMock.mockResolvedValueOnce("Memory:\n- [proj] HELPER_RULE_MARKER");
    await runTurn(actor, sess.id, "third question same instr");
    const turn3Req = reqs[beforeTurn3];
    expect(turn3Req.messages.at(-1).content).not.toContain("PROJECT_INSTR_UPDATED_V2");
  });
});

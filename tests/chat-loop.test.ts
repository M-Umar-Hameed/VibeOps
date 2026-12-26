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
import { setSetting } from "../src/services/settings.js";
import * as configMod from "../src/relay/config.js";
import * as store from "../src/chat/store.js";
import { runTurn, stopTurn } from "../src/chat/turns.js";
import { ensureChatCopy } from "../src/chat/workspace.js";
import { answerQuestion } from "../src/chat/gate.js";
import { buildFileTools } from "../src/chat/file-tools.js";
import { LOOP_INSTRUCTIONS, loadProjectInstructions, cutResult, runAgentLoop } from "../src/chat/loop.js";
import { CATALOG_CACHE } from "../src/chat/catalog.js";

process.env.EMBED_PROVIDER = "fake";

const uniq = (prefix: string) => `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
const FAKE_KEY = "test_" + "key_part";

function makeTempProjectDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "chat-loop-proj-"));
  mkdirSync(path.join(dir, "src"), { recursive: true });
  writeFileSync(path.join(dir, "src", "math.mjs"), "export function add(a, b) {\n  return a - b;\n}\n");
  writeFileSync(path.join(dir, "src", "check.mjs"), [
    'import { add } from "./math.mjs";',
    'if (add(2, 3) !== 5) {',
    '  console.error("expected 5 got " + add(2, 3));',
    '  process.exit(1);',
    '}',
    'console.log("PASS");',
    '',
  ].join("\n"));
  const git = (...a: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { cwd: dir, stdio: "ignore" });
  git("init", "-b", "main");
  git("add", ".");
  git("commit", "-m", "start");
  return dir;
}

async function makeProject(repoPath: string) {
  const [p] = await db.insert(projects).values({
    key: `L-${randomUUID().slice(0, 8).toUpperCase()}`,
    name: uniq("loop-proj"),
    repoPath,
  }).returning();
  return p;
}

async function waitForQuestion(sessionId: string, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const qs = await store.listQuestions(sessionId);
    if (qs.length > 0) return qs[0];
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`timed out waiting for open question on ${sessionId}`);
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

function lastToolContent(body: any): string {
  const toolMsgs = (body.messages ?? []).filter((m: any) => m.role === "tool");
  return toolMsgs.at(-1)?.content ?? "";
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("chat agent loop", () => {
  let server: Server;
  let base: string;
  let round = 0;
  let bodies: any[] = [];
  let modelsPayload: any = { data: [] };
  let handler: (round: number, body: any, res: any) => void = () => {};
  const tempDirs: string[] = [];
  const track = (d: string) => { tempDirs.push(d); return d; };

  beforeEach(async () => {
    round = 0;
    bodies = [];
    modelsPayload = { data: [{ id: "local-test", context_length: 8000 }] };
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
        round++;
        const body = raw ? JSON.parse(raw) : {};
        bodies.push(body);
        handler(round, body, res);
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
  });

  afterEach(async () => {
    await new Promise((r) => server.close(r));
    vi.restoreAllMocks();
    await setSetting("chat.maxRounds", "100");
    while (tempDirs.length) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function mockLocalLane(contextTokens?: number) {
    vi.spyOn(configMod, "loadRelayConfig").mockReturnValue({
      workdir: tmpdir(),
      agents: {
        loc: {
          cmd: ["node"],
          roles: ["work"],
          local: true,
          baseUrl: base,
          ...(contextTokens ? { contextTokens } : {}),
          models: [{ name: "local-test", tier: "free", quality: 1 }],
        },
      },
    });
  }

  it("chat loop solves a task with a failed edit and a failed test run", async () => {
    const dir = track(makeTempProjectDir());
    const proj = await makeProject(dir);
    const { actor } = await createActor({ name: uniq("loop-solve"), kind: "human" });
    const sess = await store.createSession("fix add", "loc::local-test", proj.id);
    const copy = await ensureChatCopy(sess.id);
    await store.updateSessionRuntime(sess.id, { freedom: "free" });
    mockLocalLane(16000);

    const toolResults: string[] = [];
    handler = (r, body, res) => {
      if (r > 1) toolResults.push(lastToolContent(body));
      switch (r) {
        case 1:
          writeSse(res, {
            reasoning: "secret-thought-round-1",
            toolCalls: [{ id: "t1", name: "todo", args: JSON.stringify({ items: [{ text: "Fix add", state: "doing" }, { text: "Verify", state: "todo" }] }) }],
          });
          break;
        case 2:
          writeSse(res, {
            toolCalls: [{ id: "t2", name: "list_files", args: JSON.stringify({ path: ".", depth: 2 }) }],
          });
          break;
        case 3:
          writeSse(res, {
            toolCalls: [{ id: "t3", name: "search", args: JSON.stringify({ pattern: "function add", path: "src", glob: "*.mjs" }) }],
          });
          break;
        case 4:
          writeSse(res, {
            toolCalls: [{ id: "t4", name: "read_file", args: JSON.stringify({ path: "src/math.mjs", start: 1, end: 10 }) }],
          });
          break;
        case 5:
          // Deliberately wrong old text -> returns nearest lines.
          writeSse(res, {
            toolCalls: [{ id: "t5", name: "edit_file", args: JSON.stringify({ path: "src/math.mjs", edits: [{ old: "return a * b;", new: "return a + b;" }] }) }],
          });
          break;
        case 6:
          // First real edit: still wrong (a + b + 1) so the test fails.
          writeSse(res, {
            toolCalls: [{ id: "t6", name: "edit_file", args: JSON.stringify({ path: "src/math.mjs", edits: [{ old: "return a - b;", new: "return a + b + 1;" }] }) }],
          });
          break;
        case 7:
          writeSse(res, {
            toolCalls: [{ id: "t7", name: "write_file", args: JSON.stringify({ path: "src/note.txt", content: "fixed" }) }],
          });
          break;
        case 8:
          writeSse(res, {
            toolCalls: [{ id: "t8", name: "run", args: JSON.stringify({ command: "node src/check.mjs" }) }],
          });
          break;
        case 9:
          // Fix the off-by-one bug.
          writeSse(res, {
            toolCalls: [{ id: "t9", name: "edit_file", args: JSON.stringify({ path: "src/math.mjs", edits: [{ old: "return a + b + 1;", new: "return a + b;" }] }) }],
          });
          break;
        case 10:
          writeSse(res, {
            toolCalls: [{ id: "t10", name: "run", args: JSON.stringify({ command: "node src/check.mjs" }) }],
          });
          break;
        case 11:
          // First final answer after edits triggers the one-time check reminder.
          writeSse(res, { content: "Fixed add." });
          break;
        case 12:
          writeSse(res, { content: "Verified: node src/check.mjs printed PASS." });
          break;
      }
    };

    await runTurn(actor, sess.id, "Fix add in src/math.mjs and verify.");

    expect(round).toBe(12);
    // Tool outputs verified
    expect(toolResults[0]).toContain("[~] Fix add"); // todo
    expect(toolResults[1]).toContain("src/math.mjs"); // list_files
    expect(toolResults[2]).toContain("src/math.mjs:1:"); // search
    expect(toolResults[3]).toContain("1\texport function add"); // read_file
    expect(toolResults[4]).toContain("Nearest lines:"); // failed edit_file
    expect(toolResults[4]).toContain("return a - b;");
    expect(toolResults[5]).toContain("edited src/math.mjs"); // edit_file
    expect(toolResults[6]).toContain("wrote src/note.txt"); // write_file
    expect(toolResults[7]).toContain("expected 5 got 6"); // failed run
    expect(toolResults[7]).toContain("[exit 1]");
    expect(toolResults[8]).toContain("edited src/math.mjs"); // correction edit_file
    expect(toolResults[9]).toContain("PASS"); // passing run
    expect(toolResults[9]).toContain("[exit 0]");

    // Reminder was sent once after the first no-tool response.
    const reminderMsg = bodies[11].messages.at(-1);
    expect(reminderMsg.role).toBe("user");
    expect(reminderMsg.content).toContain("Check your work against the request");

    // Thinking is NOT sent back in later rounds, and IS recorded as a folded step.
    for (let i = 1; i < bodies.length; i++) {
      expect(JSON.stringify(bodies[i].messages)).not.toContain("secret-thought-round-1");
    }

    const msgs = await store.getMessages(sess.id);
    const assistant = msgs.find((m) => m.role === "assistant")!;
    expect(assistant.meta?.status).toBe("ok");
    expect(assistant.body).toContain("PASS");
    expect(assistant.meta?.steps?.some((s) => s.name === "thinking" && s.result?.includes("secret-thought-round-1"))).toBe(true);
    expect(readFileSync(path.join(copy, "src", "math.mjs"), "utf8")).toContain("return a + b;");
    expect(existsSync(path.join(copy, "src", "note.txt"))).toBe(true);
    // Original repo untouched.
    expect(readFileSync(path.join(dir, "src", "math.mjs"), "utf8")).toContain("return a - b;");
  });

  it("gate asks before an edit in freedom ask and after reading a foreign page in freedom edit", async () => {
    const dir = track(makeTempProjectDir());
    const proj = await makeProject(dir);
    const { actor } = await createActor({ name: uniq("loop-gate"), kind: "human" });
    mockLocalLane(8000);

    // Case 1: freedom = ask
    const sessAsk = await store.createSession("ask gate", "loc::local-test", proj.id);
    await ensureChatCopy(sessAsk.id);
    await store.updateSessionRuntime(sessAsk.id, { freedom: "ask" });

    handler = (r, _body, res) => {
      if (r === 1) {
        writeSse(res, { toolCalls: [{ id: "e1", name: "write_file", args: JSON.stringify({ path: "a.txt", content: "ok" }) }] });
      } else {
        writeSse(res, { content: "done" });
      }
    };

    const p1 = runTurn(actor, sessAsk.id, "write a.txt");
    const q1 = await waitForQuestion(sessAsk.id);
    expect(q1.tool).toBe("write_file");
    await answerQuestion(q1.id, { answer: "once" });
    await p1;

    // Case 2: freedom = edit + foreignRead mark -> still asks!
    const sessForeign = await store.createSession("foreign gate", "loc::local-test", proj.id);
    await ensureChatCopy(sessForeign.id);
    await store.updateSessionRuntime(sessForeign.id, { freedom: "edit" });
    await store.markForeign(sessForeign.id, "https://foreign.example");
    round = 0;

    const p2 = runTurn(actor, sessForeign.id, "write a.txt");
    const q2 = await waitForQuestion(sessForeign.id);
    expect(q2.tool).toBe("write_file");
    expect(q2.origins).toContain("https://foreign.example");
    await answerQuestion(q2.id, { answer: "once" });
    await p2;
  });

  it("repeated calls get a hint on the 3rd and end the turn on the 4th", async () => {
    const dir = track(makeTempProjectDir());
    const proj = await makeProject(dir);
    const { actor } = await createActor({ name: uniq("loop-repeat"), kind: "human" });
    const sess = await store.createSession("repeat test", "loc::local-test", proj.id);
    await ensureChatCopy(sess.id);
    await store.updateSessionRuntime(sess.id, { freedom: "free" });
    mockLocalLane(8000);

    handler = (_r, _body, res) => {
      writeSse(res, {
        toolCalls: [{ id: `c${round}`, name: "read_file", args: JSON.stringify({ path: "src/math.mjs" }) }],
      });
    };

    await runTurn(actor, sess.id, "loop forever");

    expect(round).toBe(4);
    expect(lastToolContent(bodies[3])).toContain("Hint:");
    const msgs = await store.getMessages(sess.id);
    const assistant = msgs.find((m) => m.role === "assistant")!;
    expect(assistant.body).toContain("Stopped: the same call repeated four times with the same result.");
  });

  it("stopping kills the running command process tree", async () => {
    const dir = track(makeTempProjectDir());
    const proj = await makeProject(dir);
    const { actor } = await createActor({ name: uniq("loop-stop"), kind: "human" });
    const sess = await store.createSession("stop cmd", "loc::local-test", proj.id);
    const copy = await ensureChatCopy(sess.id);
    await store.updateSessionRuntime(sess.id, { freedom: "free" });
    mockLocalLane(8000);

    const pidFile = path.join(copy, "child.pid");
    const cmd = `node -e "require('fs').writeFileSync('child.pid', String(process.pid)); setTimeout(()=>{}, 60000)"`;
    handler = (r, _body, res) => {
      if (r === 1) {
        writeSse(res, { toolCalls: [{ id: "r1", name: "run", args: JSON.stringify({ command: cmd }) }] });
      } else {
        writeSse(res, { content: "stopped" });
      }
    };

    const turnPromise = runTurn(actor, sess.id, "run long");
    const deadline = Date.now() + 5000;
    while (!existsSync(pidFile) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(existsSync(pidFile)).toBe(true);
    const childPid = Number(readFileSync(pidFile, "utf8").trim());
    expect(childPid).toBeGreaterThan(0);

    stopTurn(sess.id);
    await turnPromise;

    const killDeadline = Date.now() + 5000;
    while (isPidAlive(childPid) && Date.now() < killDeadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(isPidAlive(childPid)).toBe(false);
  });

  it("cuts oversized results to a quarter of the window keeping head and tail", async () => {
    const text = "HEAD_MARKER_" + "x".repeat(10000) + "_TAIL_MARKER";
    const cut = cutResult(text, 2000);
    expect(cut.length).toBeLessThanOrEqual(2000);
    expect(cut).toContain("HEAD_MARKER_");
    expect(cut).toContain("_TAIL_MARKER");
    expect(cut).toMatch(/\[\d+ characters left out\]/);
  });

  it("summarises at >80% window keeping goal, todo, and files touched, and emits the summary step", async () => {
    const dir = track(makeTempProjectDir());
    const proj = await makeProject(dir);
    const { actor } = await createActor({ name: uniq("loop-sum"), kind: "human" });
    const sess = await store.createSession("summary test", "loc::local-test", proj.id);
    await ensureChatCopy(sess.id);
    await store.updateSessionRuntime(sess.id, { freedom: "free" });
    mockLocalLane(1000);

    let sawSummaryRequest = false;
    let afterSummaryMessages: any[] = [];
    handler = (r, body, res) => {
      if (body.stream === false) {
        sawSummaryRequest = true;
        res.writeHead(200, { "Content-Type": "application/json", Connection: "close" });
        res.end(JSON.stringify({
          choices: [{
            message: {
              content: "- Goal: fix math\n- Done: inspected repo\n- Files touched: src/math.mjs\n- Open: run tests\n- Last test result: none",
            },
          }],
        }));
        return;
      }
      if (sawSummaryRequest && afterSummaryMessages.length === 0) {
        afterSummaryMessages = body.messages;
      }
      if (r === 1) {
        writeSse(res, {
          toolCalls: [{ id: "t1", name: "todo", args: JSON.stringify({ items: [{ text: "Fix math", state: "doing" }] }) }],
          usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
        });
      } else if (r === 2) {
        writeSse(res, {
          toolCalls: [{ id: "t2", name: "read_file", args: JSON.stringify({ path: "src/math.mjs" }) }],
          usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
        });
      } else if (r === 3) {
        writeSse(res, {
          toolCalls: [{ id: "t3", name: "list_files", args: JSON.stringify({ path: "." }) }],
          usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
        });
      } else if (r === 4) {
        // Trigger >80% of 1000 tokens -> summary runs after this round.
        writeSse(res, {
          toolCalls: [{ id: "t4", name: "search", args: JSON.stringify({ pattern: "add" }) }],
          usage: { prompt_tokens: 900, completion_tokens: 20, total_tokens: 920 },
        });
      } else {
        writeSse(res, { content: "all set" });
      }
    };

    await runTurn(actor, sess.id, "GOAL_KEEP_ME fix math");

    expect(sawSummaryRequest).toBe(true);
    const joined = JSON.stringify(afterSummaryMessages);
    expect(joined).toContain("Summary of the earlier part:");
    expect(joined).toContain("fix math");
    expect(joined).toContain("src/math.mjs");
    expect(joined).toContain("Current todo list:");
    expect(joined).toContain("Fix math");

    const msgs = await store.getMessages(sess.id);
    const assistant = msgs.find((m) => m.role === "assistant")!;
    expect(assistant.meta?.steps?.some((s) => s.name === "summary" && s.summary === "Earlier part summarised")).toBe(true);
  });

  it("enforces instruction and tool description token budgets and cuts project instructions for small windows", () => {
    expect(LOOP_INSTRUCTIONS.length / 4).toBeLessThan(900);

    const tools = buildFileTools({
      sessionId: "00000000-0000-0000-0000-000000000000",
      turnId: "t",
      copyDir: tmpdir(),
    });
    const schemaJson = JSON.stringify(
      tools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters })),
    );
    expect(schemaJson.length / 4).toBeLessThan(1200);

    const dir = track(mkdtempSync(path.join(tmpdir(), "chat-loop-instr-")));
    writeFileSync(path.join(dir, "CLAUDE.md"), "A".repeat(12000));
    const small = loadProjectInstructions(dir, 8000);
    expect(small.length).toBeLessThanOrEqual(6000);
    expect(small).toContain("cut to 1,500 tokens");
    const large = loadProjectInstructions(dir, 32000);
    expect(large.length).toBeGreaterThan(10000);
  });

  it("reads maxRounds from chat.maxRounds and handles unknown tools and broken JSON arguments", async () => {
    const dir = track(makeTempProjectDir());
    const proj = await makeProject(dir);
    const { actor } = await createActor({ name: uniq("loop-err"), kind: "human" });
    const sess = await store.createSession("errors and rounds", "loc::local-test", proj.id);
    await ensureChatCopy(sess.id);
    await store.updateSessionRuntime(sess.id, { freedom: "free" });
    await setSetting("chat.maxRounds", "3");
    mockLocalLane(8000);

    const toolReplies: string[] = [];
    handler = (r, body, res) => {
      if (r > 1) toolReplies.push(lastToolContent(body));
      if (r === 1) {
        writeSse(res, { toolCalls: [{ id: "u1", name: "no_such_tool", args: "{}" }] });
      } else if (r === 2) {
        writeSse(res, { toolCalls: [{ id: "b1", name: "edit_file", args: "{not-json" }] });
      } else {
        writeSse(res, { toolCalls: [{ id: "l1", name: "list_files", args: "{}" }] });
      }
    };

    await runTurn(actor, sess.id, "test errors");

    expect(round).toBe(3);
    expect(toolReplies[0]).toContain('unknown tool "no_such_tool"');
    expect(toolReplies[1]).toContain("invalid arguments for edit_file");
    const msgs = await store.getMessages(sess.id);
    const assistant = msgs.find((m) => m.role === "assistant")!;
    expect(assistant.meta?.error).toContain("exceeded 3 rounds");
  });

  it("accepts plain http direct runAgentLoop call without file tools (talk-only summary)", async () => {
    let sawSummary = false;
    handler = (r, body, res) => {
      if (body.stream === false) {
        sawSummary = true;
        res.writeHead(200, { "Content-Type": "application/json", Connection: "close" });
        res.end(JSON.stringify({ choices: [{ message: { content: "- Goal: chat\n- Done: talked" } }] }));
        return;
      }
      if (r === 1) {
        writeSse(res, { content: "hi", usage: { prompt_tokens: 900, completion_tokens: 10, total_tokens: 910 } });
      }
    };

    let summarised = false;
    const out = await runAgentLoop({
      baseUrl: base,
      apiKey: FAKE_KEY,
      model: "local-test",
      system: "short",
      messages: Array.from({ length: 10 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `msg ${i}` })),
      tools: [],
      extraTools: [],
      contextTokens: 1000,
      maxRounds: 5,
      onData: () => {},
      onSummary: () => { summarised = true; },
    });
    expect(out.ok).toBe(true);
    expect(sawSummary).toBe(true);
    expect(summarised).toBe(true);
  });
});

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
import { deleteSetting, setSetting } from "../src/services/settings.js";
import * as configMod from "../src/relay/config.js";
import * as store from "../src/chat/store.js";
import { runTurn, stopTurn } from "../src/chat/turns.js";
import { ensureChatCopy } from "../src/chat/workspace.js";
import { answerQuestion, decide, isSecretFile } from "../src/chat/gate.js";
import { turnEnv } from "../src/chat/agent.js";
import { buildFileTools, resolveRunShell } from "../src/chat/file-tools.js";
import {
  FORGE_INSTRUCTIONS,
  LOOP_INSTRUCTIONS,
  NO_PROGRESS_HINT,
  NO_PROGRESS_STOP_TEXT,
  WRITTEN_TOOL_NOTE,
  cutResult,
  runAgentLoop,
} from "../src/chat/loop.js";
import { formatStepSummary } from "../src/chat/work.js";
import { CATALOG_CACHE } from "../src/chat/catalog.js";
import { engine, EngineUnavailable } from "../src/local-llm/engine.js";
import * as engineCfgMod from "../src/local-llm/engine-config.js";
import * as workspaceMod from "../src/chat/workspace.js";
import { LOCAL_REASONING_BUDGETS } from "../src/relay/effort.js";
import { attachmentsDir } from "../src/api/forge-routes.js";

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
        // The context probes of a local lane ask GET /api/version, /api/ps and /props: they are not chat rounds.
        if (req.method === "GET") {
          res.writeHead(404, { Connection: "close" });
          res.end();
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
    await deleteSetting("chat.maxRounds");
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

  const plainLoop = (over: Partial<Parameters<typeof runAgentLoop>[0]> = {}) => runAgentLoop({
    baseUrl: base, apiKey: "", model: "local-test", local: true, system: "You are a helper.", messages: [{ role: "user", content: "explain" }],
    tools: [], extraTools: [], contextTokens: 8000, maxRounds: 5, onData: () => {}, ...over,
  });

  it("a tool run that the model only writes is marked as invented and asked again, once", async () => {
    const invented = "I check it.\n\n**Tool Use: bash**\ngit --version\n\n**Tool Result: bash**\ngit version 2.39.2\n";
    handler = (n, _b, res) => writeSse(res, { content: n === 1 ? invented : "I know no such option and did not check it." });
    const res = await plainLoop();
    expect(bodies[0].messages[0].content).toContain("You have no tools here");
    expect(bodies[0].tools).toBeUndefined();
    expect(bodies).toHaveLength(2);
    expect(bodies[1].messages.at(-1).content).toContain("did not run");
    expect(res.text).toContain(WRITTEN_TOOL_NOTE);
    expect(res.text.endsWith("I know no such option and did not check it.")).toBe(true);

    bodies = []; round = 0;
    handler = (_n, _b, res2) => writeSse(res2, { content: '[{ "id": "toolu_014YH2", "name": "grep" }]' });
    await plainLoop();
    expect(bodies).toHaveLength(2); // not for ever

    bodies = []; round = 0;
    handler = (_n, _b, res2) => writeSse(res2, { content: "The tool result shows that the use of a tool call: is fine." });
    await plainLoop();
    expect(bodies).toHaveLength(1);
  });

  it("a step names what was looked at, not the first line of it", () => {
    const step = (name: string, input: unknown, result: string) => formatStepSummary(name, input, { state: "ok", summary: result.split("\n")[0], result });
    expect(step("read_file", { path: "src/a.ts" }, "1\timport x")).toBe("src/a.ts");
    expect(step("read_file", { path: "src/a.ts", start: 40 }, "40\tx")).toBe("src/a.ts lines 40 to the end");
    expect(step("search", { pattern: "x|y", path: "src" }, "[read as a regular expression]\nsrc/a.ts:1: x\nsrc/b.ts:9: y")).toBe('"x|y" in src: 2 matches');
    expect(step("search", { pattern: "z" }, "no matches")).toBe('"z": no matches');
    expect(step("list_files", {}, "a/")).toBe(".");
    expect(step("web_search", { query: "newest vitest" }, "<UNTRUSTED>")).toBe('"newest vitest"');
    expect(step("web_read", { url: "https://example.com/a" }, "<UNTRUSTED>")).toBe("https://example.com/a");
  });

  it("search takes a|b for a regular expression when the plain text is not there", async () => {
    const dir = track(makeTempProjectDir());
    const search = buildFileTools({ allow: async () => ({ kind: "allow" }), copyDir: dir }).find((t) => t.name === "search")!;
    const both = await search.run({ pattern: "sub|add" });
    expect(both).toMatch(/^\[read as a regular expression\]\n/);
    expect(both).toContain("src/math.mjs:1:");
    expect(await search.run({ pattern: "PASS\\d|\\d\\) !== \\d", regex: true })).toContain("src/check.mjs:2:");
    expect(await search.run({ pattern: "nothing|nowhere" })).toBe("no matches");
    expect(await search.run({ pattern: "a - b" })).toBe("src/math.mjs:2:   return a - b;");
  });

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
    expect(assistant.meta?.changed).toEqual({ files: 2, additions: 2, deletions: 1 });
    expect(execFileSync("git", ["rev-parse", "HEAD"], { cwd: copy, encoding: "utf8" }).trim()).toBe(assistant.meta?.checkpoint);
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
    expect(q1.detail).toMatchObject({ kind: "write", path: "a.txt", exists: false, head: "ok" });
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

  it("enforces instruction and tool description token budgets", () => {
    expect(LOOP_INSTRUCTIONS.length / 4).toBeLessThan(900);
    expect(FORGE_INSTRUCTIONS.length / 4).toBeLessThan(500);

    const tools = buildFileTools({
      allow: async () => ({ kind: "allow" }),
      copyDir: tmpdir(),
    });
    const schemaJson = JSON.stringify(
      tools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters })),
    );
    expect(schemaJson.length / 4).toBeLessThan(1200);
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
    expect(assistant.meta?.error).toContain("Stopped after 3 rounds");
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

  async function runWithEdit(reminderAnswer: string) {
    handler = (r, _body, res) => {
      if (r === 1) writeSse(res, { toolCalls: [{ id: "c1", name: "edit_file", args: "{}" }] });
      else if (r === 2) writeSse(res, { content: "Done: changed a.txt." });
      else writeSse(res, { content: reminderAnswer });
    };
    const streamed: string[] = [];
    const out = await runAgentLoop({
      baseUrl: base,
      apiKey: FAKE_KEY,
      model: "local-test",
      system: "short",
      messages: [{ role: "user", content: "change it" }],
      tools: [{ name: "edit_file", description: "edit", parameters: {}, gated: false, run: async () => "edited a.txt" }],
      extraTools: [],
      contextTokens: 8000,
      maxRounds: 6,
      onData: (s) => streamed.push(s),
    });
    return { out, streamed };
  }

  it("an OK answer to the check reminder is neither streamed nor part of the text", async () => {
    for (const answer of ["OK", "Ok.", "OK!", "OK\n"]) {
      const { out, streamed } = await runWithEdit(answer);
      expect(bodies.at(-1).messages.at(-1).content).toContain("answer only with OK");
      expect(out.ok).toBe(true);
      expect(out.text).toBe("Done: changed a.txt.");
      expect(streamed.join("")).toBe("Done: changed a.txt.");
      bodies = [];
      round = 0;
    }
  });

  it("any other answer to the check reminder is shown", async () => {
    const { out, streamed } = await runWithEdit("OK, but the test for b.txt is missing.");
    expect(out.text).toBe("Done: changed a.txt.\n\nOK, but the test for b.txt is missing.");
    expect(streamed.join("")).toBe(out.text);
  });

  it("acquires and releases the local engine across ok, error, and stop, and reports EngineUnavailable", async () => {
    const dir = track(makeTempProjectDir());
    const proj = await makeProject(dir);
    const { actor } = await createActor({ name: uniq("loop-engine"), kind: "human" });
    mockLocalLane(8000);

    vi.spyOn(engineCfgMod, "readEngineLane").mockResolvedValue({ modelPath: "fake.gguf", idleMinutes: 5 });

    // Case 1: ok turn acquires and releases
    let acquired = 0;
    let released = 0;
    vi.spyOn(engine, "acquire").mockImplementation(async () => {
      acquired++;
      return () => { released++; };
    });
    handler = (_r, _body, res) => writeSse(res, { content: "ok" });
    const s1 = await store.createSession("eng ok", "loc::local-test", proj.id);
    await runTurn(actor, s1.id, "hi");
    expect(acquired).toBe(1);
    expect(released).toBe(1);

    // Case 2: model error still releases
    handler = (_r, _body, res) => {
      res.writeHead(500, { "Content-Type": "application/json", Connection: "close" });
      res.end(JSON.stringify({ error: { message: "boom" } }));
    };
    const s2 = await store.createSession("eng err", "loc::local-test", proj.id);
    await runTurn(actor, s2.id, "hi");
    expect(acquired).toBe(2);
    expect(released).toBe(2);

    // Case 3: stop still releases
    handler = (_r, _body, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "wait" } }] })}\n\n`);
    };
    const s3 = await store.createSession("eng stop", "loc::local-test", proj.id);
    const p3 = runTurn(actor, s3.id, "hi");
    await new Promise((r) => setTimeout(r, 80));
    stopTurn(s3.id);
    await p3;
    expect(acquired).toBe(3);
    expect(released).toBe(3);

    // Case 4: EngineUnavailable becomes the answer's error
    vi.spyOn(engine, "acquire").mockRejectedValue(new EngineUnavailable("start_failed", "out of memory"));
    const s4 = await store.createSession("eng fail", "loc::local-test", proj.id);
    await runTurn(actor, s4.id, "hi");
    const m4 = (await store.getMessages(s4.id)).find((m) => m.role === "assistant")!;
    expect(m4.meta?.status).toBe("failed");
    expect(m4.meta?.error).toContain("out of memory");
  });

  it("sends reasoning_budget_tokens and max_tokens for local lanes", async () => {
    const dir = track(makeTempProjectDir());
    const proj = await makeProject(dir);
    const { actor } = await createActor({ name: uniq("loop-budget"), kind: "human" });

    // Default max_tokens = min(16384, floor(contextTokens / 3))
    vi.spyOn(configMod, "loadRelayConfig").mockReturnValue({
      workdir: tmpdir(),
      agents: {
        loc: {
          cmd: ["node"],
          roles: ["work"],
          local: true,
          baseUrl: base,
          contextTokens: 9000,
          models: [{ name: "local-test", tier: "free", quality: 1 }],
        },
      },
    });
    handler = (_r, _body, res) => writeSse(res, { content: "done" });
    const s1 = await store.createSession("budget default", "loc::local-test#medium", proj.id);
    await runTurn(actor, s1.id, "think");
    expect(bodies[0].reasoning_budget_tokens).toBe(LOCAL_REASONING_BUDGETS.medium);
    expect(bodies[0].reasoning_effort).toBeUndefined();
    expect(bodies[0].max_tokens).toBe(3000);

    // Without a level a local model thinks a little, not without a limit
    bodies = [];
    const s0 = await store.createSession("budget none", "loc::local-test", proj.id);
    await runTurn(actor, s0.id, "think");
    expect(bodies[0].reasoning_budget_tokens).toBe(LOCAL_REASONING_BUDGETS.low);

    // Explicit maxTurnTokens overrides default; large context caps at 16384
    bodies = [];
    vi.spyOn(configMod, "loadRelayConfig").mockReturnValue({
      workdir: tmpdir(),
      agents: {
        loc: {
          cmd: ["node"],
          roles: ["work"],
          local: true,
          baseUrl: base,
          contextTokens: 100000,
          maxTurnTokens: 2048,
          models: [{ name: "local-test", tier: "free", quality: 1 }],
        },
      },
    });
    const s2 = await store.createSession("budget custom", "loc::local-test#high", proj.id);
    await runTurn(actor, s2.id, "think");
    expect(bodies[0].reasoning_budget_tokens).toBe(LOCAL_REASONING_BUDGETS.high);
    expect(bodies[0].max_tokens).toBe(2048);

    bodies = [];
    vi.spyOn(configMod, "loadRelayConfig").mockReturnValue({
      workdir: tmpdir(),
      agents: {
        loc: {
          cmd: ["node"],
          roles: ["work"],
          local: true,
          baseUrl: base,
          contextTokens: 100000,
          models: [{ name: "local-test", tier: "free", quality: 1 }],
        },
      },
    });
    const s3 = await store.createSession("budget cap", "loc::local-test#low", proj.id);
    await runTurn(actor, s3.id, "think");
    expect(bodies[0].reasoning_budget_tokens).toBe(LOCAL_REASONING_BUDGETS.low);
    expect(bodies[0].max_tokens).toBe(16_384);
  });

  it("edit_file handles CRLF files when old and new use plain LF over three lines", async () => {
    const dir = track(makeTempProjectDir());
    const proj = await makeProject(dir);
    const sess = await store.createSession("crlf edit", "loc::local-test", proj.id);
    const copy = await ensureChatCopy(sess.id);
    await store.updateSessionRuntime(sess.id, { freedom: "free" });

    const file = path.join(copy, "win.txt");
    writeFileSync(file, "line1\r\nline2\r\nline3\r\nline4\r\n");

    const tools = buildFileTools({
      allow: (tool, input) => decide({ sessionId: sess.id, turnId: "t-crlf", tool, input }),
      copyDir: copy,
    });
    const editTool = tools.find((t) => t.name === "edit_file")!;
    const out = await editTool.run({
      path: "win.txt",
      edits: [{ old: "line1\nline2\nline3", new: "first\nsecond\nextra\nthird" }],
    });
    expect(out).toContain("edited win.txt");
    expect(readFileSync(file, "utf8")).toBe("first\r\nsecond\r\nextra\r\nthird\r\nline4\r\n");
  });

  it("search and list_files use git, handle leading-dash patterns, respect depth, and hide secret files", async () => {
    const dir = track(makeTempProjectDir());
    writeFileSync(path.join(dir, ".gitignore"), "ignored.txt\n");
    writeFileSync(path.join(dir, "ignored.txt"), "should not appear --dash-pat\n");
    writeFileSync(path.join(dir, "flags.txt"), "use --dash-pat or -e here\n");
    writeFileSync(path.join(dir, ".env"), "TOP_SECRET_LINE --dash-pat\n");
    mkdirSync(path.join(dir, "a", "b", "c"), { recursive: true });
    writeFileSync(path.join(dir, "a", "b", "c", "deep.txt"), "deep\n");
    const git = (...a: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { cwd: dir, stdio: "ignore" });
    git("add", "-f", ".env");
    git("add", ".");
    git("commit", "-m", "more");

    expect(isSecretFile(".env")).toBe(true);
    const proj = await makeProject(dir);
    const sess = await store.createSession("git search", "loc::local-test", proj.id);
    const copy = await ensureChatCopy(sess.id);

    const tools = buildFileTools({
      allow: (tool, input) => decide({ sessionId: sess.id, turnId: "t-git", tool, input }),
      copyDir: copy,
    });
    const searchTool = tools.find((t) => t.name === "search")!;
    const listTool = tools.find((t) => t.name === "list_files")!;

    // Pattern beginning with -- is not treated as an option; .env is hidden even though tracked in git.
    const hitDash = await searchTool.run({ pattern: "--dash-pat" });
    expect(hitDash).toContain("flags.txt:1:");
    expect(hitDash).not.toContain(".env");
    expect(hitDash).not.toContain("TOP_SECRET_LINE");
    expect(hitDash).not.toContain("ignored.txt");

    // Pattern beginning with -e in regex mode is also safe.
    const hitE = await searchTool.run({ pattern: "-e", regex: true });
    expect(hitE).toContain("flags.txt:1:");

    // list_files excludes gitignored files and respects depth.
    const listed1 = await listTool.run({ path: ".", depth: 1 });
    expect(listed1).toContain("a/");
    expect(listed1).not.toContain("deep.txt");
    expect(listed1).not.toContain("ignored.txt");
    const listedDeep = await listTool.run({ path: ".", depth: 5 });
    expect(listedDeep).toContain("a/b/c/deep.txt");
  });

  it("run uses the gate-matching shell and names it in the description", () => {
    const shell = resolveRunShell();
    const tools = buildFileTools({
      allow: async () => ({ kind: "allow" }),
      copyDir: tmpdir(),
    });
    const runTool = tools.find((t) => t.name === "run")!;
    expect(runTool.description.toLowerCase()).toContain(shell.label.toLowerCase());
    if (process.platform === "win32") {
      expect(shell.bin.toLowerCase()).not.toContain("cmd.exe");
      if (shell.gateTool === "bash") {
        expect(shell.bin.toLowerCase()).toContain("git");
        expect(shell.bin.toLowerCase()).toContain("bash.exe");
      } else {
        expect(shell.bin.toLowerCase()).toContain("powershell");
      }
    } else {
      expect(shell.bin).toBe("sh");
      expect(shell.gateTool).toBe("bash");
    }
  });

  it("run strips VibeOps and secret env vars and ends background processes left running", async () => {
    for (const [k, v] of Object.entries({
      VIBEOPS_HOME: "LIVE-HOME-X", MY_API_KEY: "1", AUTH_TOKEN_EXTRA: "2", APP_SECRET_VAL: "3", DB_PASSWORD_X: "4",
      TEST_DATABASE_URL: "postgres://y", PORT: "8787", CLAUDE_CODE_OAUTH_TOKEN: "login", SAFE_VAR: "keep",
    })) vi.stubEnv(k, v);
    const cleaned = turnEnv("/w", false);
    expect(turnEnv("/w").CLAUDE_CODE_OAUTH_TOKEN).toBe("login");
    vi.unstubAllEnvs();
    for (const k of ["MY_API_KEY", "AUTH_TOKEN_EXTRA", "APP_SECRET_VAL", "DB_PASSWORD_X", "TEST_DATABASE_URL", "PORT", "CLAUDE_CODE_OAUTH_TOKEN"]) {
      expect(cleaned[k], k).toBeUndefined();
    }
    expect(cleaned.SAFE_VAR).toBe("keep");
    expect(cleaned.VIBEOPS_HOME).toContain("vibeops-worker-home-");

    const dir = track(makeTempProjectDir());
    const proj = await makeProject(dir);
    const sess = await store.createSession("run env bg", "loc::local-test", proj.id);
    const copy = await ensureChatCopy(sess.id);
    await store.updateSessionRuntime(sess.id, { freedom: "free" });
    const tools = buildFileTools({
      allow: (tool, input) => decide({ sessionId: sess.id, turnId: "t-run-env", tool, input }),
      copyDir: copy,
    });
    const runTool = tools.find((t) => t.name === "run")!;

    // Verify env stripping in live child process.
    const prevKey = process.env.MY_LOOP_TEST_KEY;
    const prevVibe = process.env.VIBEOPS_LOOP_TEST;
    process.env.MY_LOOP_TEST_KEY = "nope";
    process.env.VIBEOPS_LOOP_TEST = "nope";
    try {
      const envOut = await runTool.run({
        command: `node -e "console.log(JSON.stringify({k:process.env.MY_LOOP_TEST_KEY||'',v:process.env.VIBEOPS_LOOP_TEST||'',d:process.env.DATABASE_URL||''}))"`,
      });
      expect(envOut).toContain('"k":"","v":"","d":""');
    } finally {
      if (prevKey === undefined) delete process.env.MY_LOOP_TEST_KEY;
      else process.env.MY_LOOP_TEST_KEY = prevKey;
      if (prevVibe === undefined) delete process.env.VIBEOPS_LOOP_TEST;
      else process.env.VIBEOPS_LOOP_TEST = prevVibe;
    }

    // Verify background process left running is ended and reported.
    const shell = resolveRunShell();
    if (shell.gateTool === "bash") {
      const bgPidFile = path.join(copy, "bg.pid");
      const bgOut = await runTool.run({
        command: `node -e "require('fs').writeFileSync('bg.pid', String(process.pid)); setTimeout(()=>{}, 60000)" >/dev/null 2>&1 & sleep 0.25`,
      });
      expect(bgOut).toContain("background process ended");
      expect(existsSync(bgPidFile)).toBe(true);
      const bgPid = Number(readFileSync(bgPidFile, "utf8").trim());
      const deadline = Date.now() + 3000;
      while (isPidAlive(bgPid) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(isPidAlive(bgPid)).toBe(false);
    }
  });

  it("freedom read and failed copy both get the three reading tools, and failed copy begins with why", async () => {
    const dir = track(makeTempProjectDir());
    const proj = await makeProject(dir);
    const { actor } = await createActor({ name: uniq("loop-readonly"), kind: "human" });
    mockLocalLane(8000);

    // Case 1: freedom = "read" gets read_file, list_files, search only
    const sRead = await store.createSession("read only", "loc::local-test", proj.id);
    await store.updateSessionRuntime(sRead.id, { freedom: "read" });
    handler = (_r, _body, res) => writeSse(res, { content: "read ok" });
    await runTurn(actor, sRead.id, "inspect");
    const toolNamesRead = (bodies[0].tools ?? []).map((t: any) => t.function.name);
    expect(toolNamesRead).toContain("read_file");
    expect(toolNamesRead).toContain("list_files");
    expect(toolNamesRead).toContain("search");
    expect(toolNamesRead).not.toContain("edit_file");
    expect(toolNamesRead).not.toContain("write_file");
    expect(toolNamesRead).not.toContain("run");

    // Case 2: copy failure gets the three reading tools AND begins answer with reason
    bodies = [];
    vi.spyOn(workspaceMod, "ensureChatCopy").mockRejectedValue(new Error("disk is full"));
    const sFail = await store.createSession("copy fail", "loc::local-test", proj.id);
    await store.updateSessionRuntime(sFail.id, { freedom: "free" });
    handler = (_r, _body, res) => writeSse(res, { content: "still answered" });
    await runTurn(actor, sFail.id, "inspect");
    const toolNamesFail = (bodies[0].tools ?? []).map((t: any) => t.function.name);
    expect(toolNamesFail).toContain("read_file");
    expect(toolNamesFail).toContain("list_files");
    expect(toolNamesFail).toContain("search");
    expect(toolNamesFail).not.toContain("edit_file");
    expect(toolNamesFail).not.toContain("write_file");
    expect(toolNamesFail).not.toContain("run");
    const assistant = (await store.getMessages(sFail.id)).find((m) => m.role === "assistant")!;
    expect(assistant.body.split("\n")[0]).toContain("disk is full");
  });

  it("forwards message images and routes API chats without a project through the loop with summary", async () => {
    const { actor } = await createActor({ name: uniq("loop-api"), kind: "human" });
    await setSetting("openrouterApiKey", FAKE_KEY);
    vi.spyOn(configMod, "loadRelayConfig").mockReturnValue({
      workdir: tmpdir(),
      agents: {
        openrouter: { cmd: [], type: "http", baseUrl: base, keySetting: "openrouterApiKey", roles: [] },
      },
    });
    modelsPayload = { data: [{ id: "m-api", context_length: 1000, supported_parameters: ["tools"] }] };
    let sawSummary = false;
    handler = (_r, body, res) => {
      if (body.stream === false) {
        sawSummary = true;
        res.writeHead(200, { "Content-Type": "application/json", Connection: "close" });
        res.end(JSON.stringify({ choices: [{ message: { content: "- Goal: api chat" } }] }));
        return;
      }
      writeSse(res, {
        content: "saw it",
        usage: { prompt_tokens: 900, completion_tokens: 10, total_tokens: 910 },
      });
    };

    const sess = await store.createSession("api talk", "openrouter::m-api");
    for (let i = 0; i < 8; i++) {
      await store.appendMessage({ sessionId: sess.id, role: i % 2 ? "assistant" : "user", body: `turn ${i}` });
    }
    const attDir = attachmentsDir();
    mkdirSync(attDir, { recursive: true });
    const imgName = `${uniq("pic")}.png`;
    const imgFile = path.join(attDir, imgName);
    const imgBytes = Buffer.from("fake-png-bytes");
    writeFileSync(imgFile, imgBytes);
    try {
      await runTurn(actor, sess.id, `look ![pic](${imgName})`);
    } finally {
      rmSync(imgFile, { force: true });
    }

    const expectedUrl = `data:image/png;base64,${imgBytes.toString("base64")}`;
    const userMsg = bodies[0].messages.findLast((m: any) => m.role === "user");
    expect(Array.isArray(userMsg.content)).toBe(true);
    expect(userMsg.content.some((p: any) => p.type === "image_url" && p.image_url?.url === expectedUrl)).toBe(true);
    expect(sawSummary).toBe(true);
  });

  it("LOOP_INSTRUCTIONS includes owner language and ticket/take-over rules", () => {
    expect(LOOP_INSTRUCTIONS).toMatch(/language of the owner/i);
    expect(LOOP_INSTRUCTIONS).toMatch(/plan.*worker.*reviewer.*ticket/i);
    expect(LOOP_INSTRUCTIONS).toMatch(/taken it over/i);
  });

  it("local lane posts have no per-request timeout of their own", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    handler = (_r, _body, res) => {
      setTimeout(() => writeSse(res, { content: "slow ok" }), 60);
    };
    const out = await runAgentLoop({
      baseUrl: base,
      apiKey: "",
      model: "local-test",
      local: true,
      system: "",
      messages: [{ role: "user", content: "hi" }],
      tools: [],
      extraTools: [],
      contextTokens: 8000,
      maxRounds: 2,
      onData: () => {},
    });
    expect(out.ok).toBe(true);
    expect(out.text).toBe("slow ok");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("no-progress guard hints after 10 empty calls and stops after 20", async () => {
    const toolReplies: string[] = [];
    handler = (r, body, res) => {
      if (r > 1) toolReplies.push(lastToolContent(body));
      writeSse(res, {
        toolCalls: [{ id: `c${r}`, name: "run", args: JSON.stringify({ command: `echo step-${r}` }) }],
      });
    };

    const runMock = {
      name: "run",
      description: "run cmd",
      gated: true,
      parameters: { type: "object", properties: { command: { type: "string" } } },
      run: async () => "ok",
    };
    const editMock = {
      name: "edit_file",
      description: "edit file",
      gated: true,
      parameters: { type: "object", properties: { path: { type: "string" } } },
      run: async () => "edited a.txt (1 edit)",
    };

    const out = await runAgentLoop({
      baseUrl: base,
      apiKey: "",
      model: "local-test",
      local: true,
      system: "",
      messages: [{ role: "user", content: "fix it" }],
      tools: [runMock, editMock],
      extraTools: [],
      contextTokens: 8000,
      maxRounds: 30,
      onData: () => {},
    });

    expect(out.ended).toBe("repeat");
    expect(out.text).toContain(NO_PROGRESS_STOP_TEXT);
    expect(round).toBe(20);
    expect(toolReplies.slice(0, 9).every((t) => !t.includes(NO_PROGRESS_HINT))).toBe(true);
    expect(toolReplies[9]).toContain(NO_PROGRESS_HINT);
    expect(toolReplies.slice(10).every((t) => !t.includes(NO_PROGRESS_HINT))).toBe(true);
  });

  it("no-progress guard resets when a file is changed in between", async () => {
    const toolReplies: string[] = [];
    handler = (r, body, res) => {
      if (r > 1) toolReplies.push(lastToolContent(body));
      if (r === 8) {
        writeSse(res, { toolCalls: [{ id: `c${r}`, name: "edit_file", args: JSON.stringify({ path: "a.txt" }) }] });
      } else if (r <= 16) {
        writeSse(res, { toolCalls: [{ id: `c${r}`, name: "run", args: JSON.stringify({ command: `echo ${r}` }) }] });
      } else {
        writeSse(res, { content: "done" });
      }
    };

    const out = await runAgentLoop({
      baseUrl: base,
      apiKey: "",
      model: "local-test",
      local: true,
      system: "",
      messages: [{ role: "user", content: "fix it" }],
      tools: [
        { name: "run", description: "r", gated: true, parameters: {}, run: async () => "ok" },
        { name: "edit_file", description: "e", gated: true, parameters: {}, run: async () => "edited a.txt (1 edit)" },
      ],
      extraTools: [],
      contextTokens: 8000,
      maxRounds: 25,
      onData: () => {},
    });

    expect(out.ended).toBe("done");
    expect(toolReplies.every((t) => !t.includes(NO_PROGRESS_HINT))).toBe(true);
  });

  it("read-only tool sets without edit_file or write_file are exempt from the no-progress guard", async () => {
    const toolReplies: string[] = [];
    handler = (r, body, res) => {
      if (r > 1) toolReplies.push(lastToolContent(body));
      if (r <= 22) {
        writeSse(res, { toolCalls: [{ id: `c${r}`, name: "run", args: JSON.stringify({ command: `echo ${r}` }) }] });
      } else {
        writeSse(res, { content: "reviewed" });
      }
    };

    const out = await runAgentLoop({
      baseUrl: base,
      apiKey: "",
      model: "local-test",
      local: true,
      system: "",
      messages: [{ role: "user", content: "review it" }],
      tools: [
        { name: "run", description: "r", gated: true, parameters: {}, run: async () => "ok" },
        { name: "read_file", description: "rd", gated: false, parameters: {}, run: async () => "x" },
      ],
      extraTools: [],
      contextTokens: 8000,
      maxRounds: 25,
      onData: () => {},
    });

    expect(out.ended).toBe("done");
    expect(out.text).toBe("reviewed");
    expect(toolReplies.every((t) => !t.includes(NO_PROGRESS_HINT))).toBe(true);
  });

  it("summary keeps the first user message whole verbatim", async () => {
    const taskText = "TASK_FULL_TEXT: " + "keep-every-word-".repeat(20) + "END_TASK_MARKER";
    let afterSummary: any[] = [];
    let summarised = false;
    handler = (r, body, res) => {
      if (body.stream === false) {
        summarised = true;
        res.writeHead(200, { "Content-Type": "application/json", Connection: "close" });
        res.end(JSON.stringify({ choices: [{ message: { content: "- Goal: short summary only" } }] }));
        return;
      }
      if (summarised && !afterSummary.length) afterSummary = body.messages;
      if (r <= 4) {
        writeSse(res, {
          toolCalls: [{ id: `r${r}`, name: "read_file", args: JSON.stringify({ path: `f${r}` }) }],
          usage: { prompt_tokens: r === 4 ? 900 : 100, completion_tokens: 10, total_tokens: r === 4 ? 910 : 110 },
        });
      } else {
        writeSse(res, { content: "done" });
      }
    };

    const out = await runAgentLoop({
      baseUrl: base,
      apiKey: "",
      model: "local-test",
      local: true,
      system: "sys",
      messages: [{ role: "user", content: taskText }],
      tools: [{ name: "read_file", description: "rd", gated: false, parameters: {}, run: async () => "content" }],
      extraTools: [],
      contextTokens: 1000,
      maxRounds: 10,
      onData: () => {},
    });

    expect(out.ok).toBe(true);
    expect(summarised).toBe(true);
    const firstUserAfter = afterSummary.find((m) => m.role === "user");
    expect(firstUserAfter?.content).toBe(taskText);
    expect(afterSummary.some((m) => typeof m.content === "string" && m.content.startsWith("Summary of the earlier part:"))).toBe(true);
  });
});

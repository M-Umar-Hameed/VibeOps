import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { RelayAgent } from "../src/relay/config.js";
import * as configMod from "../src/relay/config.js";
import { refusedPart, runLoopAgent } from "../src/relay/loop-agent.js";
import { NO_PROGRESS_STOP_TEXT } from "../src/chat/loop.js";
import { engine, EngineUnavailable } from "../src/local-llm/engine.js";
import * as engineCfgMod from "../src/local-llm/engine-config.js";
import { setSetting } from "../src/services/settings.js";

process.env.EMBED_PROVIDER = "fake";

function writeSse(
  res: any,
  opts: { content?: string; reasoning?: string; toolCalls?: { id: string; name: string; args: string }[]; usage?: any },
) {
  res.writeHead(200, { "Content-Type": "text/event-stream", Connection: "close" });
  if (opts.reasoning) {
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: opts.reasoning } }] })}\n\n`);
  }
  if (opts.content) {
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: opts.content } }] })}\n\n`);
  }
  if (opts.toolCalls?.length) {
    opts.toolCalls.forEach((tc, index) => {
      res.write(`data: ${JSON.stringify({
        choices: [{ index: 0, delta: { tool_calls: [{ index, id: tc.id, type: "function", function: { name: tc.name, arguments: tc.args } }] } }],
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
  const msgs = Array.isArray(body?.messages) ? body.messages : [];
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i].role === "tool") return String(msgs[i].content ?? "");
  }
  return "";
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function makeSandbox(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "loop-agent-sbx-"));
  mkdirSync(path.join(dir, "src"), { recursive: true });
  writeFileSync(path.join(dir, "package.json"), JSON.stringify({
    name: "loop-agent-fixture",
    private: true,
    type: "module",
    scripts: { test: "node src/check.mjs" },
  }, null, 2));
  writeFileSync(path.join(dir, "src", "math.mjs"), "export function add(a, b) {\n  return a - b;\n}\n");
  writeFileSync(path.join(dir, "src", "check.mjs"), [
    'import { add } from "./math.mjs";',
    'if (add(2, 3) !== 5) {',
    '  console.error("expected 5 got " + add(2, 3));',
    '  process.exit(1);',
    '}',
    'console.log("PASS");',
  ].join("\n"));
  writeFileSync(path.join(dir, ".env"), "SECRET_TOKEN=" + "not_a_real_value\n");
  const git = (...a: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { cwd: dir, stdio: "ignore" });
  git("init", "-b", "main");
  git("add", ".");
  git("commit", "-m", "init");
  return dir;
}

describe("runLoopAgent", () => {
  let server: Server;
  let base = "";
  let round = 0;
  let bodies: any[] = [];
  let auth: (string | undefined)[] = [];
  let handler: (r: number, body: any, res: any) => void;
  const temps: string[] = [];

  const track = (dir: string) => {
    temps.push(dir);
    return dir;
  };

  const makeAgent = (extra?: Partial<RelayAgent>): RelayAgent => ({
    cmd: ["node"],
    roles: ["plan", "work", "review"],
    local: true,
    loop: "own",
    baseUrl: base,
    contextTokens: 8000,
    models: [{ name: "local-test", tier: "free", quality: 3 }],
    ...extra,
  });

  beforeEach(async () => {
    round = 0;
    bodies = [];
    auth = [];
    handler = (_r, _b, res) => writeSse(res, { content: "ok" });
    server = createServer((req, res) => {
      if (req.url === "/v1/models") {
        res.writeHead(200, { "Content-Type": "application/json", Connection: "close" });
        res.end(JSON.stringify({ data: [{ id: "local-test", context_length: 8000 }] }));
        return;
      }
      // The context probes of a local lane ask GET /api/version, /api/ps and /props: they are not chat rounds.
      if (req.method === "GET") {
        res.writeHead(404, { Connection: "close" });
        res.end();
        return;
      }
      let raw = "";
      req.on("data", (c) => { raw += c; });
      req.on("end", () => {
        round++;
        auth.push(req.headers.authorization);
        const body = JSON.parse(raw);
        bodies.push(body);
        handler(round, body, res);
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await new Promise<void>((r) => server.close(() => r()));
    for (const d of temps.splice(0)) {
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });

  it("work stage reads, edits, runs a test and reports", async () => {
    const sandbox = track(makeSandbox());
    const logDir = track(mkdtempSync(path.join(tmpdir(), "loop-agent-log-")));
    const logPath = path.join(logDir, "run.log");
    const streamed: string[] = [];

    handler = (r, body, res) => {
      if (r === 1) {
        writeSse(res, {
          reasoning: "Let me inspect math.mjs first.",
          toolCalls: [{ id: "c1", name: "read_file", args: JSON.stringify({ path: "src/math.mjs" }) }],
        });
      } else if (r === 2) {
        expect(lastToolContent(body)).toContain("return a - b;");
        writeSse(res, {
          content: "Fixing add",
          toolCalls: [{
            id: "c2",
            name: "edit_file",
            args: JSON.stringify({
              path: "src/math.mjs",
              edits: [{ old: "return a - b;", new: "return a + b;" }],
            }),
          }],
        });
      } else if (r === 3) {
        expect(lastToolContent(body)).toContain("edited src/math.mjs");
        writeSse(res, {
          toolCalls: [{ id: "c3", name: "run", args: JSON.stringify({ command: "npm test" }) }],
        });
      } else if (r === 4) {
        expect(lastToolContent(body)).toContain("PASS");
        writeSse(res, { content: "Fixed add.\nREPORT: changed src/math.mjs, npm test passed" });
      } else {
        writeSse(res, { content: "Confirmed: src/math.mjs returns a + b and npm test passes." });
      }
    };

    const res = await runLoopAgent(
      makeAgent({ write: true }),
      "Fix add in src/math.mjs and run npm test.",
      sandbox,
      { onData: (c) => streamed.push(c), logPath },
    );

    expect(res.ok).toBe(true);
    expect(readFileSync(path.join(sandbox, "src", "math.mjs"), "utf8")).toContain("return a + b;");
    expect(res.output).toContain("REPORT: changed src/math.mjs, npm test passed");

    const log = readFileSync(logPath, "utf8");
    expect(log).toContain("[thinking 30 chars]");
    expect(log).toContain("> read_file ");
    expect(log).toContain("> edit_file src/math.mjs +1 -1");
    expect(log).toContain("> run npm test exit 0");
    expect(streamed.join("")).toBe(log);
  });

  it("refuses paths outside the sandbox, secret files, and disallowed commands in one line", async () => {
    const sandbox = track(makeSandbox());
    const outsideDir = track(mkdtempSync(path.join(tmpdir(), "loop-agent-outside-")));
    const outsideFile = path.join(outsideDir, "other.txt");
    writeFileSync(outsideFile, "nope");

    const replies: string[] = [];
    handler = (r, body, res) => {
      if (r > 1) replies.push(lastToolContent(body));
      if (r === 1) {
        writeSse(res, { toolCalls: [{ id: "o1", name: "read_file", args: JSON.stringify({ path: outsideFile }) }] });
      } else if (r === 2) {
        writeSse(res, { toolCalls: [{ id: "s1", name: "read_file", args: JSON.stringify({ path: ".env" }) }] });
      } else if (r === 3) {
        writeSse(res, { toolCalls: [{ id: "g1", name: "write_file", args: JSON.stringify({ path: ".git/config", content: "bad" }) }] });
      } else if (r === 4) {
        writeSse(res, { toolCalls: [{ id: "c1", name: "run", args: JSON.stringify({ command: "node -e 1" }) }] });
      } else {
        writeSse(res, { content: "done" });
      }
    };

    const res = await runLoopAgent(makeAgent({ write: true }), "probe", sandbox);
    expect(res.ok).toBe(true);
    expect(replies).toHaveLength(4);
    for (const r of replies) {
      expect(r.trim().split(/\r?\n/)).toHaveLength(1);
      expect(r).toMatch(/^refused:/);
    }
    expect(replies[3]).toContain('"node -e 1" may not run here. Only these commands may run here:');
    expect(replies[3]).toContain("npm test");
    expect(replies[3]).toContain("npm run");
  });

  it("an allowed command may pass its output to a reading one, and nothing else gets through", () => {
    const allowed = ["npm test", "npx vitest", "npx tsc"];
    for (const ok of [
      "npm test", "npx vitest run a.test.ts 2>&1 | tail -20", "npx tsc --noEmit -p . && npx vitest run a.test.ts", "cat src/a.ts | head -5",
      "ls src; git diff | wc -l", "npm test 2>/dev/null | grep -c ok",
      'grep -n "title\\|Session," src/a.ts | head -30', "grep -rnE 'a|b;c && d' src", 'grep -n -A 20 "/api/x" src/a.ts', 'cat src/a.ts | grep -v "^//" | head',
    ]) expect(refusedPart(ok, allowed), ok).toBeUndefined();
    for (const bad of [
      "npm test && rm -rf src", "npm testing", "npx vitest | node -e 1", "cat a > b", "cat < b", "echo `id`", "echo $(id)", "npm test & node x", "npm test\nnode x",
      "cat /etc/passwd", "cat ../other/a.ts", "cat ~/.ssh/config", "head C:/Users/a.txt", "cat .env", "grep x --file=.env", "git push", "curl example.test",
      'grep "a" x; rm -rf src', 'grep "a\\"; rm -rf src "', "ls ' ; rm -rf src", 'ls "a" | node -e "1"', "grep -f '/etc/passwd' src/a.ts", "grep -rf '/etc/passwd' .", "grep 'x' /etc/passwd", "grep 'x' ../other",
    ]) expect(refusedPart(bad, allowed), bad).toBeDefined();
  });

  it("lanes that share an address are told apart by their models, and the time limit ends the stage", async () => {
    const sandbox = track(makeSandbox());
    const one = makeAgent({ write: true, timeoutMs: 700 }), two = { ...one, models: [{ name: "other", tier: "free" as const, quality: 1 }] };
    vi.spyOn(configMod, "loadRelayConfig").mockReturnValue({ workdir: tmpdir(), agents: { first: two, second: one } });
    vi.spyOn(engineCfgMod, "readEngineLane").mockResolvedValue({} as never);
    const acquire = vi.spyOn(engine, "acquire").mockResolvedValue(() => {});
    handler = () => {}; // never answers
    const started = Date.now();
    const res = await runLoopAgent(one, "wait", sandbox);
    expect(acquire).toHaveBeenCalledWith("second");
    expect(res).toMatchObject({ ok: false, timedOut: true });
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it("stop ends a running command and its process tree", async () => {
    const sandbox = track(makeSandbox());
    const pidFile = path.join(sandbox, "child.pid");
    let abortFn: (() => void) | undefined;

    const wallMod = await import("../src/relay/wall.js");
    vi.spyOn(wallMod, "loadWall").mockResolvedValue({ on: false, allowed: [] });

    handler = (r, _body, res) => {
      if (r === 1) {
        writeSse(res, {
          toolCalls: [{
            id: "hang",
            name: "run",
            args: JSON.stringify({
              command: `node -e "require('fs').writeFileSync('child.pid', String(process.pid)); setTimeout(()=>{}, 60000)"`,
            }),
          }],
        });
      } else {
        writeSse(res, { content: "should not reach" });
      }
    };

    const runPromise = runLoopAgent(makeAgent({ write: true }), "wait", sandbox, {
      onAbort: (fn) => { abortFn = fn; },
    });

    const deadline = Date.now() + 5000;
    while (!existsSync(pidFile) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(existsSync(pidFile)).toBe(true);
    const childPid = Number(readFileSync(pidFile, "utf8").trim());
    expect(isPidAlive(childPid)).toBe(true);

    abortFn?.();
    const res = await runPromise;
    expect(res.ok).toBe(false);

    const killDeadline = Date.now() + 4000;
    while (isPidAlive(childPid) && Date.now() < killDeadline) {
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(isPidAlive(childPid)).toBe(false);
  });

  it("acquires and releases engine on success, failure, and stop, and surfaces EngineUnavailable", async () => {
    const sandbox = track(makeSandbox());
    vi.spyOn(configMod, "loadRelayConfig").mockReturnValue({
      workdir: sandbox,
      agents: { loc: makeAgent() },
    });
    vi.spyOn(engineCfgMod, "readEngineLane").mockResolvedValue({ modelPath: "fake.gguf", idleMinutes: 5 });

    let acquired = 0;
    let released = 0;
    vi.spyOn(engine, "acquire").mockImplementation(async () => {
      acquired++;
      return () => { released++; };
    });

    // success
    handler = (_r, _b, res) => writeSse(res, { content: "ok" });
    const r1 = await runLoopAgent(makeAgent({ write: true }), "hi", sandbox);
    expect(r1.ok).toBe(true);
    expect(acquired).toBe(1);
    expect(released).toBe(1);

    // failure
    handler = (_r, _b, res) => {
      res.writeHead(500, { "Content-Type": "application/json", Connection: "close" });
      res.end(JSON.stringify({ error: { message: "boom" } }));
    };
    const r2 = await runLoopAgent(makeAgent({ write: true }), "hi", sandbox);
    expect(r2.ok).toBe(false);
    expect(acquired).toBe(2);
    expect(released).toBe(2);

    // stop
    let abortFn: (() => void) | undefined;
    handler = (_r, _b, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "wait" } }] })}\n\n`);
    };
    const p3 = runLoopAgent(makeAgent({ write: true }), "hi", sandbox, { onAbort: (fn) => { abortFn = fn; } });
    await new Promise((r) => setTimeout(r, 60));
    abortFn?.();
    const r3 = await p3;
    expect(r3.ok).toBe(false);
    expect(acquired).toBe(3);
    expect(released).toBe(3);

    // EngineUnavailable
    vi.spyOn(engine, "acquire").mockRejectedValue(new EngineUnavailable("start_failed", "out of memory"));
    const r4 = await runLoopAgent(makeAgent({ write: true }), "hi", sandbox);
    expect(r4.ok).toBe(false);
    expect(r4.output).toContain("out of memory");
  });

  it("a local server that asks for a key gets the saved one, another gets none", async () => {
    const sandbox = track(makeSandbox());
    const keySetting = `test.localKey.${Date.now()}`;
    await setSetting(keySetting, "local" + "-upstream-key");
    await runLoopAgent(makeAgent({ keySetting }), "do this", sandbox);
    await runLoopAgent(makeAgent(), "do this", sandbox);
    expect(auth[0]).toBe("Bearer local" + "-upstream-key");
    expect(auth[1] ?? "").not.toContain("upstream");
  });

  it("plan and review stages do not receive edit_file, write_file, or todo", async () => {
    const sandbox = track(makeSandbox());
    handler = (_r, _b, res) => writeSse(res, { content: "VERDICT: PASS" });

    const res = await runLoopAgent(makeAgent({ write: false }), "review this", sandbox);
    expect(res.ok).toBe(true);
    const names = (bodies[0].tools ?? []).map((t: any) => t.function.name);
    expect(names).toContain("read_file");
    expect(names).toContain("list_files");
    expect(names).toContain("search");
    expect(names).toContain("run");
    expect(names).not.toContain("edit_file");
    expect(names).not.toContain("write_file");
    expect(names).not.toContain("todo");
  });

  it("defaults effort to medium for plan and low for work/review when unspecified", async () => {
    const sandbox = track(makeSandbox());
    handler = (_r, _b, res) => writeSse(res, { content: "ok" });

    await runLoopAgent(makeAgent({ stage: "plan", write: false }), "plan this", sandbox);
    expect(bodies[0].reasoning_budget_tokens).toBe(4096);

    await runLoopAgent(makeAgent({ stage: "work", write: true }), "do this", sandbox);
    expect(bodies[1].reasoning_budget_tokens).toBe(1024);

    await runLoopAgent(makeAgent({ stage: "review", write: false }), "review this", sandbox);
    expect(bodies[2].reasoning_budget_tokens).toBe(1024);

    await runLoopAgent(makeAgent({ stage: "plan", write: false }), "plan high", sandbox, { model: "local-test#high" });
    expect(bodies[3].reasoning_budget_tokens).toBe(16384);
  });

  it("restarts a work step once with empty history when it stops for no progress without changing files", async () => {
    const sandbox = track(makeSandbox());
    let attempt = 1;
    let firstRoundOfAttempt2: any = null;
    handler = (r, body, res) => {
      if (attempt === 1) {
        if (r === 20) attempt = 2;
        writeSse(res, {
          toolCalls: [{ id: `p${r}`, name: "run", args: JSON.stringify({ command: `echo probe-${r}` }) }],
        });
        return;
      }
      if (!firstRoundOfAttempt2) {
        firstRoundOfAttempt2 = body.messages;
        writeSse(res, {
          toolCalls: [{
            id: "fix1",
            name: "edit_file",
            args: JSON.stringify({
              path: "src/math.mjs",
              edits: [{ old: "return a - b;", new: "return a + b;" }],
            }),
          }],
        });
        return;
      }
      writeSse(res, { content: "REPORT: fixed after retry" });
    };

    const res = await runLoopAgent(makeAgent({ write: true }), "Fix math.mjs", sandbox);
    expect(res.ok).toBe(true);
    expect(res.output).not.toContain(NO_PROGRESS_STOP_TEXT);
    expect(res.output).toContain("REPORT: fixed after retry");
    expect(readFileSync(path.join(sandbox, "src", "math.mjs"), "utf8")).toContain("return a + b;");
    // Fresh empty history: system + single user message starting with the restart sentence.
    expect(firstRoundOfAttempt2).toHaveLength(2);
    expect(firstRoundOfAttempt2[1].role).toBe("user");
    expect(firstRoundOfAttempt2[1].content).toBe("You made no change in the last attempt. Make the first change now. Fix math.mjs");
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { RelayAgent } from "../src/relay/config.js";
import { runLoopAgent } from "../src/relay/loop-agent.js";
import { STAGE_TOOLS, withStageTools } from "../src/relay/stage-tools.js";
import * as serverMod from "../src/mcp/server.js";
import { createActor } from "../src/services/actors.js";
import { createProject } from "../src/services/projects.js";
import { saveNote } from "../src/services/notes.js";

process.env.EMBED_PROVIDER = "fake";

function writeSse(res: any, opts: { content?: string; toolCalls?: { id: string; name: string; args: string }[] }) {
  res.writeHead(200, { "Content-Type": "text/event-stream", Connection: "close" });
  if (opts.content) {
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: opts.content } }] })}\n\n`);
  }
  (opts.toolCalls ?? []).forEach((tc, index) => {
    res.write(`data: ${JSON.stringify({
      choices: [{ index: 0, delta: { tool_calls: [{ index, id: tc.id, type: "function", function: { name: tc.name, arguments: tc.args } }] } }],
    })}\n\n`);
  });
  res.write(`data: ${JSON.stringify({
    choices: [{ index: 0, delta: {}, finish_reason: opts.toolCalls?.length ? "tool_calls" : "stop" }],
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

const toolNames = (body: any): string[] => (body?.tools ?? []).map((t: any) => t.function.name);

function makeSandbox(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "stage-tools-sbx-"));
  mkdirSync(path.join(dir, "src"), { recursive: true });
  writeFileSync(path.join(dir, "src", "math.mjs"), "export function add(a, b) {\n  return a - b;\n}\n");
  const git = (...a: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { cwd: dir, stdio: "ignore" });
  git("init", "-b", "main");
  git("add", ".");
  git("commit", "-m", "init");
  return dir;
}

const stamp = () => `${Date.now()}-${Math.random().toString(36).slice(2)}`;

// Two projects, one note each; both notes carry the same marker, so only the project scope tells them apart.
async function seed() {
  const { actor } = await createActor({ name: `stage-tools-${stamp()}`, kind: "agent" });
  const projA = await createProject({ key: `stg-a-${stamp()}`, name: "Stage A" });
  const projB = await createProject({ key: `stg-b-${stamp()}`, name: "Stage B" });
  const marker = `stgmark${stamp().replace(/\W/g, "")}`;
  const bodyA = `${marker} alpha`;
  const bodyB = `${marker} beta`;
  await saveNote(actor.id, { body: bodyA, scope: "project", refId: projA.id });
  await saveNote(actor.id, { body: bodyB, scope: "project", refId: projB.id });
  return { projectId: projA.id, marker, bodyA, bodyB };
}

describe("forge stage tools in the own loop", () => {
  let server: Server;
  let base = "";
  let round = 0;
  let bodies: any[] = [];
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
    handler = (_r, _b, res) => writeSse(res, { content: "ok" });
    server = createServer((req, res) => {
      if (req.url === "/v1/models") {
        res.writeHead(200, { "Content-Type": "application/json", Connection: "close" });
        res.end(JSON.stringify({ data: [{ id: "local-test", context_length: 8000 }] }));
        return;
      }
      if (req.method === "GET") {
        res.writeHead(404, { Connection: "close" });
        res.end();
        return;
      }
      let raw = "";
      req.on("data", (c) => { raw += c; });
      req.on("end", () => {
        round++;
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

  it("plan and review get exactly the seven tools beside the file tools", async () => {
    const { projectId } = await seed();
    const sandbox = track(makeSandbox());
    handler = (_r, _b, res) => writeSse(res, { content: "VERDICT: PASS" });
    for (const stage of ["plan", "review"] as const) {
      bodies = [];
      await runLoopAgent(makeAgent({ stage, write: false }), "look", sandbox);
      const fileOnly = toolNames(bodies[0]);
      bodies = [];
      await runLoopAgent(makeAgent({ stage, write: false, stageScope: { projectId } }), "look", sandbox);
      expect(toolNames(bodies[0]).sort(), stage).toEqual([...fileOnly, ...STAGE_TOOLS].sort());
    }
  });

  it("search_knowledge without a project finds the ticket's project and not another", async () => {
    const { projectId, marker, bodyA, bodyB } = await seed();
    const sandbox = track(makeSandbox());
    let found = "";
    handler = (r, body, res) => {
      if (r === 1) {
        writeSse(res, { toolCalls: [{ id: "k1", name: "search_knowledge", args: JSON.stringify({ query: marker }) }] });
      } else {
        found = lastToolContent(body);
        writeSse(res, { content: "done" });
      }
    };
    await runLoopAgent(makeAgent({ stage: "plan", write: false, stageScope: { projectId } }), "look", sandbox);
    expect(found).toContain(bodyA);
    expect(found).not.toContain(bodyB);
  });

  it("a tool outside the seven does not exist in the own loop", async () => {
    const { projectId } = await seed();
    const sandbox = track(makeSandbox());
    let answer = "";
    handler = (r, body, res) => {
      if (r === 1) {
        writeSse(res, { toolCalls: [{ id: "c1", name: "create_ticket", args: JSON.stringify({ projectId, title: "x" }) }] });
      } else {
        answer = lastToolContent(body);
        writeSse(res, { content: "done" });
      }
    };
    await runLoopAgent(makeAgent({ stage: "plan", write: false, stageScope: { projectId } }), "look", sandbox);
    expect(answer).toContain('unknown tool "create_ticket"');
  });

  it("the work stage gets none of the seven", async () => {
    const { projectId } = await seed();
    const sandbox = track(makeSandbox());
    handler = (_r, _b, res) => writeSse(res, { content: "REPORT: ok" });
    await runLoopAgent(makeAgent({ stage: "work", write: true, stageScope: { projectId } }), "do", sandbox);
    expect(toolNames(bodies[0]).filter((n) => STAGE_TOOLS.has(n))).toEqual([]);
  });

  it("a stage without stageScope gets none of the seven", async () => {
    handler = (_r, _b, res) => writeSse(res, { content: "VERDICT: PASS" });
    const sandbox = track(makeSandbox());
    await runLoopAgent(makeAgent({ stage: "plan", write: false }), "look", sandbox);
    expect(toolNames(bodies[0]).filter((n) => STAGE_TOOLS.has(n))).toEqual([]);
  });

  it("a stop closes the knowledge server and client", async () => {
    const { projectId } = await seed();
    const sandbox = track(makeSandbox());
    const serverClose = vi.spyOn(McpServer.prototype, "close");
    const clientClose = vi.spyOn(Client.prototype, "close");
    handler = () => {}; // never answers
    let abortFn: (() => void) | undefined;
    const run = runLoopAgent(makeAgent({ stage: "plan", write: false, stageScope: { projectId } }), "wait", sandbox, {
      onAbort: (fn) => { abortFn = fn; },
    });
    const deadline = Date.now() + 5000;
    while (bodies.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(bodies.length).toBeGreaterThan(0);
    abortFn?.();
    await run;
    expect(serverClose).toHaveBeenCalledTimes(1);
    expect(clientClose).toHaveBeenCalledTimes(1);
  });

  it("a server that cannot be built leaves the stage running with one log line", async () => {
    const { projectId } = await seed();
    const sandbox = track(makeSandbox());
    const logDir = track(mkdtempSync(path.join(tmpdir(), "stage-tools-log-")));
    const logPath = path.join(logDir, "run.log");
    vi.spyOn(serverMod, "buildServer").mockRejectedValue(new Error("no server here"));
    handler = (_r, _b, res) => writeSse(res, { content: "VERDICT: PASS" });
    const res = await runLoopAgent(makeAgent({ stage: "review", write: false, stageScope: { projectId } }), "look", sandbox, { logPath });
    expect(res.ok).toBe(true);
    expect(toolNames(bodies[0]).filter((n) => STAGE_TOOLS.has(n))).toEqual([]);
    const lines = readFileSync(logPath, "utf8").split(/\r?\n/).filter((l) => l.includes("knowledge tools unavailable"));
    expect(lines).toHaveLength(1);
  });
});

describe("withStageTools hands the scope to own-loop and http lanes only", () => {
  const base: RelayAgent = { cmd: [], roles: ["plan"], baseUrl: "http://127.0.0.1:1/v1" };
  const seenBy = async (agent: RelayAgent) => {
    const seen: { on: boolean; stageScope?: unknown }[] = [];
    await withStageTools(agent, "p1", async (a, on) => {
      seen.push({ on, stageScope: a.stageScope });
      return 0;
    });
    return seen[0];
  };

  it("own loop and http lanes get the tools in the process, scoped to the project", async () => {
    expect(await seenBy({ ...base, loop: "own", local: true })).toEqual({ on: true, stageScope: { projectId: "p1" } });
    expect(await seenBy({ ...base, type: "http", keySetting: "k" })).toEqual({ on: true, stageScope: { projectId: "p1" } });
  });

  it("work stages and sdk lanes get none", async () => {
    expect(await seenBy({ ...base, loop: "own", local: true, write: true })).toEqual({ on: false, stageScope: undefined });
    expect(await seenBy({ ...base, type: "sdk" })).toEqual({ on: false, stageScope: undefined });
  });
});

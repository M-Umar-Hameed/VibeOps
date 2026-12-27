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
import * as recallMod from "../src/services/recall.js";
import * as configMod from "../src/relay/config.js";
import * as store from "../src/chat/store.js";
import { runTurn, setChatAgent } from "../src/chat/turns.js";
import { decide } from "../src/chat/gate.js";
import { createSchedule, tickSchedules } from "../src/chat/schedule.js";
import { CATALOG_CACHE } from "../src/chat/catalog.js";
import { chatKey, resetSandboxUsageCache, sandboxPath } from "../src/forge/sandbox.js";

const runAgentMock = vi.hoisted(() => vi.fn());
vi.mock("../src/relay/invoke.js", async (original) => ({
  ...(await original<typeof import("../src/relay/invoke.js")>()),
  runAgent: (...args: any[]) => runAgentMock(...args),
}));
vi.mock("../src/relay/doctor.js", async (original) => ({
  ...(await original<typeof import("../src/relay/doctor.js")>()),
  mcpRegistration: async () => ({ registered: true, addCommand: "" }),
}));

process.env.EMBED_PROVIDER = "fake";

const uniq = (prefix: string) => `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", ...args], { cwd, encoding: "utf8" });
}

function makeTempProjectDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "chat-plan-proj-"));
  writeFileSync(path.join(dir, "note.txt"), "ALPHA\n");
  git(dir, "init", "-b", "main");
  git(dir, "config", "core.autocrlf", "false");
  git(dir, "add", ".");
  git(dir, "commit", "-m", "start");
  return dir;
}

async function makeProject(repoPath: string) {
  const [p] = await db.insert(projects).values({
    key: `PF-${randomUUID().slice(0, 8).toUpperCase()}`,
    name: uniq("plan-proj"),
    repoPath,
  }).returning();
  return p;
}

function sse(res: any, reply: { content?: string; toolCalls?: { id: string; name: string; args: string }[] }) {
  res.writeHead(200, { "Content-Type": "text/event-stream", Connection: "close" });
  if (reply.content) res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: reply.content } }] })}\n\n`);
  (reply.toolCalls ?? []).forEach((tc, index) => {
    res.write(`data: ${JSON.stringify({
      choices: [{ index: 0, delta: { tool_calls: [{ index, id: tc.id, type: "function", function: { name: tc.name, arguments: tc.args } }] } }],
    })}\n\n`);
  });
  res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: reply.toolCalls?.length ? "tool_calls" : "stop" }] })}\n\n`);
  res.write("data: [DONE]\n\n");
  res.end();
}

describe("chat plan first", () => {
  const tempDirs: string[] = [];
  const track = (d: string) => { tempDirs.push(d); return d; };
  let server: Server;
  let base: string;
  let replies: { content?: string; toolCalls?: { id: string; name: string; args: string }[] }[] = [];
  let bodies: any[] = [];

  beforeEach(async () => {
    replies = [];
    bodies = [];
    runAgentMock.mockReset();
    setChatAgent(async () => ({ ok: true, text: "ok" }));
    process.env.VIBEOPS_SANDBOX_ROOT = track(mkdtempSync(path.join(tmpdir(), "chat-plan-sbx-")));
    resetSandboxUsageCache();
    CATALOG_CACHE.clear();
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
        bodies.push(raw ? JSON.parse(raw) : {});
        sse(res, replies.shift() ?? { content: "ok" });
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
    vi.spyOn(recallMod, "recallBlock").mockResolvedValue("");
  });

  afterEach(async () => {
    await new Promise((r) => server.close(r));
    setChatAgent(async () => ({ ok: true, text: "ok" }));
    vi.restoreAllMocks();
    delete process.env.VIBEOPS_SANDBOX_ROOT;
    while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  const askedOf = (body: any) => [...(body.messages ?? [])].reverse().find((m: any) => m.role === "user")?.content ?? "";

  it("plan turn on Work freely cannot write, the next turn can", async () => {
    const proj = await makeProject(track(makeTempProjectDir()));
    const { actor } = await createActor({ name: uniq("plan-own"), kind: "human" });
    const sess = await store.createSession("plan own loop", "loc::local-test", proj.id);
    await store.updateSessionRuntime(sess.id, { freedom: "free" });
    vi.spyOn(configMod, "loadRelayConfig").mockReturnValue({
      workdir: tmpdir(),
      agents: {
        loc: {
          cmd: ["node"], roles: ["work"], local: true, baseUrl: base, contextTokens: 16000,
          models: [{ name: "local-test", tier: "free", quality: 1 }],
        },
      },
    });

    replies = [
      { toolCalls: [{ id: "w1", name: "write_file", args: JSON.stringify({ path: "plan.txt", content: "PLANNED\n" }) }] },
      { content: "PLAN_ANSWER: write plan.txt" },
    ];
    await runTurn(actor, sess.id, "PLAN_ASK", undefined, { plan: true });

    expect(JSON.stringify(bodies[0].tools)).not.toContain("write_file");
    expect(askedOf(bodies[0])).toContain("Make a plan only. Look at whatever you need, change nothing.");
    expect(askedOf(bodies[0])).toContain("PLAN_ASK");
    expect(existsSync(path.join(proj.repoPath!, "plan.txt"))).toBe(false);
    expect(existsSync(path.join(sandboxPath(chatKey(sess.id)), "plan.txt"))).toBe(false);

    const afterPlan = await store.getMessages(sess.id);
    const planAnswer = afterPlan.filter((m) => m.role === "assistant").at(-1)!;
    expect(planAnswer.meta?.plan).toBe(true);
    expect(planAnswer.body).toContain("PLAN_ANSWER");
    expect(afterPlan.find((m) => m.role === "user")?.body).toBe("PLAN_ASK");
    expect((await store.getSession(sess.id))?.freedom).toBe("free");

    bodies = [];
    replies = [
      { toolCalls: [{ id: "w2", name: "write_file", args: JSON.stringify({ path: "plan.txt", content: "DONE\n" }) }] },
      { content: "did it" },
    ];
    await runTurn(actor, sess.id, "Do it as planned.");

    expect(JSON.stringify(bodies[0].tools)).toContain("write_file");
    expect(JSON.stringify(bodies[0].messages)).toContain("PLAN_ANSWER");
    expect(askedOf(bodies[0])).not.toContain("Make a plan only");
    expect(readFileSync(path.join(sandboxPath(chatKey(sess.id)), "plan.txt"), "utf-8")).toBe("DONE\n");
    const doneAnswer = (await store.getMessages(sess.id)).filter((m) => m.role === "assistant").at(-1)!;
    expect(doneAnswer.meta?.plan).toBeUndefined();
    expect((await store.getSession(sess.id))?.freedom).toBe("free");
  });

  it("a plan and a chat at Read see what the chat changed before", async () => {
    const proj = await makeProject(track(makeTempProjectDir()));
    const { actor } = await createActor({ name: uniq("plan-sees"), kind: "human" });
    const sess = await store.createSession("plan sees", "loc::local-test", proj.id);
    await store.updateSessionRuntime(sess.id, { freedom: "free" });
    vi.spyOn(configMod, "loadRelayConfig").mockReturnValue({
      workdir: tmpdir(),
      agents: {
        loc: {
          cmd: ["node"], roles: ["work"], local: true, baseUrl: base, contextTokens: 16000,
          models: [{ name: "local-test", tier: "free", quality: 1 }],
        },
      },
    });
    const look = { toolCalls: [{ id: "r1", name: "read_file", args: JSON.stringify({ path: "note.txt" }) }] };

    replies = [{ toolCalls: [{ id: "w1", name: "write_file", args: JSON.stringify({ path: "note.txt", content: "BRAVO\n" }) }] }, { content: "changed" }];
    await runTurn(actor, sess.id, "change it");
    expect(readFileSync(path.join(proj.repoPath!, "note.txt"), "utf-8")).toBe("ALPHA\n");

    for (const plan of [true, false]) {
      if (!plan) await store.updateSessionRuntime(sess.id, { freedom: "read" });
      bodies = [];
      replies = [look, { content: "seen" }];
      await runTurn(actor, sess.id, "what is in the note", undefined, { plan });
      const result = bodies[1].messages.filter((m: any) => m.role === "tool").at(-1).content;
      expect(result).toContain("BRAVO");
    }
  });

  it("Claude lane: the plan turn gets level read; the next turn gets the chat's level and resumes the plan", async () => {
    const proj = await makeProject(track(makeTempProjectDir()));
    const { actor } = await createActor({ name: uniq("plan-claude"), kind: "human" });
    const sess = await store.createSession("plan claude", "sonnet", proj.id);
    await store.updateSessionRuntime(sess.id, { freedom: "free" });

    const seen: { level?: string; resume?: string; userBody: string; folder?: string; gate: string }[] = [];
    setChatAgent(async (p: any) => {
      const gate = await decide({ sessionId: sess.id, turnId: "t", tool: "Write", input: { file_path: path.join(p.folder, "x.txt"), content: "x" } });
      seen.push({ level: p.level, resume: p.resume, userBody: p.userBody, folder: p.folder, gate: gate.kind });
      return { ok: true, text: "PLAN_ANSWER_CLAUDE", sessionId: "sdk-plan-1" };
    });

    await runTurn(actor, sess.id, "PLAN_ASK", undefined, { plan: true });
    expect(seen[0].level).toBe("read");
    expect(seen[0].userBody).toContain("Make a plan only. Look at whatever you need, change nothing.");

    await runTurn(actor, sess.id, "Do it as planned.");
    expect(seen[1].level).toBe("free");
    expect(seen[1].resume).toBe("sdk-plan-1");
    // What a program asks through the gate counts at the level of the turn too.
    expect(seen.map((s) => s.gate)).toEqual(["refuse", "allow"]);
    // Claude finds a session only from the folder it began in.
    expect(seen.map((s) => s.folder)).toEqual([sandboxPath(chatKey(sess.id)), sandboxPath(chatKey(sess.id))]);
    expect((await store.getSession(sess.id))?.freedom).toBe("free");
    const answers = (await store.getMessages(sess.id)).filter((m) => m.role === "assistant");
    expect(answers[0].meta?.plan).toBe(true);
    expect(answers[1].meta?.plan).toBeUndefined();
  });

  it("Codex lane: the plan turn runs read-only; the next turn at Work freely has the plan in its prompt", async () => {
    const proj = await makeProject(track(makeTempProjectDir()));
    const { actor } = await createActor({ name: uniq("plan-codex"), kind: "human" });
    const sess = await store.createSession("plan codex", "codex::m", proj.id);
    await store.updateSessionRuntime(sess.id, { freedom: "free" });
    vi.spyOn(configMod, "loadRelayConfig").mockReturnValue({
      workdir: tmpdir(),
      agents: {
        codex: {
          cmd: ["codex", "exec", "--model", "{model}", "{prompt}"], roles: ["work"],
          models: [{ name: "m", tier: "cheap", quality: 3 }],
        },
      },
    });
    runAgentMock.mockResolvedValue({ ok: true, output: "CODEX_PLAN" });

    await runTurn(actor, sess.id, "PLAN_ASK", undefined, { plan: true });
    const planCall = runAgentMock.mock.calls[0];
    expect(planCall[0].cmd).toContain("read-only");
    expect(planCall[0].cmd).not.toContain("workspace-write");
    expect(planCall[2]).toBe(sandboxPath(chatKey(sess.id)));
    expect(planCall[1]).toContain("Make a plan only. Look at whatever you need, change nothing.");

    await runTurn(actor, sess.id, "Do it as planned.");
    const workCall = runAgentMock.mock.calls[1];
    expect(workCall[0].cmd).toContain("workspace-write");
    expect(workCall[0].cmd).not.toContain("resume");
    expect(workCall[1]).toContain("user: PLAN_ASK");
    expect(workCall[1]).not.toContain("Make a plan only");
    expect((await store.getSession(sess.id))?.freedom).toBe("free");
  });

  it("a planned schedule runs its message with the plan switch", async () => {
    const { actor } = await createActor({ name: uniq("plan-sched"), kind: "human" });
    const s = await store.createSession("plan schedule", "model-a");
    await createSchedule(s.id, {
      body: "PLAN_SCHEDULED", kind: "once", day: "today", timeOfDay: "08:00", timezone: "UTC", plan: true,
    }, new Date("2026-06-05T07:00:00Z"));
    await createSchedule(s.id, {
      body: "PLAIN_SCHEDULED", kind: "once", day: "today", timeOfDay: "08:00", timezone: "UTC",
    }, new Date("2026-06-05T07:00:00Z"));

    const calls: unknown[][] = [];
    await tickSchedules({
      now: new Date("2026-06-05T08:00:00Z"),
      actor,
      run: async (...args) => { calls.push(args); },
    });

    const planned = calls.find((c) => c[2] === "PLAN_SCHEDULED")!;
    const plain = calls.find((c) => c[2] === "PLAIN_SCHEDULED")!;
    expect(planned).toHaveLength(5);
    expect(planned[4]).toEqual({ plan: true });
    expect(plain).toHaveLength(4);
  });
});

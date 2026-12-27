import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from "node:fs";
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
import { CATALOG_CACHE } from "../src/chat/catalog.js";
import { HELPER_MAX_ROUNDS, HELPER_RESULT_CAP } from "../src/chat/helper.js";

process.env.EMBED_PROVIDER = "fake";

const uniq = (prefix: string) => `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
const FAKE_API_KEY = "open_" + "test_key";

function makeTempProjectDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "chat-helper-proj-"));
  mkdirSync(path.join(dir, "src"), { recursive: true });
  writeFileSync(path.join(dir, "src", "info.txt"), "HELPER_FILE_DATA\n");
  const git = (...a: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { cwd: dir, stdio: "ignore" });
  git("init", "-b", "main");
  git("add", ".");
  git("commit", "-m", "init");
  return dir;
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
  opts: { content?: string; toolCalls?: { id: string; name: string; args: string }[] },
) {
  res.writeHead(200, { "Content-Type": "text/event-stream", Connection: "close" });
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
  })}\n\n`);
  res.write("data: [DONE]\n\n");
  res.end();
}

function lastToolContent(body: any): string {
  const toolMsgs = (body.messages ?? []).filter((m: any) => m.role === "tool");
  return toolMsgs.at(-1)?.content ?? "";
}

function userTaskOf(body: any): string {
  return String((body.messages ?? []).find((m: any) => m.role === "user")?.content ?? "");
}

describe("chat helper agents", () => {
  let server: Server;
  let base: string;
  let handler: (body: any, res: any) => void | Promise<void> = () => {};
  const tempDirs: string[] = [];
  const track = (d: string) => { tempDirs.push(d); return d; };

  beforeEach(async () => {
    CATALOG_CACHE.clear();
    await setSetting("chat.search.provider", "none");
    server = createServer((req, res) => {
      let raw = "";
      req.on("data", (c: Buffer) => (raw += c));
      req.on("end", () => {
        if (req.method === "GET" && req.url?.includes("/models")) {
          res.writeHead(200, { "Content-Type": "application/json", Connection: "close" });
          res.end(JSON.stringify({ data: [{ id: "m-test", context_length: 16000, supported_parameters: ["tools"] }] }));
          return;
        }
        if (req.method === "GET") {
          res.writeHead(404, { Connection: "close" });
          res.end();
          return;
        }
        const body = raw ? JSON.parse(raw) : {};
        void Promise.resolve(handler(body, res));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
  });

  afterEach(async () => {
    await new Promise((r) => server.close(r));
    vi.restoreAllMocks();
    while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  async function setup(opts: { local?: boolean; freedom?: "read" | "ask" | "edit" | "free" } = {}) {
    const dir = track(makeTempProjectDir());
    const [proj] = await db.insert(projects).values({
      key: `H-${randomUUID().slice(0, 8).toUpperCase()}`,
      name: uniq("helper-proj"),
      repoPath: dir,
    }).returning();
    const { actor } = await createActor({ name: uniq("helper-actor"), kind: "human" });
    const agentKey = opts.local ? "loc" : "api";
    const sess = await store.createSession("helper test", `${agentKey}::m-test`, proj.id);
    const copy = await ensureChatCopy(sess.id);
    await store.updateSessionRuntime(sess.id, { freedom: opts.freedom ?? "free" });
    if (opts.local) {
      vi.spyOn(configMod, "loadRelayConfig").mockReturnValue({
        workdir: tmpdir(),
        agents: {
          loc: {
            cmd: ["node"],
            roles: ["work"],
            local: true,
            baseUrl: base,
            contextTokens: 16_000,
            models: [{ name: "m-test", tier: "free", quality: 1 }],
          },
        },
      });
    } else {
      await setSetting("helper.testKey", FAKE_API_KEY);
      vi.spyOn(configMod, "loadRelayConfig").mockReturnValue({
        workdir: tmpdir(),
        agents: {
          api: {
            type: "http",
            cmd: [],
            roles: ["plan"],
            baseUrl: base,
            keySetting: "helper.testKey",
            contextTokens: 16_000,
            models: [{ name: "m-test", tier: "cheap", quality: 1 }],
          },
        },
      });
    }
    return { dir, proj, actor, sess, copy };
  }

  it("helper steps carry the parent step", async () => {
    const { actor, sess } = await setup({ local: true, freedom: "free" });
    let parentCallCount = 0;
    let helperSawTools: string[] = [];
    let parentGotResult = "";
    let helperCallCount = 0;

    handler = (body, res) => {
      const task = userTaskOf(body);
      if (task.includes("subtask-read")) {
        helperCallCount++;
        helperSawTools = (body.tools ?? []).map((t: any) => t.function.name);
        if (helperCallCount === 1) {
          writeSse(res, { toolCalls: [{ id: "hr1", name: "read_file", args: JSON.stringify({ path: "src/info.txt" }) }] });
        } else {
          writeSse(res, { content: "SUBTASK_RESULT:" + "x".repeat(HELPER_RESULT_CAP + 500) });
        }
        return;
      }
      parentCallCount++;
      if (parentCallCount === 1) {
        writeSse(res, {
          toolCalls: [{ id: "h1", name: "helper", args: JSON.stringify({ task: "subtask-read", reading_only: true }) }],
        });
      } else {
        parentGotResult = lastToolContent(body);
        writeSse(res, { content: "Parent finished." });
      }
    };

    await runTurn(actor, sess.id, "Delegate reading src/info.txt");

    expect(helperSawTools).not.toContain("helper");
    expect(helperSawTools).not.toContain("write_file");
    expect(helperSawTools).not.toContain("edit_file");
    expect(helperSawTools).not.toContain("run");
    expect(helperSawTools).toContain("read_file");

    expect(parentGotResult).toContain("SUBTASK_RESULT:");
    expect(parentGotResult.length).toBeLessThanOrEqual(HELPER_RESULT_CAP);

    const msgs = await store.getMessages(sess.id);
    const assistant = msgs.find((m) => m.role === "assistant")!;
    const steps = assistant.meta?.steps ?? [];
    const helperStep = steps.find((s) => s.name === "helper")!;
    const childStep = steps.find((s) => s.name === "read_file")!;
    expect(helperStep).toBeTruthy();
    expect(childStep).toBeTruthy();
    expect(childStep.parent).toBe(helperStep.id);
  });

  it("sends a writing helper's change through the gate and respects refusal", async () => {
    const { actor, sess, copy } = await setup({ local: true, freedom: "ask" });
    let parentCall = 0;
    let helperCall = 0;
    let helperGotRefusal = "";

    handler = (body, res) => {
      const task = userTaskOf(body);
      if (task.includes("subtask-write")) {
        helperCall++;
        if (helperCall === 1) {
          writeSse(res, { toolCalls: [{ id: "hw1", name: "write_file", args: JSON.stringify({ path: "new.txt", content: "blocked" }) }] });
        } else {
          helperGotRefusal = lastToolContent(body);
          writeSse(res, { content: "Gate refused." });
        }
        return;
      }
      parentCall++;
      if (parentCall === 1) {
        writeSse(res, { toolCalls: [{ id: "hw0", name: "helper", args: JSON.stringify({ task: "subtask-write" }) }] });
      } else {
        writeSse(res, { content: "Done." });
      }
    };

    const p = runTurn(actor, sess.id, "Ask helper to write new.txt");
    const q = await waitForQuestion(sess.id);
    expect(q.tool).toBe("write_file");
    await answerQuestion(q.id, { answer: "no" });
    await p;

    expect(helperGotRefusal.toLowerCase()).toContain("declined");
    expect(existsSync(path.join(copy, "new.txt"))).toBe(false);
  });

  it("stops a helper at 30 rounds and ends it when the turn is stopped", async () => {
    const { actor, sess } = await setup({ local: true, freedom: "free" });
    let helperRounds = 0;
    let parentRound = 0;

    handler = (body, res) => {
      const task = userTaskOf(body);
      if (task.includes("subtask-loop")) {
        helperRounds++;
        writeSse(res, { toolCalls: [{ id: `rl_${helperRounds}`, name: "read_file", args: JSON.stringify({ path: `src/missing-${helperRounds}.txt` }) }] });
        return;
      }
      parentRound++;
      if (parentRound === 1) {
        writeSse(res, { toolCalls: [{ id: "hl", name: "helper", args: JSON.stringify({ task: "subtask-loop" }) }] });
      } else {
        writeSse(res, { content: "after cap" });
      }
    };

    await runTurn(actor, sess.id, "Run a looping helper");
    expect(helperRounds).toBe(HELPER_MAX_ROUNDS);

    // Stop ends a running helper
    const { actor: a2, sess: s2 } = await setup({ local: true, freedom: "free" });
    let helperStarted!: () => void;
    const started = new Promise<void>((r) => { helperStarted = r; });
    handler = (body, res) => {
      const task = userTaskOf(body);
      if (task.includes("subtask-hang")) {
        helperStarted();
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "wait" } }] })}\n\n`);
        return;
      }
      writeSse(res, { toolCalls: [{ id: "hh", name: "helper", args: JSON.stringify({ task: "subtask-hang" }) }] });
    };

    const p2 = runTurn(a2, s2.id, "Start hanging helper");
    await started;
    stopTurn(s2.id);
    await p2;

    const m2 = (await store.getMessages(s2.id)).find((m) => m.role === "assistant")!;
    expect(m2.meta?.status).toBe("stopped");
  });

  it("runs helpers one after the other on a local lane and at most three at once on an API lane", async () => {
    // Local lane: max in-flight helpers === 1
    const local = await setup({ local: true, freedom: "free" });
    let localActive = 0;
    let localMaxActive = 0;
    let localParentRound = 0;
    handler = async (body, res) => {
      const task = userTaskOf(body);
      if (task.includes("local-job-")) {
        localActive++;
        localMaxActive = Math.max(localMaxActive, localActive);
        await new Promise((r) => setTimeout(r, 40));
        localActive--;
        writeSse(res, { content: `done ${task}` });
        return;
      }
      localParentRound++;
      if (localParentRound === 1) {
        writeSse(res, {
          toolCalls: [
            { id: "l1", name: "helper", args: JSON.stringify({ task: "local-job-1", reading_only: true }) },
            { id: "l2", name: "helper", args: JSON.stringify({ task: "local-job-2", reading_only: true }) },
          ],
        });
      } else {
        writeSse(res, { content: "local all done" });
      }
    };

    await runTurn(local.actor, local.sess.id, "Run two local helpers");
    expect(localMaxActive).toBe(1);

    // API lane: concurrent up to 3 (4 requested -> overlap > 1 and max === 3)
    const apiLane = await setup({ local: false, freedom: "free" });
    let apiActive = 0;
    let apiMaxActive = 0;
    let apiParentRound = 0;
    handler = async (body, res) => {
      const task = userTaskOf(body);
      if (task.includes("api-job-")) {
        apiActive++;
        apiMaxActive = Math.max(apiMaxActive, apiActive);
        await new Promise((r) => setTimeout(r, 60));
        apiActive--;
        writeSse(res, { content: `done ${task}` });
        return;
      }
      apiParentRound++;
      if (apiParentRound === 1) {
        writeSse(res, {
          toolCalls: [
            { id: "a1", name: "helper", args: JSON.stringify({ task: "api-job-1", reading_only: true }) },
            { id: "a2", name: "helper", args: JSON.stringify({ task: "api-job-2", reading_only: true }) },
            { id: "a3", name: "helper", args: JSON.stringify({ task: "api-job-3", reading_only: true }) },
            { id: "a4", name: "helper", args: JSON.stringify({ task: "api-job-4", reading_only: true }) },
          ],
        });
      } else {
        writeSse(res, { content: "api all done" });
      }
    };

    await runTurn(apiLane.actor, apiLane.sess.id, "Run four api helpers");
    expect(apiMaxActive).toBeGreaterThan(1);
    expect(apiMaxActive).toBeLessThanOrEqual(3);
  });
});

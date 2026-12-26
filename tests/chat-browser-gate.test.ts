import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";

const submitBatch = vi.fn();
vi.mock("../src/browser/channel.js", () => ({
  exists: vi.fn(() => true),
  list: () => [{ instanceId: "i1", browserChannel: "chrome", profileId: "p1", profileLabel: "Test", connectedAt: "" }],
  submitBatch: (...a: any[]) => submitBatch(...a),
}));

import { app } from "../src/api/app.js";
import { db } from "../src/db/client.js";
import { chatQuestions } from "../src/db/schema.js";
import { createActor } from "../src/services/actors.js";
import { getSetting, setSetting, deleteSetting } from "../src/services/settings.js";
import * as store from "../src/chat/store.js";
import { actAllowed, answerQuestion, decideBrowser, TIMEOUT_REFUSAL } from "../src/chat/gate.js";
import { addActGrant } from "../src/browser/grants.js";
import { buildChatTools, type ToolCall } from "../src/chat/tools.js";
import { limitControls, stops } from "../src/chat/live.js";
import { ownProgramOrigin, runProgram, stopSessionPrograms } from "../src/chat/program.js";
import { portProbe } from "../src/chat/port-owner.js";
import { startTimeReader } from "../src/runtime/proc-start.js";
import { cliSinks } from "../src/chat/proposals.js";
import { drainBrowserCalls } from "../src/browser/pending-grants.js";
import { stepWords } from "../src/browser/validate.js";
import { marksFile } from "../src/browser/marks-run.js";
import { noActGrantReason } from "../src/browser/grants.js";
import { buildServer } from "../src/mcp/server.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

process.env.EMBED_PROVIDER = "fake";

const rand = () => Math.random().toString(36).slice(2);
const newOrigin = () => `https://site-${rand()}.test`;
const click = [{ verb: "click", ref: "ref1" }];
const actor = { id: "a1", name: "t", kind: "human", role: "admin" } as any;

async function waitForQuestion(sessionId: string, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const qs = await store.listQuestions(sessionId);
    if (qs.length > 0) return qs[0];
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("timed out waiting for a question");
}

const session = (freedom: "read" | "ask" | "edit" | "free" = "ask") => store.createSession(`b-${rand()}`, "sonnet", null, freedom);

// The chat tool, with hooks as the turn gives them.
function actTool(sessionId: string, turnId: string, steps: unknown[] = [], calls: ToolCall[] = []) {
  const tool = buildChatTools(actor, calls, undefined, sessionId, {
    turnId,
    step: (_name: string, input: unknown) => { steps.push(input); return () => {}; },
    propose: () => {},
  }).find((t: any) => t.name === "browser_act") as any;
  return (origin: string, st: unknown[] = click) => tool.handler({ instanceId: "i1", targetOrigin: origin, steps: st }, {}) as Promise<{ content: { text: string }[] }>;
}

const okBatch = (origin: string) => ({ results: [{ ok: true }], snapshot: { origin, nodes: [] } });

beforeEach(() => {
  submitBatch.mockReset();
  submitBatch.mockImplementation(async (_i: string, _t: string, _s: unknown, d?: { targetOrigin: string }) => okBatch(d?.targetOrigin ?? "x"));
  cliSinks.clear();
});

describe("browser question", () => {
  it("the turn waits on a browser card and goes on after the answer", async () => {
    const sess = await session();
    const origin = newOrigin();
    const run = actTool(sess.id, randomUUID());
    const p = run(origin, [{ verb: "newTab", url: `${origin}/login` }, { verb: "click", ref: "ref12" }, { verb: "press", key: "Enter" }]);
    const q = await waitForQuestion(sess.id);
    expect(submitBatch).not.toHaveBeenCalled();
    expect(q.tool).toBe("browser_act");
    expect(q.detail).toEqual({ kind: "browser", origin, steps: [`Open ${origin}/login in a new tab`, "Click ref12", "Press Enter"] });
    await answerQuestion(q.id, { answer: "once" });
    const res = await p;
    expect(submitBatch).toHaveBeenCalledTimes(1);
    expect(submitBatch.mock.calls[0][3]).toEqual({ grant: "act", targetOrigin: origin });
    expect(res.content[0].text).toContain(origin);
  });

  it("once is used up by one call", async () => {
    const sess = await session();
    const origin = newOrigin();
    const run = actTool(sess.id, randomUUID());
    const p1 = run(origin);
    await answerQuestion((await waitForQuestion(sess.id)).id, { answer: "once" });
    await p1;
    const p2 = run(origin);
    const q2 = await waitForQuestion(sess.id);
    expect((await store.getQuestion(q2.id))?.status).toBe("open");
    await answerQuestion(q2.id, { answer: "no" });
    await p2;
    expect(submitBatch).toHaveBeenCalledTimes(1);
  });

  it("in this chat holds for a second call, not for another origin, another chat or a longer host name", async () => {
    const sess = await session();
    const other = await session();
    const origin = newOrigin();
    const run = actTool(sess.id, randomUUID());
    const p1 = run(origin);
    const q1 = await waitForQuestion(sess.id);
    await answerQuestion(q1.id, { answer: "always" });
    await p1;
    expect((await store.getSession(sess.id))?.always.origins).toEqual([origin]);
    expect((await store.getSession(sess.id))?.always.commands).toEqual([]);

    await run(origin);
    expect(submitBatch).toHaveBeenCalledTimes(2);
    expect(await store.listQuestions(sess.id)).toEqual([]);

    expect(await actAllowed(sess.id, `${origin}.evil.test`, click as any)).toBe(false);
    expect(await actAllowed(sess.id, newOrigin(), click as any)).toBe(false);
    expect(await actAllowed(other.id, origin, click as any)).toBe(false);
  });

  it("a later command 'always' keeps the origins of the chat", async () => {
    const sess = await session();
    await store.addAlways(sess.id, { origin: "https://Keep.test" });
    await store.addAlways(sess.id, { command: "npm test" });
    expect((await store.getSession(sess.id))?.always).toEqual({ edit: false, commands: ["npm test"], origins: ["https://keep.test"] });
  });

  it("everywhere writes one grant for every chat", async () => {
    const sess = await session();
    const other = await session();
    const origin = newOrigin();
    const p = decideBrowser({ sessionId: sess.id, turnId: randomUUID(), origin, steps: click as any });
    const q = await waitForQuestion(sess.id);
    await answerQuestion(q.id, { answer: "everywhere" });
    expect((await p).kind).toBe("allow");
    const grants = JSON.parse((await getSetting("browserGrants")) ?? "[]").filter((g: any) => g.origin === origin);
    expect(grants).toEqual([{ origin, mode: "act" }]);
    expect(await actAllowed(other.id, origin, click as any)).toBe(true);
    expect((await store.getQuestion(q.id))?.status).toBe("everywhere");
  });

  it("everywhere is only for a browser question", async () => {
    const sess = await session();
    const q = await store.openQuestion({ sessionId: sess.id, turnId: randomUUID(), tool: "Bash", summary: "ls", lastSentence: null, origins: [] });
    await expect(answerQuestion(q.id, { answer: "everywhere" })).rejects.toThrow();
  });

  it("no with a reason reaches the agent", async () => {
    const sess = await session();
    const run = actTool(sess.id, randomUUID());
    const p = run(newOrigin());
    await answerQuestion((await waitForQuestion(sess.id)).id, { answer: "no", text: "not that site" });
    expect((await p).content[0].text).toBe("browser refused: not that site");
    expect(submitBatch).not.toHaveBeenCalled();
  });

  it("a read only chat does not act on a site that is always allowed, or was allowed in this chat before", async () => {
    const [everywhere, here] = [newOrigin(), newOrigin()];
    await addActGrant(everywhere);
    const sess = await session();
    await store.addAlways(sess.id, { origin: here });
    await store.updateSessionRuntime(sess.id, { freedom: "read" });
    const act = actTool(sess.id, randomUUID());
    for (const origin of [everywhere, here]) expect((await act(origin)).content[0].text).toContain("this chat is read-only");
    expect(submitBatch).not.toHaveBeenCalled();
    await store.updateSessionRuntime(sess.id, { freedom: "ask" });
    await act(everywhere);
    expect(submitBatch).toHaveBeenCalledTimes(1);
  });

  it("a read only chat is refused without a question", async () => {
    const sess = await session("read");
    const d = await decideBrowser({ sessionId: sess.id, turnId: randomUUID(), origin: newOrigin(), steps: click as any });
    expect(d).toEqual({ kind: "refuse", text: "refused: this chat is read-only; cannot act in the browser" });
    expect(await db.select().from(chatQuestions).where(eq(chatQuestions.sessionId, sess.id))).toEqual([]);
  });

  it("after foreign text the chat permission counts for the same origin, a step to another origin asks", async () => {
    const sess = await session();
    const origin = newOrigin();
    await store.addAlways(sess.id, { origin });
    await store.markForeign(sess.id, "https://page.example");
    expect(await actAllowed(sess.id, origin, [{ verb: "click", ref: "r" }, { verb: "navigate", url: `${origin}/a` }] as any)).toBe(true);
    expect(await actAllowed(sess.id, origin, [{ verb: "newTab", url: "https://elsewhere.test/x" }] as any)).toBe(false);
    expect(await actAllowed(sess.id, origin, [{ verb: "navigate", url: "https://elsewhere.test/x" }] as any)).toBe(false);

    const q = await (async () => {
      const p = decideBrowser({ sessionId: sess.id, turnId: randomUUID(), origin, steps: click as any });
      const row = await waitForQuestion(sess.id);
      expect(row.origins).toEqual(["https://page.example"]);
      await answerQuestion(row.id, { answer: "always" }); // allowed for a browser question even after foreign text
      await p;
      return row;
    })();
    expect(q.tool).toBe("browser_act");

    // "In this chat" lets the asked call through although it leads elsewhere; the next one asks again.
    const away = [{ verb: "newTab", url: "https://elsewhere.test/x" }] as any;
    const p = decideBrowser({ sessionId: sess.id, turnId: randomUUID(), origin, steps: away });
    await answerQuestion((await waitForQuestion(sess.id)).id, { answer: "always" });
    expect(await p).toEqual({ kind: "allow" });
    expect(await actAllowed(sess.id, origin, away)).toBe(true);
    expect(await actAllowed(sess.id, origin, away)).toBe(false);
  });

  it("stop ends the wait and the turn limit rests meanwhile", async () => {
    const sess = await session();
    const ac = new AbortController();
    stops.set(sess.id, ac);
    const pause = vi.fn();
    const resume = vi.fn();
    limitControls.set(sess.id, { pause, resume, clear: () => {} });
    try {
      const p = decideBrowser({ sessionId: sess.id, turnId: randomUUID(), origin: newOrigin(), steps: click as any });
      const q = await waitForQuestion(sess.id);
      expect(pause).toHaveBeenCalled();
      ac.abort();
      expect(await p).toEqual({ kind: "refuse", text: "The turn was stopped." });
      expect(resume).toHaveBeenCalled();
      await vi.waitFor(async () => expect((await store.getQuestion(q.id))?.status).toBe("stopped"));
    } finally {
      stops.delete(sess.id);
      limitControls.delete(sess.id);
    }
  });

  it("time out gives the owner did not answer", async () => {
    const sess = await session();
    const before = await getSetting("chat.questionWaitMinutes");
    await setSetting("chat.questionWaitMinutes", "0.0005");
    try {
      const d = await decideBrowser({ sessionId: sess.id, turnId: randomUUID(), origin: newOrigin(), steps: click as any });
      expect(d).toEqual({ kind: "refuse", text: TIMEOUT_REFUSAL });
    } finally {
      if (before) await setSetting("chat.questionWaitMinutes", before); else await deleteSetting("chat.questionWaitMinutes");
    }
  });

  it("typed text is never in the question row or the log", async () => {
    const sess = await session();
    const secret = "pass" + "word-" + rand();
    const logged: unknown[] = [];
    const calls: ToolCall[] = [];
    const run = actTool(sess.id, randomUUID(), logged, calls);
    const origin = newOrigin();
    const p = run(origin, [{ verb: "type", ref: "ref15", text: secret }, { verb: "insert", text: secret }]);
    const q = await waitForQuestion(sess.id);
    expect(q.detail).toMatchObject({ steps: [`Type ${secret.length} characters into ref15`, `Type ${secret.length} characters`] });
    await answerQuestion(q.id, { answer: "no" });
    await p;
    const row = await store.getQuestion(q.id);
    expect(JSON.stringify([row, logged, calls])).not.toContain(secret);
  });

  it("stepWords names at most 12 steps and never the typed text", () => {
    const words = stepWords(Array.from({ length: 20 }, () => ({ verb: "type", ref: "ref1", text: "abc" })) as any);
    expect(words).toHaveLength(12);
    expect(words[0]).toBe("Type 3 characters into ref1");
    expect(words[11]).toBe("and 9 more steps");
    expect(stepWords([{ verb: "type", ref: "r", text: "x" }] as any)).toEqual(["Type 1 character into r"]);
  });
});

describe("own programs", () => {
  const port = 54000 + Math.floor(Math.random() * 900);
  const origin = `http://localhost:${port}`;
  let rootPid = 0;
  const readStart = startTimeReader.read;
  const realRun = portProbe.run;
  let dir: string;

  const fakeProbe = (listener: () => number | "fail") => {
    portProbe.run = async (file: string) => {
      const l = listener();
      if (l === "fail") throw new Error("no probe");
      if (file === "netstat") return `  TCP    0.0.0.0:${port}    0.0.0.0:0    LISTENING    ${l}\n`;
      if (file === "lsof") return `p${l}\n`;
      // the child of the program is in its tree, any other pid is not
      return `${l} ${l === rootPid + 1 ? rootPid : 1}\n${rootPid} 1\n`;
    };
  };

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "chat-browser-prog-"));
    startTimeReader.read = (pid: number) => { rootPid = pid; return null; };
  });
  afterEach(async () => {
    startTimeReader.read = readStart;
    portProbe.run = realRun;
    rmSync(dir, { recursive: true, force: true });
  });

  async function start(sessionId: string) {
    const ctx = { sessionId, turnId: randomUUID(), copyDir: dir, ask: async () => ({ kind: "allow" as const }) };
    await runProgram(ctx, { action: "start", name: "dev", command: `node -e "console.log('${origin}');setInterval(()=>{},1000)"` });
  }

  it("allows the port of a program of this chat without a card; asks for another port or a foreign process", async () => {
    const sess = await session();
    await start(sess.id);
    try {
      fakeProbe(() => rootPid + 1);
      expect(await ownProgramOrigin(sess.id, origin)).toBe("yes");
      expect(await ownProgramOrigin(sess.id, `http://127.0.0.1:${port}`)).toBe("yes");
      expect(await ownProgramOrigin(sess.id, `http://localhost:${port + 1}`)).toBe("no");
      expect(await ownProgramOrigin(sess.id, `${origin}.evil.test`)).toBe("no");
      expect(await ownProgramOrigin((await session()).id, origin)).toBe("no");

      const run = actTool(sess.id, randomUUID());
      await run(origin);
      expect(submitBatch).toHaveBeenCalledTimes(1);
      expect(await store.listQuestions(sess.id)).toEqual([]);

      // a port that a foreign process holds
      fakeProbe(() => 424242);
      const p = run(origin);
      const q = await waitForQuestion(sess.id);
      await answerQuestion(q.id, { answer: "no" });
      await p;
      expect(submitBatch).toHaveBeenCalledTimes(1);

      // the look is not possible
      fakeProbe(() => "fail");
      expect(await ownProgramOrigin(sess.id, origin)).toBe("unknown");
    } finally {
      await stopSessionPrograms(sess.id);
    }
  }, 30_000);
});

describe("routes", () => {
  it("answering a browser question needs admin rights and writes no grant otherwise", async () => {
    const sess = await session();
    const { apiKey } = await createActor({ name: `member-${rand()}`, kind: "human", role: "member" });
    const origin = newOrigin();
    const p = decideBrowser({ sessionId: sess.id, turnId: randomUUID(), origin, steps: click as any });
    const q = await waitForQuestion(sess.id);
    const res = await app.request(`/chat/questions/${q.id}`, {
      method: "POST", headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" }, body: JSON.stringify({ answer: "everywhere" }),
    });
    expect(res.status).toBe(403);
    expect(JSON.parse((await getSetting("browserGrants")) ?? "[]").some((g: any) => g.origin === origin)).toBe(false);
    const admin = await createActor({ name: `admin-${rand()}`, kind: "human", role: "admin" });
    const ok = await app.request(`/chat/questions/${q.id}`, {
      method: "POST", headers: { Authorization: `Bearer ${admin.apiKey}`, "Content-Type": "application/json" }, body: JSON.stringify({ answer: "everywhere" }),
    });
    expect(ok.status).toBe(200);
    expect((await p).kind).toBe("allow");
  });

  it("the picture route serves only this chat's own marks", async () => {
    const sess = await session();
    const other = await session();
    const name = `marks-${randomUUID()}.png`;
    const dirOf = (id: string) => path.join(tmpdir(), "vibeops-marks", id);
    mkdirSync(dirOf(sess.id), { recursive: true });
    writeFileSync(path.join(dirOf(sess.id), name), Buffer.from([137, 80, 78, 71]));
    const { apiKey } = await createActor({ name: `admin-${rand()}`, kind: "human", role: "admin" });
    const get = (id: string, file: string) => app.request(`/chat/sessions/${id}/marks/${file}`, { headers: { Authorization: `Bearer ${apiKey}` } });
    try {
      const own = await get(sess.id, name);
      expect(own.status).toBe(200);
      expect(own.headers.get("content-type")).toBe("image/png");
      expect((await get(other.id, name)).status).toBe(404);
      expect((await get(sess.id, "..%2F..%2Fsecret.png")).status).toBe(404);
      expect((await get(sess.id, "..")).status).toBe(404);
      expect(marksFile(sess.id, `../${sess.id}/${name}`)).toBeNull();
      expect(marksFile(sess.id, name)).not.toBeNull();
    } finally {
      rmSync(dirOf(sess.id), { recursive: true, force: true });
    }
  });
});

describe("command line lanes", () => {
  it("the call waits at most the given time, then the present refusal and buttons follow", async () => {
    const sess = await session();
    const turn = randomUUID();
    cliSinks.set(turn, { sessionId: sess.id, propose: () => {}, step: () => () => {} });
    const { apiKey } = await createActor({ name: `mcp-${rand()}`, kind: "agent" });
    const server = await buildServer(apiKey, turn, 60);
    const [c, s] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "t", version: "0.0.0" });
    await Promise.all([server.connect(s), client.connect(c)]);
    const origin = newOrigin();
    const res: any = await client.callTool({ name: "browser_act", arguments: { instanceId: "i1", targetOrigin: origin, steps: click } });
    expect(res.content[0].text).toContain(noActGrantReason(origin));
    expect(submitBatch).not.toHaveBeenCalled();
    expect(drainBrowserCalls(sess.id).some((c) => c.grantOrigin === origin)).toBe(true);
    const rows = await db.select().from(chatQuestions).where(eq(chatQuestions.sessionId, sess.id));
    expect(rows.map((r) => r.status)).toEqual(["expired"]);
    await client.close();
  });

  it("an answer inside the time lets the call go on", async () => {
    const sess = await session();
    const turn = randomUUID();
    cliSinks.set(turn, { sessionId: sess.id, propose: () => {}, step: () => () => {} });
    const { apiKey } = await createActor({ name: `mcp-${rand()}`, kind: "agent" });
    const server = await buildServer(apiKey, turn);
    const [c, s] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "t", version: "0.0.0" });
    await Promise.all([server.connect(s), client.connect(c)]);
    const origin = newOrigin();
    const call = client.callTool({ name: "browser_act", arguments: { instanceId: "i1", targetOrigin: origin, steps: click } });
    await answerQuestion((await waitForQuestion(sess.id)).id, { answer: "always" });
    const res: any = await call;
    expect(res.content[0].text).toContain(origin);
    expect(submitBatch).toHaveBeenCalledTimes(1);
    await client.close();
  });
});

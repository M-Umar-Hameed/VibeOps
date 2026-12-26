import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import * as configMod from "../src/relay/config.js";
import * as store from "../src/chat/store.js";
import { compactChat, CompactError } from "../src/chat/compact.js";
import { chatHistoryMessages } from "../src/chat/roster.js";
import { runTurn, setChatAgent } from "../src/chat/turns.js";
import { runChatTurn, type ChatTurnResult } from "../src/chat/agent.js";
import { createActor } from "../src/services/actors.js";
import { ConflictError, NotFoundError, ValidationError } from "../src/services/errors.js";

const uniq = (prefix: string) => `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;

async function seedMessages(sessionId: string, count: number, lastMeta?: Record<string, unknown>) {
  const rows = [];
  for (let i = 0; i < count; i++) {
    const role = i % 2 === 0 ? "user" : "assistant";
    const isLastAssistant = role === "assistant" && i === count - 1;
    rows.push(
      await store.appendMessage({
        sessionId,
        role,
        body: `message-${i + 1}`,
        ...(role === "assistant"
          ? { meta: { status: "ok" as const, ...(isLastAssistant && lastMeta ? lastMeta : {}) } }
          : {}),
      }),
    );
  }
  return rows;
}

describe("chat compact", () => {
  beforeEach(() => {
    setChatAgent(runChatTurn);
  });

  afterEach(() => {
    setChatAgent(runChatTurn);
    vi.restoreAllMocks();
  });

  it("compact stores a summary and the history sends it plus what follows", async () => {
    const seenPrompts: string[] = [];
    setChatAgent(async (p): Promise<ChatTurnResult> => {
      seenPrompts.push(p.userBody);
      return { ok: true, text: "Goal: keep context. Decisions of the owner: stay simple." };
    });

    const sess = await store.createSession("compact-basic", "model-alpha");
    const seeded = await seedMessages(sess.id, 10);

    const before = chatHistoryMessages(seeded, "next question");
    expect(before).toHaveLength(11);
    expect(before[0].body).toBe("message-1");

    const res = await compactChat(sess.id);
    expect(res.ok).toBe(true);
    expect(res.count).toBe(4);
    expect(res.upTo).toBe(seeded[3].id);
    expect(seenPrompts[0]).toContain("Decisions of the owner");
    expect(seenPrompts[0]).toContain("message-1");
    expect(seenPrompts[0]).toContain("message-4");
    expect(seenPrompts[0]).not.toContain("message-5");

    const stored = await store.getMessages(sess.id);
    // Original messages stay intact and readable.
    expect(stored).toHaveLength(11);
    const summaryRow = stored.at(-1)!;
    expect(summaryRow.meta?.summary).toEqual({ upTo: seeded[3].id, count: 4 });

    const after = chatHistoryMessages(stored, "next question");
    expect(after).toHaveLength(8); // summary + 6 remaining + new user message
    expect(after[0]).toEqual({
      role: "user",
      body: "Summary of the earlier part:\nGoal: keep context. Decisions of the owner: stay simple.",
    });
    expect(after.slice(1, 7).map((m) => m.body)).toEqual([
      "message-5",
      "message-6",
      "message-7",
      "message-8",
      "message-9",
      "message-10",
    ]);
    expect(after[7]).toEqual({ role: "user", body: "next question" });
  });

  it("drops the saved session id for an SDK lane chat", async () => {
    setChatAgent(async (): Promise<ChatTurnResult> => ({ ok: true, text: "Summary text" }));

    const sess = await store.createSession("compact-sdk", "model-alpha");
    await store.updateSessionRuntime(sess.id, { sdkSessionId: "saved-sdk-123" });
    await seedMessages(sess.id, 8);

    await compactChat(sess.id);
    const updated = await store.getSession(sess.id);
    expect(updated?.sdkSessionId).toBeNull();
  });

  it("runs automatically before a turn when context exceeds 80 percent of window", async () => {
    const calls: { system?: string; user: string; resume?: string }[] = [];
    setChatAgent(async (p): Promise<ChatTurnResult> => {
      calls.push({ system: p.systemPrompt, user: p.userBody, resume: p.resume });
      if (p.ephemeral) {
        return { ok: true, text: "Auto summary body" };
      }
      return { ok: true, text: "Turn reply", sessionId: "new-sdk-id" };
    });

    const { actor } = await createActor({ name: uniq("auto-compact"), kind: "human" });
    const sess = await store.createSession("auto-80", "model-alpha");
    await store.updateSessionRuntime(sess.id, { sdkSessionId: "old-sdk-id" });
    await seedMessages(sess.id, 8, {
      lane: "sdk",
      agent: "sdk",
      project: null,
      use: { context: 85_000, window: 100_000 },
    });

    await runTurn(actor, sess.id, "follow up");

    expect(calls).toHaveLength(2);
    expect(calls[0].user).toContain("message-1");
    expect(calls[0].user).toContain("message-2");
    expect(calls[1].resume).toBeUndefined();
    expect(calls[1].user).toContain("Summary of the earlier part:");
    expect(calls[1].user).toContain("Auto summary body");
    expect(calls[1].user).toContain("message-3");
    expect(calls[1].user).not.toContain("message-1");

    const all = await store.getMessages(sess.id);
    expect(all.some((m) => m.meta?.summary?.count === 2)).toBe(true);
  });

  it("keeps going with the existing cut when the automatic summary fails", async () => {
    const { actor } = await createActor({ name: uniq("auto-fail"), kind: "human" });
    const sess = await store.createSession("auto-fail", "model-alpha");
    await seedMessages(sess.id, 8, {
      lane: "sdk",
      agent: "sdk",
      project: null,
      use: { context: 90_000, window: 100_000 },
    });

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const seenUsers: string[] = [];
    setChatAgent(async (p): Promise<ChatTurnResult> => {
      if (p.ephemeral) return { ok: false, text: "", error: "provider down" };
      seenUsers.push(p.userBody);
      return { ok: true, text: "Still answered" };
    });

    await runTurn(actor, sess.id, "continue please");

    expect(warn).toHaveBeenCalled();
    expect(seenUsers).toHaveLength(1);
    expect(seenUsers[0]).toContain("continue please");
    const all = await store.getMessages(sess.id);
    expect(all.some((m) => m.meta?.summary)).toBe(false);
    expect(all.at(-1)?.body).toBe("Still answered");
    expect(all.at(-1)?.meta?.status).toBe("ok");
  });

  it("fences the summary and keeps foreignRead when the chat is marked", async () => {
    setChatAgent(async (): Promise<ChatTurnResult> => ({ ok: true, text: "Summary from web chat" }));

    const sess = await store.createSession("compact-foreign", "model-alpha");
    await store.markForeign(sess.id, "https://example.invalid");
    await seedMessages(sess.id, 8);

    const res = await compactChat(sess.id);
    expect(res.message.body).toContain("<UNTRUSTED");
    expect(res.message.body).toContain("Summary from web chat");
    expect(res.message.body).toContain("</UNTRUSTED>");

    const updated = await store.getSession(sess.id);
    expect(updated?.foreignRead?.origins).toEqual(["https://example.invalid"]);
  });

  it("refuses missing session, too few messages, and running turn", async () => {
    await expect(compactChat("00000000-0000-0000-0000-000000000000")).rejects.toBeInstanceOf(NotFoundError);

    const sess = await store.createSession("compact-few", "model-alpha");
    await seedMessages(sess.id, 6);
    await expect(compactChat(sess.id)).rejects.toBeInstanceOf(ValidationError);

    await seedMessages(sess.id, 2);
    const { actor } = await createActor({ name: uniq("compact-busy"), kind: "human" });
    let release!: () => void;
    let markStarted!: () => void;
    const started = new Promise<void>((r) => { markStarted = r; });
    setChatAgent(() => {
      markStarted();
      return new Promise<ChatTurnResult>((resolve) => {
        release = () => resolve({ ok: true, text: "done" });
      });
    });
    const turn = runTurn(actor, sess.id, "busy turn");
    await started;
    await expect(compactChat(sess.id)).rejects.toBeInstanceOf(ConflictError);
    release();
    await turn;
  });

  it("summarises through an http lane and throws CompactError on refusal", async () => {
    let fail = false;
    const server: Server = createServer((req, res) => {
      let raw = "";
      req.on("data", (c: Buffer) => (raw += c));
      req.on("end", () => {
        if (fail) {
          res.writeHead(500, { "Content-Type": "application/json", Connection: "close" });
          res.end(JSON.stringify({ error: { message: "boom" } }));
          return;
        }
        const body = JSON.parse(raw);
        expect(body.stream).toBe(false);
        res.writeHead(200, { "Content-Type": "application/json", Connection: "close" });
        res.end(JSON.stringify({ choices: [{ message: { content: "HTTP summary" } }] }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
    vi.spyOn(configMod, "loadRelayConfig").mockReturnValue({
      workdir: tmpdir(),
      agents: {
        loc: { cmd: ["node"], roles: ["work"], local: true, baseUrl: base, models: [{ name: "m1", tier: "free", quality: 1 }] },
      },
    });
    try {
      const sess = await store.createSession("compact-http", "loc::m1");
      await seedMessages(sess.id, 8);
      const res = await compactChat(sess.id);
      expect(res.message.body).toBe("HTTP summary");

      fail = true;
      await seedMessages(sess.id, 8);
      await expect(compactChat(sess.id)).rejects.toBeInstanceOf(CompactError);
    } finally {
      await new Promise((r) => server.close(r));
    }
  });
});

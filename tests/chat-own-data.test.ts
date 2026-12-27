import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import { eq } from "drizzle-orm";
import { db } from "../src/db/client.js";
import { chatQuestions } from "../src/db/schema.js";
import * as store from "../src/chat/store.js";
import { runTurn } from "../src/chat/turns.js";
import { answerQuestion } from "../src/chat/gate.js";
import { createActor } from "../src/services/actors.js";
import { deleteNote, saveNote } from "../src/services/notes.js";
import { setSetting } from "../src/services/settings.js";
import * as configMod from "../src/relay/config.js";
import { CATALOG_CACHE } from "../src/chat/catalog.js";

process.env.EMBED_PROVIDER = "fake";

const uniq = (prefix: string) => `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;

async function waitForQuestion(sessionId: string, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const qs = await store.listQuestions(sessionId);
    if (qs.length > 0) return qs[0];
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`timed out waiting for an open question on ${sessionId}`);
}

describe("a free model asks before it reads the owner's data", () => {
  let server: Server;
  let base: string;
  let bodies: any[] = [];
  let calls: { name: string; args: string }[] = [];

  beforeEach(async () => {
    bodies = [];
    CATALOG_CACHE.clear();
    server = createServer((req, res) => {
      let raw = "";
      req.on("data", (c: Buffer) => (raw += c));
      req.on("end", () => {
        if (req.method === "GET") {
          res.writeHead(req.url?.includes("/models") ? 200 : 404, { "Content-Type": "application/json", Connection: "close" });
          res.end(JSON.stringify({ data: [] }));
          return;
        }
        bodies.push(raw ? JSON.parse(raw) : {});
        const call = calls[bodies.length - 1];
        res.writeHead(200, { "Content-Type": "application/json", Connection: "close" });
        res.end(JSON.stringify({
          choices: [{
            message: call
              ? { role: "assistant", tool_calls: [{ id: `c${bodies.length}`, type: "function", function: { name: call.name, arguments: call.args } }] }
              : { role: "assistant", content: "done" },
          }],
        }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
    vi.spyOn(configMod, "loadRelayConfig").mockReturnValue({
      workdir: "/tmp",
      agents: { openrouter: { cmd: [], type: "http", baseUrl: base, keySetting: "openrouterApiKey", roles: [] } },
    });
    await setSetting("openrouterApiKey", "k");
  });

  afterEach(async () => {
    await new Promise((r) => server.close(r));
    vi.restoreAllMocks();
  });

  const toolResults = () => bodies.flatMap((b) => (b.messages ?? []).filter((m: any) => m.role === "tool").map((m: any) => String(m.content)));

  it("a free model asks before it searches the notes", async () => {
    const { actor } = await createActor({ name: uniq("own-data"), kind: "human" });
    const secretWord = uniq("houserule");
    const note = await saveNote(actor.id, { body: `${secretWord}: never on a Friday`, scope: "global", kind: "rule" });
    try {
      calls = [{ name: "knowledge_search", args: JSON.stringify({ query: "rules" }) }];
      const sess = await store.createSession("own data", "openrouter::x/y:free");
      const turn = runTurn(actor, sess.id, "what are my rules");
      const q = await waitForQuestion(sess.id);
      expect(q.tool).toBe("knowledge_search");
      expect(q.detail).toMatchObject({ kind: "own-data", always: "notes, tickets and browser pages" });
      expect((q.detail as { input: string }).input).toContain("knowledge_search");
      await answerQuestion(q.id, { answer: "no" });
      await turn;

      expect(toolResults()).toEqual(["The owner declined."]);
      expect(JSON.stringify(bodies)).not.toContain(secretWord);
    } finally {
      await deleteNote(actor.id, note.id, note.version);
    }
  });

  it("allowed for the chat, the next call goes through", async () => {
    const { actor } = await createActor({ name: uniq("own-data-always"), kind: "human" });
    calls = [{ name: "knowledge_search", args: JSON.stringify({ query: "rules" }) }, { name: "board_tickets", args: "{}" }];
    const sess = await store.createSession("own data always", "openrouter::x/y:free");
    const turn = runTurn(actor, sess.id, "look around");
    const q = await waitForQuestion(sess.id);
    await answerQuestion(q.id, { answer: "always" });
    await turn;

    expect(bodies).toHaveLength(3);
    expect(toolResults()).not.toContain("The owner declined.");
    const asked = await db.select().from(chatQuestions).where(eq(chatQuestions.sessionId, sess.id));
    expect(asked).toHaveLength(1);
  });

  it("a model that is not free is not asked", async () => {
    const { actor } = await createActor({ name: uniq("own-data-paid"), kind: "human" });
    calls = [{ name: "knowledge_search", args: JSON.stringify({ query: "rules" }) }];
    const sess = await store.createSession("own data paid", "openrouter::x/y");
    await runTurn(actor, sess.id, "what are my rules");

    expect(bodies).toHaveLength(2);
    const asked = await db.select().from(chatQuestions).where(eq(chatQuestions.sessionId, sess.id));
    expect(asked).toHaveLength(0);
  });
});

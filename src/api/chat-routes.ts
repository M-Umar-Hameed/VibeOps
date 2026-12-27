import type { Hono } from "hono";
import type { Actor } from "../db/schema.js";
import { requireAdmin } from "./auth.js";
import * as store from "../chat/store.js";
import { isRunning, liveTurn } from "../chat/live.js";
import { isWriting, runTurn, getChatOutput, stopTurn, lookupGateTurn } from "../chat/turns.js";
import { compactChat, CompactError } from "../chat/compact.js";
import { chatCopyState, chatCopyDiff, chatCopyHasUnmergedCommits, chatCopyRewind, takeOver, updateFromBase, undoLast, discardChatCopy } from "../chat/workspace.js";
import { deletePrRecord } from "../chat/publish.js";
import { listPrograms, programOutput, stopProgram, stopSessionPrograms } from "../chat/program.js";
import { answerQuestion, decide } from "../chat/gate.js";
import { randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { marksFile } from "../browser/marks-run.js";
import { eq } from "drizzle-orm";
import { db } from "../db/client.js";
import { projects } from "../db/schema.js";
import { chatSkills } from "../chat/skills.js";
import { answerProposal } from "../chat/proposals.js";
import { linkedUploads, removeUnlinkedUploads } from "../chat/attachments.js";
import { clientError } from "../services/errors.js";
import { loadRelayConfig } from "../relay/config.js";
import { applyEffort, effortLevels, EffortError, splitEffort } from "../relay/effort.js";
import { buildRoster, laneFiles, laneLevelReasons, laneLevels, laneReadsSecrets, parseModelRef } from "../chat/roster.js";
import { contextWindow } from "../chat/context-window.js";
import { DEFAULT_CONTEXT_TOKENS } from "../chat/loop.js";
import { fetchCatalog } from "../chat/catalog.js";
import { getSetting } from "../services/settings.js";
import { deleteChatDoc, deleteSessionDocs, moveChatDoc } from "../services/knowledge.js";
import { handover, HANDOVER_OVERHEAD, handoverText, recentSessions, STOPPED_LABEL } from "../services/handover.js";
import { emitEvent } from "./events.js";
import { listSchedules, createSchedule, updateSchedule, deleteSchedule } from "../chat/schedule.js";

type AppEnv = { Variables: { actor: Actor } };

const TITLE_MAX = 1000;
const MESSAGE_MAX = 200_000;
const GATE_BODY_MAX = 1_000_000;
const TITLE_TOO_LONG = `title must be at most ${TITLE_MAX} characters`;

const int = (v: string | undefined, fallback: number, max: number) => Math.min(max, Math.max(1, Math.floor(Number(v)) || fallback));

function checkChatModelEffort(ref: string): void {
  const { agent: agentName, model: rawModel } = parseModelRef(ref);
  const { effort } = splitEffort(rawModel);
  if (!effort) return;
  if (!agentName) {
    applyEffort({ cmd: [], roles: ["work"], type: "sdk" }, "sdk", rawModel, []);
    return;
  }
  const config = loadRelayConfig(process.env.VIBEOPS_RELAY_CONFIG);
  const def = config.agents[agentName];
  if (!def) return;
  applyEffort(def, agentName, rawModel, def.cmd ?? []);
}

export function registerChatRoutes(app: Hono<AppEnv>): void {
  app.get("/chat/skills", requireAdmin, async (c) => {
    const sessionId = c.req.query("session");
    let folder: string | undefined;
    if (sessionId) {
      const s = await store.getSession(sessionId);
      if (s?.projectId) {
        const [p] = await db.select({ repoPath: projects.repoPath }).from(projects).where(eq(projects.id, s.projectId)).limit(1);
        try {
          if (p?.repoPath && statSync(p.repoPath).isDirectory()) folder = p.repoPath;
        } catch {}
      }
    }
    return c.json(chatSkills(folder).map(({ name, description }) => ({ name, description })));
  });

  app.get("/chat/models", requireAdmin, async (c) => {
    try {
      const config = loadRelayConfig(process.env.VIBEOPS_RELAY_CONFIG);
      const roster = buildRoster(config);
      // http lanes: models come from the provider catalog, keyed by the saved
      // API key. No key or provider down -> models stay as buildRoster left them.
      for (const entry of roster) {
        const def = config.agents[entry.agent];
        if (def?.type !== "http" || !def.baseUrl || !def.keySetting) continue;
        const key = await getSetting(def.keySetting);
        if (!key) continue;
        const catalog = await fetchCatalog(def.baseUrl, key);
        // Saved models are favourites the operator picked; keep exactly those,
        // just looking up each one's tool support in the catalog by id. An
        // empty catalog means the fetch itself failed (provider down) - leave
        // toolCapable unset rather than asserting false, so the UI stays quiet
        // about a fact it doesn't actually know instead of showing it wrong.
        entry.models = def.models?.length
          ? def.models.map((m) => {
              const efforts = effortLevels(def, m.name, entry.agent);
              if (catalog.length === 0) return { name: m.name, efforts };
              return { name: m.name, toolCapable: catalog.find((c) => c.id === m.name)?.tools ?? false, efforts };
            })
          : catalog.map((m) => ({ name: m.id, toolCapable: m.tools, efforts: effortLevels(def, m.id, entry.agent) }));
      }
      return c.json(roster.map((r) => {
        const def = config.agents[r.agent];
        const levels = laneLevels(def);
        const levelReasons = laneLevelReasons(def);
        return {
          ...r,
          files: laneFiles(def),
          secrets: laneReadsSecrets(def),
          levels,
          ...(Object.keys(levelReasons).length ? { levelReasons } : {}),
        };
      }));
    } catch (e) {
      return c.json({ error: (e as Error).message }, 500);
    }
  });

  // Called by the agy PreToolUse hook; authenticated by the per-turn random key.
  app.post("/chat/gate", async (c) => {
    const contentLength = Number(c.req.header("content-length") ?? "0");
    if (Number.isFinite(contentLength) && contentLength > GATE_BODY_MAX) {
      return c.json({ decision: "deny", reason: "request body too large" }, 413);
    }
    let raw: string;
    try {
      raw = await c.req.text();
    } catch {
      return c.json({ decision: "deny", reason: "could not read request body" }, 400);
    }
    if (Buffer.byteLength(raw, "utf8") > GATE_BODY_MAX) {
      return c.json({ decision: "deny", reason: "request body too large" }, 413);
    }
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      return c.json({ decision: "deny", reason: "invalid JSON body" }, 400);
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return c.json({ decision: "deny", reason: "request body must be an object" }, 400);
    }
    const { turn, key, tool, args } = body as { turn?: unknown; key?: unknown; tool?: unknown; args?: unknown };
    if (typeof turn !== "string" || !turn || typeof key !== "string" || !key || typeof tool !== "string" || !tool.trim()) {
      return c.json({ decision: "deny", reason: "missing turn, key, or tool" }, 400);
    }
    const gate = lookupGateTurn(turn, key);
    if (!gate) {
      return c.json({ decision: "deny", reason: "invalid or expired turn key" }, 403);
    }
    try {
      const decision = await decide({
        sessionId: gate.sessionId,
        turnId: turn,
        tool,
        input: args ?? {},
        ...(gate.promptFile ? { promptFile: gate.promptFile } : {}),
      });
      if (decision?.kind === "allow") return c.json({ decision: "allow" });
      return c.json({ decision: "deny", reason: decision?.kind === "refuse" && decision.text ? decision.text : "denied" });
    } catch {
      return c.json({ decision: "deny", reason: "gate error" }, 500);
    }
  });

  app.get("/sessions/recent", requireAdmin, async (c) => {
    const projectId = c.req.query("projectId") || undefined;
    if (projectId && !store.UUID_RE.test(projectId)) return c.json({ error: "projectId must be a project id" }, 400);
    const list = await recentSessions({ projectId, limit: 8 });
    return c.json({
      sessions: list.map((s) => ({ ...s, why: s.stopped ? STOPPED_LABEL[s.stopped] : null })),
    });
  });

  app.get("/sessions/handover", requireAdmin, async (c) => {
    const ref = c.req.query("ref")?.trim();
    if (!ref) return c.json({ error: "ref required" }, 400);
    return c.json({ text: handoverText(await handover(ref)) });
  });

  app.post("/chat/sessions", requireAdmin, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const continueFrom = typeof body.continueFrom === "string" && body.continueFrom.trim() ? body.continueFrom.trim() : undefined;
    const title = typeof body.title === "string" ? body.title : undefined;
    if (title && title.length > TITLE_MAX) return c.json({ error: TITLE_TOO_LONG }, 400);
    const model = typeof body.model === "string" && body.model ? body.model : "sonnet";
    const bodyProjectId = typeof body.projectId === "string" ? body.projectId : null;
    if (bodyProjectId && !(await store.projectExists(bodyProjectId))) {
      return c.json({ error: "project not found" }, 400);
    }
    if (body.freedom !== undefined && !store.isFreedom(body.freedom)) {
      return c.json({ error: "invalid freedom level" }, 400);
    }
    const freedom = body.freedom;
    if (!continueFrom && freedom !== undefined && freedom !== "read" && !bodyProjectId) {
      return c.json({ error: "a chat without a project must stay at read" }, 400);
    }
    try {
      checkChatModelEffort(model);
    } catch (e) {
      if (e instanceof EffortError) return c.json({ error: e.message }, 400);
    }
    if (!continueFrom) {
      return c.json(await store.createSession(title, model, bodyProjectId, freedom), 201);
    }
    const { agent: agentName, model: rawModel } = parseModelRef(model);
    const agentDef = agentName ? loadRelayConfig(process.env.VIBEOPS_RELAY_CONFIG).agents[agentName] : undefined;
    const win = contextWindow(agentDef, splitEffort(rawModel).model ?? "") ?? DEFAULT_CONTEXT_TOKENS;
    // A quarter of the context window in tokens, at 4 signs per token, equals win signs.
    const maxChars = Math.max(0, Math.min(40_000, win) - HANDOVER_OVERHEAD);
    const h = await handover(continueFrom, { maxChars });
    const resolvedProject = bodyProjectId ?? (h.projectId && await store.projectExists(h.projectId) ? h.projectId : null);
    if (freedom !== undefined && freedom !== "read" && !resolvedProject) {
      return c.json({ error: "a chat without a project must stay at read" }, 400);
    }
    const session = await store.createSession(title ?? h.title.slice(0, TITLE_MAX), model, resolvedProject, freedom);
    await store.appendMessage({
      sessionId: session.id,
      role: "assistant",
      body: handoverText(h),
      meta: {
        status: "ok",
        summary: { upTo: "", count: h.said, from: { title: h.title, program: h.program } },
      },
    });
    return c.json(session, 201);
  });

  app.get("/chat/sessions", requireAdmin, async (c) => {
    const limit = int(c.req.query("limit"), 50, 200);
    const raw = c.req.query("before");
    const before = raw ? new Date(raw) : undefined;
    if (before && Number.isNaN(before.getTime())) return c.json({ error: "before must be a date" }, 400);
    const projectId = c.req.query("projectId") || undefined;
    if (projectId && !store.UUID_RE.test(projectId)) return c.json({ error: "projectId must be a project id" }, 400);
    const rows = await store.listSessions({ q: c.req.query("q"), limit: limit + 1, before, projectId });
    const sessions = rows.slice(0, limit).map(({ openQuestion, needsYou, ...s }) => {
      const running = isRunning(s.id);
      return { ...s, running, state: openQuestion ? "needs" : running ? "works" : needsYou ? "needs" : null };
    });
    return c.json({ sessions, more: rows.length > limit });
  });

  app.get("/chat/sessions/:id", requireAdmin, async (c) => {
    const s = await store.getSession(c.req.param("id"));
    if (!s) return c.json({ error: "session not found" }, 404);
    const before = c.req.query("before");
    if (before && !store.UUID_RE.test(before)) return c.json({ error: "before must be a message id" }, 400);
    const page = await store.getMessagePage(s.id, int(c.req.query("limit"), 100, 500), before);
    return c.json({ session: s, ...page, running: isRunning(s.id), turn: liveTurn(s.id) });
  });

  app.post("/chat/sessions/:id/messages", requireAdmin, async (c) => {
    const id = c.req.param("id");
    const session = await store.getSession(id);
    if (!session) {
      return c.json({ error: "session not found" }, 404);
    }
    const body = await c.req.json().catch(() => ({}));
    if (typeof body.body !== "string" || !body.body.trim()) {
      return c.json({ error: "body required" }, 400);
    }
    if (body.body.length > MESSAGE_MAX) return c.json({ error: `message must be at most ${MESSAGE_MAX} characters` }, 400);
    if (body.plan !== undefined && typeof body.plan !== "boolean") return c.json({ error: "plan must be true or false" }, 400);
    const model = typeof body.model === "string" && body.model ? body.model : undefined;
    try {
      checkChatModelEffort(model ?? session.model);
    } catch (e) {
      if (e instanceof EffortError) return c.json({ error: e.message }, 400);
      throw e;
    }
    let replaceFrom: string | undefined;
    if (body.replaceFrom !== undefined && body.replaceFrom !== null) {
      const from = typeof body.replaceFrom === "string" ? await store.getMessage(body.replaceFrom) : undefined;
      if (!from || from.sessionId !== id || from.role !== "user") return c.json({ error: "replaceFrom must be a user message of this session" }, 400);
      replaceFrom = from.id;
    }
    if (isRunning(id)) {
      return c.json({ error: "a turn is already running for this session" }, 409);
    }
    const turn = randomUUID();
    // Answered once the question is stored, so a reload shows it; the turn itself is polled via /output.
    let stored = false;
    await new Promise<void>((done) => {
      runTurn(c.get("actor"), id, body.body, model, { turn, replaceFrom, plan: body.plan === true, ready: () => { stored = true; done(); } }).catch(() => {}).finally(done);
    });
    if (!stored) return c.json({ error: "the message could not be stored" }, 500);
    emitEvent("chat.changed", { id });
    return c.json({ turn }, 202);
  });

  app.post("/chat/messages/:id/proposals/:index", requireAdmin, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    if (typeof body.accept !== "boolean") return c.json({ error: "accept must be true or false" }, 400);
    if (body.build !== undefined && typeof body.build !== "boolean") return c.json({ error: "build must be true or false" }, 400);
    try {
      const proposal = await answerProposal(c.get("actor"), c.req.param("id"), Number(c.req.param("index")), body.accept, isWriting, body.build === true);
      emitEvent("chat.changed", { id: (await store.getMessage(c.req.param("id")))?.sessionId });
      return c.json(proposal);
    } catch (e) {
      const known = clientError(e);
      if (!known) throw e;
      return c.json({ error: known.message }, known.status);
    }
  });

  app.post("/chat/sessions/:id/compact", requireAdmin, async (c) => {
    const id = c.req.param("id");
    try {
      const result = await compactChat(id);
      emitEvent("chat.changed", { id });
      return c.json({ ok: true, count: result.count, upTo: result.upTo });
    } catch (e) {
      if (e instanceof CompactError) return c.json({ error: e.message }, 502);
      const known = clientError(e);
      if (!known) throw e;
      return c.json({ error: known.message }, known.status);
    }
  });

  app.post("/chat/sessions/:id/stop", requireAdmin, async (c) => {
    const id = c.req.param("id");
    if (!(await store.getSession(id))) {
      return c.json({ error: "session not found" }, 404);
    }
    return c.json({ ok: true, stopped: stopTurn(id) });
  });

  app.get("/chat/sessions/:id/output", requireAdmin, async (c) => {
    return c.json(await getChatOutput(c.req.param("id"), {
      turn: c.req.query("turn"),
      after: Number(c.req.query("after")) || 0,
      wait: Math.min(25, Math.max(0, Number(c.req.query("wait")) || 0)),
    }));
  });

  app.get("/chat/sessions/:id/copy", requireAdmin, async (c) => {
    const id = c.req.param("id");
    if (!(await store.getSession(id))) return c.json({ error: "session not found" }, 404);
    try {
      return c.json(await chatCopyState(id));
    } catch (e) {
      const known = clientError(e);
      if (!known) throw e;
      return c.json({ error: known.message }, known.status);
    }
  });

  app.get("/chat/sessions/:id/copy/diff", requireAdmin, async (c) => {
    const id = c.req.param("id");
    if (!(await store.getSession(id))) return c.json({ error: "session not found" }, 404);
    const commit = c.req.query("commit");
    try {
      const diff = await chatCopyDiff(id, commit);
      if (diff === null) return c.json({ error: "chat copy not found" }, 404);
      return c.json({ diff });
    } catch (e) {
      const known = clientError(e);
      if (!known) throw e;
      return c.json({ error: known.message }, known.status);
    }
  });

  app.get("/chat/sessions/:id/copy/rewind", requireAdmin, async (c) => {
    const id = c.req.param("id");
    if (!(await store.getSession(id))) return c.json({ error: "session not found" }, 404);
    const from = c.req.query("from");
    if (!from || !store.UUID_RE.test(from)) return c.json({ error: "from must be a message id" }, 400);
    try {
      return c.json(await chatCopyRewind(id, from));
    } catch (e) {
      const known = clientError(e);
      if (!known) throw e;
      return c.json({ error: known.message }, known.status);
    }
  });

  app.post("/chat/sessions/:id/copy/take-over", requireAdmin, async (c) => {
    const id = c.req.param("id");
    if (!(await store.getSession(id))) return c.json({ error: "session not found" }, 404);
    if (isRunning(id)) return c.json({ error: "a turn is already running for this session" }, 409);
    try {
      await takeOver(id);
      emitEvent("chat.changed", { id });
      return c.json(await chatCopyState(id));
    } catch (e) {
      const known = clientError(e);
      if (!known) throw e;
      return c.json({ error: known.message }, known.status);
    }
  });

  app.post("/chat/sessions/:id/copy/update", requireAdmin, async (c) => {
    const id = c.req.param("id");
    if (!(await store.getSession(id))) return c.json({ error: "session not found" }, 404);
    if (isRunning(id)) return c.json({ error: "a turn is already running for this session" }, 409);
    try {
      const state = await updateFromBase(id);
      emitEvent("chat.changed", { id });
      return c.json(state);
    } catch (e) {
      const known = clientError(e);
      if (!known) throw e;
      return c.json({ error: known.message }, known.status);
    }
  });

  app.post("/chat/sessions/:id/copy/undo", requireAdmin, async (c) => {
    const id = c.req.param("id");
    if (!(await store.getSession(id))) return c.json({ error: "session not found" }, 404);
    if (isRunning(id)) return c.json({ error: "a turn is already running for this session" }, 409);
    try {
      await undoLast(id);
      emitEvent("chat.changed", { id });
      return c.json(await chatCopyState(id));
    } catch (e) {
      const known = clientError(e);
      if (!known) throw e;
      return c.json({ error: known.message }, known.status);
    }
  });

  app.delete("/chat/sessions/:id/copy", requireAdmin, async (c) => {
    const id = c.req.param("id");
    if (!(await store.getSession(id))) return c.json({ error: "session not found" }, 404);
    if (isRunning(id)) return c.json({ error: "a turn is already running for this session" }, 409);
    try {
      await discardChatCopy(id);
      emitEvent("chat.changed", { id });
      return c.json({ ok: true });
    } catch (e) {
      const known = clientError(e);
      if (!known) throw e;
      return c.json({ error: known.message }, known.status);
    }
  });

  app.delete("/chat/sessions/:id", requireAdmin, async (c) => {
    const id = c.req.param("id");
    const session = await store.getSession(id);
    if (!session) {
      return c.json({ error: "session not found" }, 404);
    }
    // Chat is one-turn-at-a-time; never delete out from under a running agent.
    if (isRunning(id)) {
      return c.json({ error: "a turn is already running for this session" }, 409);
    }
    const discardCopy = c.req.query("discardCopy") === "1";
    try {
      if (discardCopy) {
        await discardChatCopy(id);
      } else {
        const state = await chatCopyState(id);
        if (state.exists) {
          const unmerged = await chatCopyHasUnmergedCommits(id);
          if (state.files.length > 0 || unmerged) {
            const changedFiles = state.files.length;
            return c.json({ error: `this chat has ${changedFiles} changed files that are not taken over`, changedFiles }, 409);
          }
        }
      }
    } catch (e) {
      const known = clientError(e);
      if (!known) throw e;
      return c.json({ error: known.message }, known.status);
    }
    const uploads = linkedUploads((await store.getMessages(id)).map((m) => m.body));
    // Chunks first, then rows: a mid-failure leaves chunks already gone (deleteChatDoc is
    // idempotent), never an orphaned transcript still searchable after the session is gone.
    await deleteChatDoc(store.chatRef(session.projectId, id));
    await deleteSessionDocs(await store.sdkSessionIds(id));
    await stopSessionPrograms(id);
    await store.deleteSession(id);
    await deletePrRecord(id);
    // An index update that ended between the two deletes above has written it again.
    await deleteChatDoc(store.chatRef(session.projectId, id));
    emitEvent("chat.changed", { id });
    await removeUnlinkedUploads(uploads);
    return c.json({ ok: true });
  });

  app.get("/chat/sessions/:id/programs", requireAdmin, async (c) => {
    const id = c.req.param("id");
    if (!(await store.getSession(id))) return c.json({ error: "session not found" }, 404);
    return c.json({ programs: listPrograms(id) });
  });

  app.get("/chat/sessions/:id/programs/:name/output", requireAdmin, async (c) => {
    const id = c.req.param("id");
    if (!(await store.getSession(id))) return c.json({ error: "session not found" }, 404);
    const out = programOutput(id, c.req.param("name"));
    if (out === undefined) return c.json({ error: "program not found" }, 404);
    return c.json({ output: out });
  });

  app.post("/chat/sessions/:id/programs/:name/stop", requireAdmin, async (c) => {
    const id = c.req.param("id");
    if (!(await store.getSession(id))) return c.json({ error: "session not found" }, 404);
    const ok = await stopProgram(id, c.req.param("name"));
    if (!ok) return c.json({ error: "program not found" }, 404);
    return c.json({ ok: true });
  });

  // Only the pictures that this chat's own browser_marks wrote.
  app.get("/chat/sessions/:id/marks/:file", requireAdmin, async (c) => {
    const file = marksFile(c.req.param("id"), c.req.param("file"));
    if (!file) return c.notFound();
    c.header("Content-Type", "image/png");
    return c.body(readFileSync(file));
  });

  app.get("/chat/sessions/:id/questions", requireAdmin, async (c) => {
    const id = c.req.param("id");
    if (!(await store.getSession(id))) return c.json({ error: "session not found" }, 404);
    return c.json({ questions: await store.listQuestions(id) });
  });

  app.post("/chat/questions/:id", requireAdmin, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    if (body.answer !== "once" && body.answer !== "always" && body.answer !== "everywhere" && body.answer !== "no") {
      return c.json({ error: "answer must be once, always, everywhere, or no" }, 400);
    }
    if (body.text !== undefined && typeof body.text !== "string") {
      return c.json({ error: "text must be a string" }, 400);
    }
    try {
      const updated = await answerQuestion(c.req.param("id"), { answer: body.answer, text: body.text });
      return c.json(updated);
    } catch (e) {
      const known = clientError(e);
      if (!known) throw e;
      return c.json({ error: known.message }, known.status);
    }
  });

  app.post("/chat/sessions/:id/trust", requireAdmin, async (c) => {
    const id = c.req.param("id");
    const updated = await store.liftTrust(id, c.get("actor").id);
    if (!updated) return c.json({ error: "session not found" }, 404);
    emitEvent("chat.changed", { id });
    return c.json(updated);
  });

  app.patch("/chat/sessions/:id", requireAdmin, async (c) => {
    const id = c.req.param("id");
    const session = await store.getSession(id);
    if (!session) {
      return c.json({ error: "session not found" }, 404);
    }
    const body = await c.req.json().catch(() => ({}));
    const title = typeof body.title === "string" ? body.title.trim() : undefined;
    const model = typeof body.model === "string" && body.model ? body.model : undefined;
    const projectId: string | null | undefined = body.projectId === null || typeof body.projectId === "string" ? body.projectId : undefined;
    if (body.freedom !== undefined && !store.isFreedom(body.freedom)) {
      return c.json({ error: "invalid freedom level" }, 400);
    }
    const freedom = body.freedom;
    if (title === "" || (title === undefined && model === undefined && projectId === undefined && freedom === undefined)) {
      return c.json({ error: "title required" }, 400);
    }
    if (title && title.length > TITLE_MAX) return c.json({ error: TITLE_TOO_LONG }, 400);
    if (projectId && !(await store.projectExists(projectId))) return c.json({ error: "project not found" }, 400);
    const targetProject = projectId !== undefined ? projectId : session.projectId;
    if (freedom !== undefined && freedom !== "read" && !targetProject) {
      return c.json({ error: "a chat without a project must stay at read" }, 400);
    }
    const moved = projectId !== undefined && projectId !== session.projectId;
    if (moved) {
      if (isRunning(id)) return c.json({ error: "a turn is already running for this session" }, 409);
      try {
        const state = await chatCopyState(id);
        if (state.exists) {
          const unmerged = await chatCopyHasUnmergedCommits(id);
          if (state.files.length > 0 || unmerged) {
            const [proj] = session.projectId
              ? await db.select({ name: projects.name }).from(projects).where(eq(projects.id, session.projectId)).limit(1)
              : [];
            const projName = proj?.name ?? "the old project";
            const n = state.files.length;
            const fileWord = n === 1 ? "file" : "files";
            return c.json({ error: `This chat has a copy of ${projName} with ${n} changed ${fileWord}. Take them over or throw them away first.` }, 409);
          }
          await discardChatCopy(id);
        }
      } catch (e) {
        const known = clientError(e);
        if (!known) throw e;
        return c.json({ error: known.message }, known.status);
      }
    }
    const updated = await store.updateSessionRuntime(id, { title, model, projectId, freedom });
    // After the chat itself: an index update that ends meanwhile sees the new project and moves its text too.
    if (moved) await moveChatDoc(store.chatRef(session.projectId, id), store.chatRef(projectId, id));
    emitEvent("chat.changed", { id });
    return c.json(updated);
  });

  app.get("/chat/sessions/:id/schedules", requireAdmin, async (c) => {
    const id = c.req.param("id");
    if (!(await store.getSession(id))) return c.json({ error: "session not found" }, 404);
    return c.json({ schedules: await listSchedules(id) });
  });

  app.post("/chat/sessions/:id/schedules", requireAdmin, async (c) => {
    const id = c.req.param("id");
    const session = await store.getSession(id);
    if (!session) return c.json({ error: "session not found" }, 404);
    const body = await c.req.json().catch(() => ({}));
    const model = typeof body.model === "string" && body.model ? body.model : session.model;
    try {
      checkChatModelEffort(model);
      return c.json(await createSchedule(id, body), 201);
    } catch (e) {
      if (e instanceof EffortError) return c.json({ error: e.message }, 400);
      const known = clientError(e);
      if (!known) throw e;
      return c.json({ error: known.message }, known.status);
    }
  });

  app.patch("/chat/schedules/:id", requireAdmin, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    try {
      if (typeof body.model === "string" && body.model) checkChatModelEffort(body.model);
      return c.json(await updateSchedule(c.req.param("id"), body));
    } catch (e) {
      if (e instanceof EffortError) return c.json({ error: e.message }, 400);
      const known = clientError(e);
      if (!known) throw e;
      return c.json({ error: known.message }, known.status);
    }
  });

  app.delete("/chat/schedules/:id", requireAdmin, async (c) => {
    try {
      await deleteSchedule(c.req.param("id"));
      return c.json({ ok: true });
    } catch (e) {
      const known = clientError(e);
      if (!known) throw e;
      return c.json({ error: known.message }, known.status);
    }
  });
}

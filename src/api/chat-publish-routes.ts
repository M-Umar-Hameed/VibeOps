import type { Context, Hono } from "hono";
import type { Actor } from "../db/schema.js";
import { requireAdmin } from "./auth.js";
import { emitEvent } from "./events.js";
import * as store from "../chat/store.js";
import { isRunning } from "../chat/live.js";
import { chatCopyState, keepAsBranch, proposeSquashMessage, takeOverSquash } from "../chat/workspace.js";
import { openPr, prComments, prState, proposePr, publishSupport, pushAgain } from "../chat/publish.js";
import { clientError } from "../services/errors.js";
import { redactSecrets } from "../forge/redact.js";

type AppEnv = { Variables: { actor: Actor } };

function replyError(c: Context<AppEnv>, e: unknown) {
  const known = clientError(e);
  if (known) return c.json({ error: redactSecrets(known.message) }, known.status);
  return c.json({ error: redactSecrets((e as Error)?.message ?? String(e)) }, 500);
}

export function registerChatPublishRoutes(app: Hono<AppEnv>): void {
  app.get("/chat/sessions/:id/publish", requireAdmin, async (c) => {
    const id = c.req.param("id");
    if (!(await store.getSession(id))) return c.json({ error: "session not found" }, 404);
    try {
      const support = await publishSupport(id);
      const squashMessage = await proposeSquashMessage(id).catch(() => null);
      const pr = support.ok ? await proposePr(id).catch(() => null) : null;
      return c.json({ ...support, squashMessage, pr });
    } catch (e) {
      return replyError(c, e);
    }
  });

  app.post("/chat/sessions/:id/copy/squash", requireAdmin, async (c) => {
    const id = c.req.param("id");
    if (!(await store.getSession(id))) return c.json({ error: "session not found" }, 404);
    if (isRunning(id)) return c.json({ error: "a turn is already running for this session" }, 409);
    const body = await c.req.json().catch(() => ({}));
    try {
      await takeOverSquash(id, body.message);
      emitEvent("chat.changed", { id });
      return c.json(await chatCopyState(id));
    } catch (e) {
      return replyError(c, e);
    }
  });

  app.post("/chat/sessions/:id/copy/keep-branch", requireAdmin, async (c) => {
    const id = c.req.param("id");
    if (!(await store.getSession(id))) return c.json({ error: "session not found" }, 404);
    if (isRunning(id)) return c.json({ error: "a turn is already running for this session" }, 409);
    const body = await c.req.json().catch(() => ({}));
    try {
      const result = await keepAsBranch(id, body.name);
      emitEvent("chat.changed", { id });
      return c.json(result);
    } catch (e) {
      return replyError(c, e);
    }
  });

  app.post("/chat/sessions/:id/pr", requireAdmin, async (c) => {
    const id = c.req.param("id");
    if (!(await store.getSession(id))) return c.json({ error: "session not found" }, 404);
    if (isRunning(id)) return c.json({ error: "a turn is already running for this session" }, 409);
    const body = await c.req.json().catch(() => ({}));
    try {
      const record = await openPr(id, { title: body.title, body: body.body, base: body.base });
      emitEvent("chat.changed", { id });
      return c.json(record);
    } catch (e) {
      return replyError(c, e);
    }
  });

  app.post("/chat/sessions/:id/pr/push", requireAdmin, async (c) => {
    const id = c.req.param("id");
    if (!(await store.getSession(id))) return c.json({ error: "session not found" }, 404);
    if (isRunning(id)) return c.json({ error: "a turn is already running for this session" }, 409);
    try {
      const state = await pushAgain(id);
      emitEvent("chat.changed", { id });
      return c.json(state);
    } catch (e) {
      return replyError(c, e);
    }
  });

  app.get("/chat/sessions/:id/pr", requireAdmin, async (c) => {
    const id = c.req.param("id");
    if (!(await store.getSession(id))) return c.json({ error: "session not found" }, 404);
    try {
      return c.json(await prState(id));
    } catch (e) {
      return replyError(c, e);
    }
  });

  app.post("/chat/sessions/:id/pr/comments", requireAdmin, async (c) => {
    const id = c.req.param("id");
    if (!(await store.getSession(id))) return c.json({ error: "session not found" }, 404);
    try {
      return c.json(await prComments(id));
    } catch (e) {
      return replyError(c, e);
    }
  });
}

import type { Context, Hono } from "hono";
import { loadRelayConfig } from "../relay/config.js";
import { requireAdmin } from "./auth.js";
import { startCouncil, submitAnswers, resumeCouncil, stopCouncil, deleteCouncil, createTicketFromCouncil, getCouncil, getCouncilOutput, listCouncils } from "../council/runs.js";
import { ConflictError, NotFoundError, publicMessage } from "../services/errors.js";
import type { Actor } from "../db/schema.js";

type AppEnv = { Variables: { actor: Actor } };

function config() {
  return loadRelayConfig(process.env.VIBEOPS_RELAY_CONFIG);
}

// undefined = malformed JSON; a non-object body reads as empty so field checks report it.
async function jsonObject(c: Context): Promise<Record<string, any> | undefined> {
  try {
    const b = await c.req.json();
    return b && typeof b === "object" && !Array.isArray(b) ? b : {};
  } catch {
    return undefined;
  }
}

export function registerCouncilRoutes(app: Hono<AppEnv>): void {
  app.post("/council/evaluate", requireAdmin, async (c) => {
    const body = await jsonObject(c);
    if (!body) return c.json({ error: "invalid JSON body" }, 400);
    const { prompt, projectId } = body;
    if (!prompt || typeof prompt !== "string") return c.json({ error: "prompt string required" }, 400);
    try {
      const res = await startCouncil(c.get("actor").id, config(), { prompt, projectId });
      return c.json(res, 201);
    } catch (e: any) {
      if (e instanceof ConflictError || e instanceof NotFoundError) throw e;
      return c.json({ error: publicMessage(e) }, 400);
    }
  });

  app.get("/council", requireAdmin, async (c) => {
    return c.json(listCouncils());
  });

  app.get("/council/:id", requireAdmin, async (c) => {
    try {
      return c.json(getCouncil(c.req.param("id")));
    } catch (e: any) {
      return c.json({ error: publicMessage(e) }, 404);
    }
  });

  app.get("/council/:id/output", requireAdmin, async (c) => {
    const after = Number(c.req.query("after")) || 0;
    const out = getCouncilOutput(c.req.param("id"), after);
    if (!out) return c.json({ error: "not found" }, 404);
    return c.json(out);
  });

  app.post("/council/:id/answers", requireAdmin, async (c) => {
    const body = await jsonObject(c);
    if (!body) return c.json({ error: "invalid JSON body" }, 400);
    const { answers } = body;
    if (!Array.isArray(answers)) return c.json({ error: "answers array required" }, 400);
    try {
      await submitAnswers(c.req.param("id"), config(), answers);
      return c.json({ ok: true });
    } catch (e: any) {
      if (e instanceof ConflictError || e instanceof NotFoundError) throw e;
      return c.json({ error: publicMessage(e) }, 400);
    }
  });

  app.post("/council/:id/resume", requireAdmin, async (c) => {
    try {
      await resumeCouncil(c.req.param("id"), config());
      return c.json({ ok: true });
    } catch (e: any) {
      if (e instanceof ConflictError || e instanceof NotFoundError) throw e;
      return c.json({ error: publicMessage(e) }, 400);
    }
  });

  app.post("/council/:id/stop", requireAdmin, async (c) => {
    return c.json(stopCouncil(c.req.param("id")));
  });

  app.delete("/council/:id", requireAdmin, async (c) => {
    deleteCouncil(c.req.param("id"));
    return c.json({ ok: true });
  });

  app.post("/council/:id/create-ticket", requireAdmin, async (c) => {
    const body = await jsonObject(c);
    if (!body) return c.json({ error: "invalid JSON body" }, 400);
    const { projectId, force, requiresVerification } = body;
    if (!projectId) return c.json({ error: "projectId required" }, 400);
    try {
      const ticket = await createTicketFromCouncil(c.get("actor").id, c.req.param("id"), projectId, !!force, requiresVerification === true);
      return c.json(ticket, 201);
    } catch (e: any) {
      if (e instanceof ConflictError || e instanceof NotFoundError) throw e;
      return c.json({ error: publicMessage(e) }, 400);
    }
  });
}

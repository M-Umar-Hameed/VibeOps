import type { Hono } from "hono";
import type { Actor } from "../db/schema.js";
import { ForbiddenError } from "../services/errors.js";
import {
  getConnections, getDecisions, getGaps, getGrowth, getHead, getOrigin, getTopics, getUse, setLogQueryText,
} from "../services/knowledge-brain.js";
import { isBrainId } from "../services/knowledge-map.js";

type AppEnv = { Variables: { actor: Actor } };

export function registerKnowledgeBrainRoutes(app: Hono<AppEnv>): void {
  // Same rights as /knowledge/sources and /knowledge/map.
  app.use("/knowledge/brain/*", async (c, next) => {
    const actor = c.get("actor");
    if (!actor || (actor.role !== "member" && actor.role !== "admin")) throw new ForbiddenError("forbidden");
    await next();
  });

  app.post("/knowledge/brain/log-query-text", async (c) => {
    const actor = c.get("actor");
    if (!actor || actor.role !== "admin") throw new ForbiddenError("admin required");
    const body = await c.req.json().catch(() => null) as { on?: unknown } | null;
    if (!body || typeof body.on !== "boolean") return c.json({ error: "on must be a boolean" }, 400);
    return c.json(await setLogQueryText(body.on));
  });

  const brainId = (param: string) => (isBrainId(param) ? param : null);

  app.get("/knowledge/brain/:projectId/head", async (c) => {
    const id = brainId(c.req.param("projectId"));
    if (!id) return c.json({ error: "project must be main or a uuid" }, 400);
    return c.json(await getHead(id));
  });

  app.get("/knowledge/brain/:projectId/decisions", async (c) => {
    const id = brainId(c.req.param("projectId"));
    if (!id) return c.json({ error: "project must be main or a uuid" }, 400);
    const domain = c.req.query("domain");
    const offset = Number(c.req.query("offset") ?? 0);
    if (!Number.isInteger(offset) || offset < 0) return c.json({ error: "offset must be a whole number from 0" }, 400);
    return c.json(await getDecisions(id, { domain, offset }));
  });

  app.get("/knowledge/brain/:projectId/topics", async (c) => {
    const id = brainId(c.req.param("projectId"));
    if (!id) return c.json({ error: "project must be main or a uuid" }, 400);
    const groupParam = c.req.query("group");
    const group = groupParam !== undefined ? Number(groupParam) : undefined;
    if (group !== undefined && (!Number.isInteger(group) || group < 0)) {
      return c.json({ error: "group must be a whole number from 0" }, 400);
    }
    return c.json(await getTopics(id, group));
  });

  app.get("/knowledge/brain/:projectId/use", async (c) => {
    const id = brainId(c.req.param("projectId"));
    if (!id) return c.json({ error: "project must be main or a uuid" }, 400);
    const offset = Number(c.req.query("offset") ?? 0);
    if (!Number.isInteger(offset) || offset < 0) return c.json({ error: "offset must be a whole number from 0" }, 400);
    return c.json(await getUse(id, { offset }));
  });

  app.get("/knowledge/brain/:projectId/gaps", async (c) => {
    const id = brainId(c.req.param("projectId"));
    if (!id) return c.json({ error: "project must be main or a uuid" }, 400);
    return c.json(await getGaps(id));
  });

  app.get("/knowledge/brain/:projectId/growth", async (c) => {
    const id = brainId(c.req.param("projectId"));
    if (!id) return c.json({ error: "project must be main or a uuid" }, 400);
    return c.json(await getGrowth(id));
  });

  app.get("/knowledge/brain/:projectId/connections", async (c) => {
    const id = brainId(c.req.param("projectId"));
    if (!id) return c.json({ error: "project must be main or a uuid" }, 400);
    return c.json(await getConnections(id));
  });

  app.get("/knowledge/brain/:projectId/origin", async (c) => {
    const id = brainId(c.req.param("projectId"));
    if (!id) return c.json({ error: "project must be main or a uuid" }, 400);
    return c.json(await getOrigin(id));
  });
}

import type { Hono } from "hono";
import type { Actor } from "../db/schema.js";
import { ForbiddenError } from "../services/errors.js";
import { getBrainDetail, getKnowledgeMap, getSharedPairs, isBrainId } from "../services/knowledge-map.js";

type AppEnv = { Variables: { actor: Actor } };

export function registerKnowledgeMapRoutes(app: Hono<AppEnv>): void {
  // The same rights as /knowledge/sources.
  app.use("/knowledge/map/*", async (c, next) => {
    const actor = c.get("actor");
    if (!actor || (actor.role !== "member" && actor.role !== "admin")) throw new ForbiddenError("forbidden");
    await next();
  });

  app.get("/knowledge/map", async (c) => {
    const actor = c.get("actor");
    if (!actor || (actor.role !== "member" && actor.role !== "admin")) throw new ForbiddenError("forbidden");
    return c.json(await getKnowledgeMap());
  });

  app.get("/knowledge/map/shared", async (c) => {
    const a = c.req.query("a") ?? "";
    const b = c.req.query("b") ?? "";
    if (!isBrainId(a) || !isBrainId(b)) return c.json({ error: "a and b must be main or a uuid" }, 400);
    return c.json(await getSharedPairs(a, b));
  });

  app.get("/knowledge/map/:projectId", async (c) => {
    const id = c.req.param("projectId");
    if (!isBrainId(id)) return c.json({ error: "project must be main or a uuid" }, 400);
    return c.json(await getBrainDetail(id));
  });
}

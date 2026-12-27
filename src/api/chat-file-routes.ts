import type { Hono } from "hono";
import type { Actor } from "../db/schema.js";
import { requireAdmin } from "./auth.js";
import { listProjectFiles, listTree, readContent, SearchTimeoutError, searchText } from "../chat/files.js";

type AppEnv = { Variables: { actor: Actor } };

export function registerChatFileRoutes(app: Hono<AppEnv>): void {
  app.get("/projects/:id/files", requireAdmin, async (c) => {
    return c.json(await listProjectFiles(c.req.param("id")));
  });

  app.get("/chat/sessions/:id/files", requireAdmin, async (c) => {
    return c.json(await listTree(c.req.param("id")));
  });

  app.get("/chat/sessions/:id/files/content", requireAdmin, async (c) => {
    return c.json(await readContent(c.req.param("id"), c.req.query("path") ?? ""));
  });

  app.get("/chat/sessions/:id/files/search", requireAdmin, async (c) => {
    const q = c.req.query("q") ?? "";
    const regex = c.req.query("regex") === "1";
    try {
      return c.json(await searchText(c.req.param("id"), q, regex, c.req.raw.signal));
    } catch (e) {
      if (e instanceof SearchTimeoutError) return c.json({ error: e.message }, 504);
      throw e;
    }
  });
}

import type { Hono } from "hono";
import type { Actor } from "../db/schema.js";
import { requireAdmin } from "./auth.js";
import * as store from "../chat/store.js";
import { isRunning, runTurn, getChatOutput, stopTurn } from "../chat/turns.js";
import { loadRelayConfig } from "../relay/config.js";
import { buildRoster } from "../chat/roster.js";
import { fetchCatalog } from "../chat/catalog.js";
import { getSetting } from "../services/settings.js";
import { deleteChatDoc } from "../services/knowledge.js";

type AppEnv = { Variables: { actor: Actor } };

const TITLE_MAX = 1000;
const MESSAGE_MAX = 200_000;
const TITLE_TOO_LONG = `title must be at most ${TITLE_MAX} characters`;

export function registerChatRoutes(app: Hono<AppEnv>): void {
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
              if (catalog.length === 0) return { name: m.name };
              return { name: m.name, toolCapable: catalog.find((c) => c.id === m.name)?.tools ?? false };
            })
          : catalog.map((m) => ({ name: m.id, toolCapable: m.tools }));
      }
      return c.json(roster);
    } catch (e) {
      return c.json({ error: (e as Error).message }, 500);
    }
  });

  app.post("/chat/sessions", requireAdmin, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const title = typeof body.title === "string" ? body.title : undefined;
    if (title && title.length > TITLE_MAX) return c.json({ error: TITLE_TOO_LONG }, 400);
    const model = typeof body.model === "string" && body.model ? body.model : "sonnet";
    const projectId = typeof body.projectId === "string" ? body.projectId : null;
    if (projectId && !(await store.projectExists(projectId))) {
      return c.json({ error: "project not found" }, 400);
    }
    return c.json(await store.createSession(title, model, projectId), 201);
  });

  app.get("/chat/sessions", requireAdmin, async (c) => {
    return c.json(await store.listSessions());
  });

  app.get("/chat/sessions/:id", requireAdmin, async (c) => {
    const s = await store.getSession(c.req.param("id"));
    if (!s) return c.json({ error: "session not found" }, 404);
    return c.json({ session: s, messages: await store.getMessages(s.id) });
  });

  app.post("/chat/sessions/:id/messages", requireAdmin, async (c) => {
    const id = c.req.param("id");
    if (!(await store.getSession(id))) {
      return c.json({ error: "session not found" }, 404);
    }
    const body = await c.req.json().catch(() => ({}));
    if (typeof body.body !== "string" || !body.body.trim()) {
      return c.json({ error: "body required" }, 400);
    }
    if (body.body.length > MESSAGE_MAX) return c.json({ error: `message must be at most ${MESSAGE_MAX} characters` }, 400);
    const model = typeof body.model === "string" && body.model ? body.model : undefined;
    if (isRunning(id)) {
      return c.json({ error: "a turn is already running for this session" }, 409);
    }
    // Fire-and-forget; polled via /output
    runTurn(c.get("actor"), id, body.body, model).catch(() => {});
    return c.json({ ok: true }, 202);
  });

  app.post("/chat/sessions/:id/stop", requireAdmin, async (c) => {
    const id = c.req.param("id");
    if (!(await store.getSession(id))) {
      return c.json({ error: "session not found" }, 404);
    }
    return c.json({ ok: true, stopped: stopTurn(id) });
  });

  app.get("/chat/sessions/:id/output", requireAdmin, async (c) => {
    const after = Number(c.req.query("after")) || 0;
    return c.json(getChatOutput(c.req.param("id"), after));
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
    // Ref mirrors src/chat/turns.ts: "<projectId>:<id>" project-scoped, bare "<id>" global.
    // Chunks first, then rows: a mid-failure leaves chunks already gone (deleteChatDoc is
    // idempotent), never an orphaned transcript still searchable after the session is gone.
    const ref = session.projectId ? `${session.projectId}:${id}` : id;
    await deleteChatDoc(ref);
    await store.deleteSession(id);
    return c.json({ ok: true });
  });

  app.patch("/chat/sessions/:id", requireAdmin, async (c) => {
    const id = c.req.param("id");
    if (!(await store.getSession(id))) {
      return c.json({ error: "session not found" }, 404);
    }
    const body = await c.req.json().catch(() => ({}));
    const title = typeof body.title === "string" ? body.title.trim() : "";
    if (!title) {
      return c.json({ error: "title required" }, 400);
    }
    if (title.length > TITLE_MAX) return c.json({ error: TITLE_TOO_LONG }, 400);
    return c.json(await store.renameSession(id, title));
  });
}

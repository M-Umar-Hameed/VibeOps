import type { Hono } from "hono";
import { eq } from "drizzle-orm";
import { db } from "../db/client.js";
import { projects, type Actor } from "../db/schema.js";
import { requireAdmin } from "./auth.js";
import { clientError } from "../services/errors.js";
import { redactSecrets } from "../forge/redact.js";
import { UUID_RE } from "../chat/store.js";
import {
  addMcpServer,
  deleteMcpServer,
  importCandidates,
  importServers,
  publicList,
  setMcpServerEnabled,
  toPublic,
  type ImportChoice,
} from "../chat/mcp-servers.js";
import { closeMcp, getConnected, mcpStatus } from "../chat/mcp-client.js";

type AppEnv = { Variables: { actor: Actor } };

async function repoPathOf(projectId: string | undefined): Promise<string | undefined> {
  if (!projectId || !UUID_RE.test(projectId)) return undefined;
  const [p] = await db.select({ repoPath: projects.repoPath }).from(projects).where(eq(projects.id, projectId)).limit(1);
  return p?.repoPath ?? undefined;
}

export function registerMcpConnectionRoutes(app: Hono<AppEnv>): void {
  app.get("/chat/mcp-servers", requireAdmin, async (c) => {
    const [list, states] = await Promise.all([publicList(), mcpStatus({ probe: true })]);
    const byId = new Map(states.map((s) => [s.id, s]));
    const servers = list.map((s) => {
      const st = byId.get(s.id);
      return {
        ...s,
        state: st?.state ?? "off",
        ...(st?.reason ? { reason: redactSecrets(st.reason) } : {}),
        tools: st?.tools ?? 0,
      };
    });
    return c.json({ servers });
  });

  app.get("/chat/mcp-servers/import", requireAdmin, async (c) => {
    const repoPath = await repoPathOf(c.req.query("project") || undefined);
    return c.json({ candidates: importCandidates(repoPath) });
  });

  app.post("/chat/mcp-servers/import", requireAdmin, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const items = Array.isArray(body.items) ? (body.items as ImportChoice[]) : [];
    const repoPath = await repoPathOf(typeof body.projectId === "string" ? body.projectId : undefined);
    const added = await importServers(items, repoPath);
    return c.json({ added: added.map(toPublic) }, 201);
  });

  app.post("/chat/mcp-servers", requireAdmin, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    try {
      const entry = await addMcpServer(body);
      const probed = entry.enabled ? await getConnected(entry.id) : null;
      const state = !entry.enabled ? "off" : probed?.ok ? "connected" : "failed";
      const tools = probed?.ok ? probed.conn.tools.length : 0;
      const reason = probed && !probed.ok && !probed.off ? redactSecrets(probed.reason) : undefined;
      return c.json({
        server: {
          ...toPublic(entry),
          state,
          ...(reason ? { reason } : {}),
          tools,
        },
      }, 201);
    } catch (e) {
      const known = clientError(e);
      if (known) return c.json({ error: redactSecrets(known.message) }, known.status);
      throw e;
    }
  });

  app.patch("/chat/mcp-servers/:id", requireAdmin, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    if (typeof body.enabled !== "boolean") {
      return c.json({ error: "enabled must be a boolean" }, 400);
    }
    const id = c.req.param("id");
    try {
      const entry = await setMcpServerEnabled(id, body.enabled);
      if (!entry.enabled) {
        await closeMcp(id);
        return c.json({ server: { ...toPublic(entry), state: "off", tools: 0 } });
      }
      const probed = await getConnected(id);
      return c.json({
        server: {
          ...toPublic(entry),
          state: probed.ok ? "connected" : "failed",
          ...(!probed.ok && !probed.off ? { reason: redactSecrets(probed.reason) } : {}),
          tools: probed.ok ? probed.conn.tools.length : 0,
        },
      });
    } catch (e) {
      const known = clientError(e);
      if (known) return c.json({ error: redactSecrets(known.message) }, known.status);
      throw e;
    }
  });

  app.delete("/chat/mcp-servers/:id", requireAdmin, async (c) => {
    const id = c.req.param("id");
    try {
      await closeMcp(id);
      await deleteMcpServer(id);
      return c.json({ ok: true });
    } catch (e) {
      const known = clientError(e);
      if (known) return c.json({ error: redactSecrets(known.message) }, known.status);
      throw e;
    }
  });
}

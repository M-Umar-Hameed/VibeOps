import type { Hono } from "hono";
import { RESPONSE_ALREADY_SENT } from "@hono/node-server/utils/response";
import type { Actor } from "../db/schema.js";
import { buildServer } from "../mcp/server.js";
import { buildMcpConfig, installClientConfig, INSTALLABLE_CLIENTS, type InstallableClient } from "../mcp/clients.js";
import { getLaneKey } from "../mcp/autowire.js";
import { requireAdmin } from "./auth.js";
import { DEFAULT_PORT } from "../runtime/port.js";

type AppEnv = { Variables: { actor: Actor } };

function bearer(authHeader: string | undefined): string {
  return (authHeader ?? "").replace(/^Bearer\s+/i, "");
}

export function registerMcpRoutes(app: Hono<AppEnv>): void {
  // Order matters: /mcp/config, /mcp/install and /mcp/extension-key BEFORE the catch-all /mcp.
  // An admin gets the shared member lane key, never the admin key. A member gets
  // its own key back, so an agent with its own actor stays apart in the audit trail.
  app.get("/mcp/config", async (c) => {
    const url = `http://127.0.0.1:${process.env.PORT ?? DEFAULT_PORT}/mcp`;
    const key = c.get("actor").role === "admin" ? await getLaneKey() : bearer(c.req.header("authorization"));
    return c.json(buildMcpConfig(url, key));
  });

  app.get("/mcp/extension-key", requireAdmin, async (c) => c.json({ apiKey: await getLaneKey() }));

  app.post("/mcp/install", requireAdmin, async (c) => {
    const { client } = await c.req.json().catch(() => ({}));
    if (!INSTALLABLE_CLIENTS.includes(client)) {
      return c.json({
        error: `client '${String(client)}' is not auto-installable; supported: ${INSTALLABLE_CLIENTS.join(", ")}. For Claude Code use GET /mcp/config for a copyable snippet.`,
      }, 400);
    }
    const url = `http://127.0.0.1:${process.env.PORT ?? DEFAULT_PORT}/mcp`;
    try {
      return c.json(installClientConfig(client as InstallableClient, url, await getLaneKey()));
    } catch (e) {
      return c.json({ error: (e as Error).message }, 409);
    }
  });

  app.all("/mcp", async (c) => {
    const { StreamableHTTPServerTransport } = await import("@modelcontextprotocol/sdk/server/streamableHttp.js");
    const server = await buildServer(bearer(c.req.header("authorization")), c.req.header("x-vibeops-turn"));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    await server.connect(transport);
    // Raw node req/res from @hono/node-server; hono must not write the response itself.
    const { incoming, outgoing } = c.env as unknown as { incoming: import("node:http").IncomingMessage; outgoing: import("node:http").ServerResponse };
    const body = c.req.method === "POST" ? await c.req.json().catch(() => undefined) : undefined;
    outgoing.on("close", () => { void transport.close(); void server.close(); });
    await transport.handleRequest(incoming, outgoing, body);
    return RESPONSE_ALREADY_SENT;
  });
}

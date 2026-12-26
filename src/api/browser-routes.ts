import type { Hono } from "hono";
import type { Actor } from "../db/schema.js";
import { register, listFor, ownerOf, exists, nextBatch, submitResult, submitBatch, type BatchResult } from "../browser/channel.js";
import { validateSteps } from "../browser/validate.js";
import { hasActGrant, noActGrantReason, addActGrant, allowOnce } from "../browser/grants.js";
import { addAlways } from "../chat/store.js";
import { requireAdmin } from "./auth.js";

const MUTATING = new Set(["click", "type", "insert", "select", "press", "navigate", "clickAt", "newTab", "closeTab", "acceptDialogs"]);

type AppEnv = { Variables: { actor: Actor } };

// Member-auth (global `auth` only, no requireAdmin) — same trust level as the
// ticket/notes work surface. Transport is HTTP long-poll on this same server;
// see channel.ts for the WebSocket upgrade path.
export function registerBrowserRoutes(app: Hono<AppEnv>): void {
  // Admin-only, like every host-touching route (settings sit behind requireAdmin in
  // app.ts). Appends one { origin, mode:"act" } to browserGrants. The origin is the
  // one the caller was refused; hasActGrant's exact match keeps this scoped to it.
  app.post("/browser/grants", requireAdmin, async (c) => {
    const body = await c.req.json().catch(() => null);
    const b = (body ?? {}) as { origin?: unknown };
    if (typeof b.origin !== "string" || !b.origin.trim()) {
      return c.json({ error: "origin required" }, 400);
    }
    await addActGrant(b.origin);
    return c.json({ ok: true });
  });

  // Session-scoped, in-memory, single-use — "Allow once" in chat. Admin-only
  // like the persistent grant route above.
  app.post("/browser/grants/once", requireAdmin, async (c) => {
    const body = await c.req.json().catch(() => null);
    const b = (body ?? {}) as { origin?: unknown; sessionId?: unknown };
    if (typeof b.origin !== "string" || !b.origin.trim() || typeof b.sessionId !== "string" || !b.sessionId.trim()) {
      return c.json({ error: "origin and sessionId required" }, 400);
    }
    allowOnce(b.sessionId, b.origin);
    return c.json({ ok: true });
  });

  // "Allow in this chat" under a finished answer: the exact origin, for this chat only.
  app.post("/browser/grants/chat", requireAdmin, async (c) => {
    const body = await c.req.json().catch(() => null);
    const b = (body ?? {}) as { origin?: unknown; sessionId?: unknown };
    if (typeof b.origin !== "string" || !b.origin.trim() || typeof b.sessionId !== "string" || !b.sessionId.trim()) {
      return c.json({ error: "origin and sessionId required" }, 400);
    }
    if (!(await addAlways(b.sessionId, { origin: b.origin.trim() }))) return c.json({ error: "session not found" }, 404);
    return c.json({ ok: true });
  });

  app.post("/browser/instances/register", async (c) => {
    const body = await c.req.json().catch(() => null);
    const { browserChannel, profileId, profileLabel, version } = (body ?? {}) as Record<string, unknown>;
    if (typeof browserChannel !== "string" || typeof profileId !== "string" || typeof profileLabel !== "string") {
      return c.json({ error: "browserChannel, profileId, profileLabel required" }, 400);
    }
    const instanceId = register({ browserChannel, profileId, profileLabel, ...(typeof version === "string" && { version }) }, c.get("actor").id);
    if (!instanceId) return c.json({ error: "profile is connected by another key" }, 409);
    return c.json({ instanceId }, 201);
  });

  app.get("/browser/instances", (c) => c.json(listFor(c.get("actor"))));

  app.get("/browser/poll", async (c) => {
    const instanceId = c.req.query("instanceId") ?? "";
    if (!exists(instanceId)) return c.json({ error: "unknown instance" }, 404);
    if (ownerOf(instanceId) !== c.get("actor").id) return c.json({ error: "this browser instance belongs to another key" }, 403);
    const batch = await nextBatch(instanceId);
    if (!batch) return c.body(null, 204);
    return c.json(batch);
  });

  app.post("/browser/results", async (c) => {
    const body = await c.req.json().catch(() => null);
    const { batchId, result } = (body ?? {}) as { batchId?: unknown; result?: unknown };
    if (typeof batchId !== "string") return c.json({ error: "batchId required" }, 400);
    if (typeof result !== "object" || result === null) return c.json({ error: "result required" }, 400);
    // result is untrusted page-derived data: matched to its waiter and returned
    // verbatim to the /browser/batches caller, never interpolated server-side.
    const status = submitResult(batchId, result as BatchResult, c.get("actor").id);
    if (status === "forbidden") return c.json({ error: "this browser instance belongs to another key" }, 403);
    return status === "ok"
      ? c.json({ ok: true })
      : c.json({ error: "unknown or expired batch" }, 404);
  });

  app.post("/browser/batches", async (c) => {
    const body = await c.req.json().catch(() => null);
    const { instanceId, tenant, steps, targetOrigin, timings } = (body ?? {}) as { instanceId?: unknown; tenant?: unknown; steps?: unknown; targetOrigin?: unknown; timings?: unknown };
    if (typeof instanceId !== "string" || !exists(instanceId)) return c.json({ error: "unknown instance" }, 404);
    const actor = c.get("actor");
    if (actor.role !== "admin" && ownerOf(instanceId) !== actor.id) {
      return c.json({ error: "this browser instance belongs to another key" }, 403);
    }
    if (typeof tenant !== "string" || !tenant.trim()) return c.json({ error: "tenant required" }, 400);
    const v = validateSteps(steps);
    if (!v.ok) return c.json({ error: v.error }, 400);
    // Server is the grant authority. A client-supplied `grant` field is never read
    // here (stripped); mutating batches require a server-verified act grant, and the
    // delivered grant/targetOrigin are set only from that verified decision.
    let delivery: { grant: "act"; targetOrigin: string } | undefined;
    if (v.steps.some((s) => MUTATING.has(s.verb))) {
      if (typeof targetOrigin !== "string" || !targetOrigin.trim()) {
        return c.json({ error: "targetOrigin required for a mutating batch" }, 400);
      }
      if (!(await hasActGrant(targetOrigin))) {
        return c.json({ error: noActGrantReason(targetOrigin) }, 403);
      }
      delivery = { grant: "act", targetOrigin };
    }
    const result = await submitBatch(instanceId, tenant, v.steps, delivery, timings === true ? { timings: true } : undefined);
    if (!result) return c.json({ error: "batch timed out" }, 504);
    return c.json(result);
  });
}

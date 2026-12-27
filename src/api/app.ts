import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import { streamSSE } from "hono/streaming";
import { events } from "./events.js";
import { auth } from "./auth.js";
import { addBlocker, createTicket, removeBlocker, updateTicket } from "../services/tickets.js";
import { addComment, listComments } from "../services/comments.js";
import { getTicket, getTicketHistory, listTickets, searchTickets, withBlockedBy } from "../services/history.js";
import { hasWaitingStart, waitingTicketIds } from "../forge/waiting.js";
import { assertTicketId, sandboxExists } from "../forge/sandbox.js";
import { acceptNote, saveNote, updateNote, deleteNote, listNotes, getNote, rulesReplacedBy, NOTE_KINDS, NOTE_STATUSES } from "../services/notes.js";
import { searchKnowledge, getKnowledgeSource, upsertSourceDoc, listSessionDocs, listSources, similarSources, indexRepoDocs, titled, searchCaveat } from "../services/knowledge.js";
import { newestDecisions, recallBlock, rulesFor, startBlock } from "../services/recall.js";
import { listKnowledgeQueries } from "../services/usage.js";
import { fenceUntrusted, UNTRUSTED_CLAUSE } from "../relay/prompts.js";
import { latestHandoff } from "../services/handoff.js";
import { recentSessions, STOPPED_LABEL, type SessionHead } from "../services/handover.js";
import { ConflictError, ForbiddenError, NotFoundError, clientError, publicMessage, errorReason, errorStack, databaseDown } from "../services/errors.js";
import { listProjects, addProject, updateProjectRepo, gitInitProject, getProjectSettings, setProjectSetting, scanFolder, importProjects, deleteProject, normalizePath } from "../services/projects.js";
import { clearProjectKnowledge, forgetSession } from "../services/knowledge.js";
import { activeRunForProject, activeRunForTicket } from "../forge/runs.js";
import { syncProject } from "../sync/run.js";
import { listActors, createActor, revokeActor } from "../services/actors.js";
import { requireAdmin } from "./auth.js";
import { bump, snapshot } from "../services/metrics.js";
import { getBackupStatus } from "../services/offsite.js";
import { getSystemMetrics, getSystemLogs, getAiUsage, getSystemStatus, getKnowledgeUsage, recordError } from "../services/system.js";
import { deleteSetting, getSetting, isSecretSetting, maskSecret, setSetting } from "../services/settings.js";
import { applyTempDir, checkTempDir } from "../runtime/temp-dir.js";
import { GIT_MISSING, gitInstalled } from "../runtime/git-check.js";
import { getCorsOrigins } from "../services/settings-cache.js";
import { applyVaultProjectMap, getVaultStatus, startWatcher, stopWatcher, rescanProjectVaults, getProjectVaultStatus } from "../ingest/watch.js";
import { fetchDocs } from "../knowledge/docs.js";
import { getEmbedder } from "../knowledge/embedder.js";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { redactSecrets } from "../forge/redact.js";
import { loadRelayConfig } from "../relay/config.js";
import { db } from "../db/client.js";
import { projects, type Actor } from "../db/schema.js";
import { registerMcpRoutes } from "./mcp-routes.js";
import { registerForgeRoutes, lastVerdicts } from "./forge-routes.js";
import { requestShutdown, isShutdownWired } from "./shutdown.js";
import { noteWork } from "./activity.js";
import { registerSkillsRoutes } from "./skills-routes.js";
import { registerKnowledgeMapRoutes } from "./knowledge-map-routes.js";
import { registerKnowledgeBrainRoutes } from "./knowledge-brain-routes.js";
import { registerCouncilRoutes } from "./council-routes.js";
import { countFailures } from "../system/agent-tokens.js";
import { registerExportRoutes } from "./export-routes.js";
import { registerBrowserRoutes } from "./browser-routes.js";
import { registerRelayAccountsRoutes } from "./relay-accounts-routes.js";
import { registerChatRoutes } from "./chat-routes.js";
import { registerMcpConnectionRoutes } from "./mcp-connections-routes.js";
import { MCP_SERVERS_SETTING } from "../chat/mcp-servers.js";
import { registerChatFileRoutes } from "./chat-file-routes.js";
import { registerChatPublishRoutes } from "./chat-publish-routes.js";
import { parseReadProgram } from "../chat/web.js";
import { armExport } from "../services/export-debounce.js";
import { startJob } from "../services/jobs.js";
import { registerJobRoutes, respondWithJob } from "./job-routes.js";
import { registerLocalLlmRoutes } from "../local-llm/adapter.js";
import { parseEngineLane } from "../local-llm/engine-config.js";
import { registerEngineRoutes } from "./engine-routes.js";

export const app = new Hono<{ Variables: { actor: Actor } }>();

app.onError((err, c) => {
  const down = databaseDown(err);
  if (down) return c.json({ error: "database_down", code: "database_down", message: down.message }, 503);
  const known = clientError(err);
  if (known) return c.json({ error: known.message }, known.status);
  const errorId = randomUUID().slice(0, 8);
  try {
    const e = err as Error & { cause?: unknown };
    let line = errorId + " " + c.req.method + " " + c.req.path + " " + redactSecrets(errorStack(e));
    if (e?.cause) {
      const cause = e.cause as { stack?: unknown };
      line += " cause: " + redactSecrets(String(cause?.stack ?? cause));
    }
    console.error(line);
    bump("err.500");
    recordError(line);
  } catch {
    // logging must never replace the 500
  }
  return c.json({ error: "internal error", errorId }, 500);
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Settings hold keys, paths and small JSON blobs; the cap keeps one write far
// below the size that faults the embedded database.
const SETTING_VALUE_MAX = 100_000;

const BAD_JSON = Symbol("bad json");
async function jsonBody(c: Context): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    return BAD_JSON;
  }
}

// The desktop window on Windows, macOS and Linux. Its event stream is a request of the page, so without this every new
// installation said "Cannot reach the VibeOps server" and never showed the first-run wizard.
export const WINDOW_ORIGINS = ["http://tauri.localhost", "https://tauri.localhost", "tauri://localhost"];

// CORS for every other page: opt-in exact-origin allowlist from the `cors.origins`
// setting (comma-separated). Empty/unset => no Access-Control-Allow-Origin is
// emitted and any non-allowlisted origin is refused by the browser. Exact match only; never `*`, never blind Origin
// reflection. Registered before `auth` so the credential-less OPTIONS preflight
// is answered here (204) instead of being 401'd by auth.
// Cached (settings-cache.ts, 10s TTL) and invalidated on setSetting/setOverride;
// a per-request DB read here fronted every request.
app.use("*", cors({
  origin: async (origin) => {
    if (!origin) return null;
    if (WINDOW_ORIGINS.includes(origin)) return origin;
    const raw = await getCorsOrigins();
    if (!raw) return null;
    const allowed = raw.split(",").map((o) => o.trim()).filter(Boolean);
    return allowed.includes(origin) ? origin : null;
  },
  allowHeaders: ["Authorization", "Content-Type", "X-VibeOps-Client"],
  allowMethods: ["GET", "POST", "PATCH", "PUT", "DELETE"],
  exposeHeaders: ["X-Brief-Parts", "Content-Disposition", "X-Words-Only"],
}));

app.use("*", async (c, next) => {
  bump("req." + c.req.method);
  await next();
});

app.use("*", (c, next) => (c.req.path.startsWith("/local-llm/") ? next() : auth(c, next)));

app.use("*", (c, next) => {
  noteWork(c.req.method, c.req.path);
  return next();
});

// Arm a debounced logical export after any successful durable mutation. The
// boot / 6h / clean-shutdown exports miss writes made in the hours before an
// UNCLEAN exit; this shrinks that loss window from ~6h to minutes. No-op in
// non-embedded mode (no export fn configured). Read-only and failed (>=400)
// requests never arm.
app.use("*", async (c, next) => {
  await next();
  const m = c.req.method;
  if ((m === "POST" || m === "PATCH" || m === "PUT" || m === "DELETE") && c.res.status < 400) {
    armExport();
  }
});

// Push transport (Structural S3): one SSE stream fed by the in-process event
// bus. Member-authed by the global `auth` middleware above (no key => 401).
// The offset-poll endpoints stay as the reconnect/fallback path.
app.get("/events", (c) =>
  streamSSE(c, async (stream) => {
    const onEvent = (e: { type: string; payload: unknown }) => {
      // Fire-and-forget: a slow client must never block the emitter.
      void stream.writeSSE({ event: e.type, data: JSON.stringify(e.payload) });
    };
    events.on("event", onEvent);
    // Heartbeat comment: keeps proxies from idling the socket and surfaces a
    // dead peer (write throws -> stream aborts). unref so a missed abort can't
    // hold the process open.
    const heartbeat = setInterval(() => { void stream.write(": keepalive\n\n"); }, 25_000);
    heartbeat.unref?.();
    // Hold the stream open until the client disconnects; abort removes the
    // listener so reconnects can't leak listeners unbounded.
    await new Promise<void>((resolve) => {
      stream.onAbort(() => {
        clearInterval(heartbeat);
        events.off("event", onEvent);
        resolve();
      });
    });
  }));

app.post("/tickets", async (c) => {
  const body = await jsonBody(c);
  if (body === BAD_JSON) return c.json({ error: "invalid JSON body" }, 400);
  const { projectId, title } = (body ?? {}) as { projectId?: unknown; title?: unknown };
  if (typeof projectId !== "string" || !UUID.test(projectId)) {
    return c.json({ error: "projectId must be a uuid" }, 400);
  }
  if (typeof title !== "string") return c.json({ error: "title required" }, 400);
  const invalid = ticketFieldError(body as Record<string, unknown>);
  if (invalid) return c.json({ error: invalid }, 400);
  return c.json(await createTicket(c.get("actor").id, body as { projectId: string; title: string }), 201);
});

// Type checks the database would otherwise coerce ("42" title, blank title) or
// throw on as a 500 (non-boolean requiresVerification). Enum/uuid values are
// left to the database; onError maps its rejection to a 400.
const TITLE_MAX = 1000;
const TICKET_BODY_MAX = 1_000_000;
function ticketFieldError(b: Record<string, unknown>): string | null {
  if (b.title !== undefined && (typeof b.title !== "string" || !b.title.trim())) return "title required";
  if (typeof b.title === "string" && b.title.length > TITLE_MAX) return `title must be at most ${TITLE_MAX} characters`;
  if (b.body !== undefined && typeof b.body !== "string") return "body must be a string";
  if (typeof b.body === "string" && b.body.length > TICKET_BODY_MAX) return `body must be at most ${TICKET_BODY_MAX} characters`;
  if (b.requiresVerification !== undefined && typeof b.requiresVerification !== "boolean") return "requiresVerification must be a boolean";
  if (b.assigneeId !== undefined && b.assigneeId !== null && typeof b.assigneeId !== "string") return "assigneeId must be a string or null";
  if (b.blockedBy !== undefined && (!Array.isArray(b.blockedBy) || b.blockedBy.some((x) => typeof x !== "string"))) return "blockedBy must be an array of strings";
  return null;
}

app.post("/tickets/:id/blocked-by", async (c) => {
  const id = c.req.param("id");
  try { assertTicketId(id); } catch { return c.json({ error: "invalid ticket id" }, 400); }
  const parsed = await jsonBody(c);
  if (parsed === BAD_JSON || typeof parsed !== "object" || parsed === null) return c.json({ error: "invalid JSON body" }, 400);
  const { blockedById } = parsed as { blockedById?: unknown };
  if (typeof blockedById !== "string" || !UUID.test(blockedById)) {
    return c.json({ error: "blockedById must be a uuid" }, 400);
  }
  return c.json(await addBlocker(c.get("actor").id, id, blockedById));
});

app.delete("/tickets/:id/blocked-by", async (c) => {
  const id = c.req.param("id");
  try { assertTicketId(id); } catch { return c.json({ error: "invalid ticket id" }, 400); }
  const parsed = await jsonBody(c);
  if (parsed === BAD_JSON || typeof parsed !== "object" || parsed === null) return c.json({ error: "invalid JSON body" }, 400);
  const { blockedById } = parsed as { blockedById?: unknown };
  if (typeof blockedById !== "string" || !UUID.test(blockedById)) {
    return c.json({ error: "blockedById must be a uuid" }, 400);
  }
  return c.json(await removeBlocker(c.get("actor").id, id, blockedById));
});

app.patch("/tickets/:id", async (c) => {
  const parsed = await jsonBody(c);
  if (parsed === BAD_JSON || typeof parsed !== "object" || parsed === null) return c.json({ error: "invalid JSON body" }, 400);
  const { expectedVersion, ...patch } = parsed as Record<string, unknown>;
  if (!Number.isInteger(expectedVersion)) return c.json({ error: "expectedVersion required" }, 400);
  const invalid = ticketFieldError(patch);
  if (invalid) return c.json({ error: invalid }, 400);
  const t = await updateTicket(c.get("actor").id, c.req.param("id"), expectedVersion as number, patch);
  return c.json(t);
});

const COMMENT_KINDS = ["comment", "plan", "report", "review", "verification"] as const;

app.post("/tickets/:id/comments", async (c) => {
  const id = c.req.param("id");
  try { assertTicketId(id); } catch { return c.json({ error: "invalid ticket id" }, 400); }
  const parsed = await jsonBody(c);
  if (parsed === BAD_JSON) return c.json({ error: "invalid JSON body" }, 400);
  const { body, kind } = (parsed ?? {}) as { body?: any; kind?: any };
  if (kind !== undefined && !COMMENT_KINDS.includes(kind)) {
    return c.json({ error: "kind must be comment|plan|report|review" }, 400);
  }
  // Type only: the relay posts model output verbatim and must not fail on an empty one.
  if (typeof body !== "string") return c.json({ error: "body must be a string" }, 400);
  // The close-gate already ignores non-admin verification comments; blocking
  // them here too keeps members from posting misleading gate-shaped noise.
  if (kind === "verification" && c.get("actor").role !== "admin") {
    return c.json({ error: "verification comments require admin" }, 403);
  }
  return c.json(await addComment(c.get("actor").id, c.req.param("id"), body, kind), 201);
});

app.get("/tickets/:id/history", async (c) => {
  const id = c.req.param("id");
  try { assertTicketId(id); } catch { return c.json({ error: "invalid ticket id" }, 400); }
  await getTicket(id);
  return c.json(await getTicketHistory(id));
});
app.get("/tickets/:id/comments", async (c) => {
  const id = c.req.param("id");
  try { assertTicketId(id); } catch { return c.json({ error: "invalid ticket id" }, 400); }
  await getTicket(id);
  return c.json(await listComments(id));
});

app.post("/tickets/:id/verify", requireAdmin, async (c) => {
  const { note } = await c.req.json().catch(() => ({}));
  const body = `${note ?? "Verified by supervisor."}\n\nVERIFICATION: PASS`;
  await addComment(c.get("actor").id, c.req.param("id"), body, "verification");
  return c.json({ verified: true });
});
app.get("/tickets/:id", async (c) => {
  const id = c.req.param("id");
  try {
    assertTicketId(id);
  } catch {
    return c.json({ error: "invalid ticket id" }, 400);
  }
  const [ticket] = await withBlockedBy([await getTicket(id)]);
  return c.json({ ...ticket, waitingStart: await hasWaitingStart(id) });
});
const TICKET_LIST_MAX = 200;
app.get("/tickets", async (c) => {
  const n = Number(c.req.query("limit"));
  const limit = Number.isFinite(n) && n > 0 ? Math.min(n, TICKET_LIST_MAX) : undefined;
  // Opt-in: the relay and the forge board read full bodies (prompts, GATE-OVERRIDE lines) from this list.
  const bodyPreview = c.req.query("bodyPreview") === "1" ? 500 : undefined;
  const list = await withBlockedBy(await listTickets({ projectId: c.req.query("projectId"), status: c.req.query("status"), limit, bodyPreview }));
  // Fold sandbox status for review rows so the forge screen needs no per-ticket
  // /sandbox poll (kills the client N+1). Non-review rows are returned untouched.
  const verdicts = await lastVerdicts(list.filter((t) => t.status === "review").map((t) => t.id));
  const waiting = await waitingTicketIds(list.map((t) => t.id));
  const enriched = list.map((t) => {
    const active = activeRunForTicket(t.id);
    const base = t.status === "review"
      ? { ...t, sandbox: { exists: sandboxExists(t.id), lastVerdict: verdicts.get(t.id) ?? null } }
      : t;
    const withRun = active ? { ...base, activeRun: active } : base;
    return waiting.has(t.id) ? { ...withRun, waitingStart: true } : withRun;
  });
  return c.json(enriched);
});
app.get("/search", async (c) => {
  const found = await searchTickets(c.req.query("q") ?? "", 201, c.req.query("projectId") || undefined);
  return c.json({ tickets: found.slice(0, 200), truncated: found.length > 200 });
});

app.get("/projects", async (c) => c.json(await listProjects()));
app.post("/projects", async (c) => {
  const parsed = await jsonBody(c);
  if (parsed === BAD_JSON) return c.json({ error: "invalid JSON body" }, 400);
  const { key, name, repoPath } = (parsed ?? {}) as { key?: unknown; name?: unknown; repoPath?: unknown };
  if (typeof name !== "string" || !name.trim()) return c.json({ error: "name required" }, 400);
  if (key !== undefined && typeof key !== "string") return c.json({ error: "key must be a string" }, 400);
  if (repoPath !== undefined && typeof repoPath !== "string") return c.json({ error: "repoPath must be a string" }, 400);
  if (repoPath && c.get("actor").role !== "admin") throw new ForbiddenError("forbidden"); // as in PATCH below
  try {
    const p = await addProject({ key: key?.trim() || undefined, name, repoPath });
    void rescanProjectVaults();
    return c.json(p, 201);
  } catch (e) {
    if (e instanceof ConflictError || !repoPath) throw e;
    return c.json({ error: publicMessage(e) }, 400);
  }
});
app.patch("/projects/:id", requireAdmin, async (c) => {
  const { repoPath } = await c.req.json().catch(() => ({}));
  if (typeof repoPath !== "string") return c.json({ error: "repoPath must be a string" }, 400);
  try {
    return c.json(await updateProjectRepo(c.req.param("id"), repoPath));
  } catch (e) {
    if (e instanceof NotFoundError || e instanceof ConflictError) throw e;
    return c.json({ error: publicMessage(e) }, 400);
  }
});
app.post("/projects/:id/git-init", requireAdmin, async (c) => c.json(await gitInitProject(c.req.param("id"))));
app.post("/projects/:id/index-repo", requireAdmin, async (c) => {
  const id = c.req.param("id");
  return respondWithJob(c, startJob("index-repo", `index-repo:${id}`, "Index docs", (ctx) => indexRepoDocs(id, ctx)));
});
app.get("/projects/:id/vault", async (c) => c.json(await getProjectVaultStatus(c.req.param("id"))));

app.delete("/projects/:id/knowledge", requireAdmin, async (c) => {
  const id = c.req.param("id");
  return respondWithJob(c, startJob("clear-knowledge", `clear-knowledge:${id}`, "Clear knowledge", async (ctx) => {
    ctx.progress({ phase: "clearing indexed chunks" });
    return { removed: await clearProjectKnowledge(id) };
  }, { cancellable: false }));
});

app.delete("/projects/:id", requireAdmin, async (c) => {
  const id = c.req.param("id");
  if (!UUID.test(id)) return c.json({ error: "invalid project id" }, 400);
  const runId = await activeRunForProject(id);
  if (runId) return c.json({ error: `project has an active forge run: ${runId}`, runId }, 409);
  return respondWithJob(c, startJob("delete-project", `delete-project:${id}`, "Delete project", async (ctx) => {
    ctx.progress({ phase: "deleting project" });
    await deleteProject(id);
    return { ok: true };
  }, { cancellable: false }));
});

app.post("/projects/scan", requireAdmin, async (c) => {
  const { path } = await c.req.json().catch(() => ({}));
  if (typeof path !== "string") return c.json({ error: "path must be a string" }, 400);
  try {
    return c.json(await scanFolder(path));
  } catch (e) {
    return c.json({ error: publicMessage(e) }, 400);
  }
});

app.post("/projects/import", requireAdmin, async (c) => {
  const { items } = await c.req.json().catch(() => ({}));
  if (!Array.isArray(items) || items.some((i) => typeof i?.name !== "string" || typeof i?.path !== "string")) {
    return c.json({ error: "items must be an array of { name, path }" }, 400);
  }
  try {
    return c.json(await importProjects(items));
  } catch (e) {
    return c.json({ error: publicMessage(e) }, 400);
  }
});

const PROJECT_FORGE_KEYS = ["forge.allowedCommands", "forge.depsDirs", "forge.frontendDeps", "forge.checks", "forge.scriptPromote"];

app.get("/projects/:id/settings", requireAdmin, async (c) => {
  const id = c.req.param("id");
  const out = await getProjectSettings(id);
  // Per-project forge values live in global settings as <key>.<projectId>.
  for (const k of PROJECT_FORGE_KEYS) {
    const v = await getSetting(`${k}.${id}`);
    if (v !== null) out[k] = v;
  }
  return c.json(out);
});

app.put("/projects/:id/settings/:key", requireAdmin, async (c) => {
  const { value } = await c.req.json().catch(() => ({}));
  if (typeof value !== "string") return c.json({ error: "value must be a string" }, 400);
  if (value.length > SETTING_VALUE_MAX) return c.json({ error: `value exceeds ${SETTING_VALUE_MAX} characters` }, 400);
  try {
    await setProjectSetting(c.req.param("id"), c.req.param("key"), value);
    if (c.req.param("key") === "vault.path") void rescanProjectVaults();
    return c.json({ ok: true });
  } catch (e) {
    if (e instanceof NotFoundError) throw e;
    return c.json({ error: publicMessage(e) }, 400);
  }
});

app.post("/sync/:projectId", requireAdmin, async (c) => {
  try {
    const pid = c.req.param("projectId");
    return await respondWithJob(c, startJob("tracker-sync", `tracker-sync:${pid}`, "Tracker sync", async (ctx) => {
      ctx.progress({ phase: "syncing tickets" });
      return syncProject(pid, ctx.signal);
    }, { settleOnStop: true }));
  } catch (e) {
    return c.json({ error: publicMessage(e) }, 400);
  }
});

app.get("/actors", async (c) => c.json(await listActors()));
app.get("/git/identity", (c) => {
  try {
    const workdir = loadRelayConfig(process.env.VIBEOPS_RELAY_CONFIG).workdir;
    const name = execFileSync("git", ["config", "user.name"], { cwd: workdir, encoding: "utf-8", windowsHide: true }).trim();
    return c.json({ name: name || null });
  } catch {
    return c.json({ name: null });
  }
});
app.post("/actors", requireAdmin, async (c) => {
  const { name, kind, role } = await c.req.json().catch(() => ({}));
  if (typeof name !== "string" || !name.trim()) return c.json({ error: "name required" }, 400);
  if (kind !== "human" && kind !== "agent") return c.json({ error: "kind must be human|agent" }, 400);
  if (role !== undefined && role !== "admin" && role !== "member") return c.json({ error: "role must be admin|member" }, 400);
  const { actor, apiKey } = await createActor({ name: name.trim(), kind, role });
  // Never serialize apiKeyHash — the plaintext key below is the one-time secret.
  return c.json({ actor: { id: actor.id, name: actor.name, kind: actor.kind, role: actor.role }, apiKey }, 201);
});

app.post("/actors/:id/revoke", requireAdmin, async (c) => {
  // Revoking the key making the request locks its holder out on the spot, and
  // for the only admin there is no way back short of minting a key on the host.
  if (c.req.param("id") === c.get("actor").id) return c.json({ error: "cannot revoke the key you are signed in with" }, 409);
  return c.json(await revokeActor(c.req.param("id")));
});

app.post("/notes", async (c) => {
  const parsed = await jsonBody(c);
  if (parsed === BAD_JSON) return c.json({ error: "invalid JSON body" }, 400);
  const { body, scope, refId, title } = (parsed ?? {}) as { body?: any; scope?: any; refId?: any; title?: any };
  if (typeof body !== "string" || !body.trim()) return c.json({ error: "body required" }, 400);
  if (!["global", "project", "ticket"].includes(scope)) return c.json({ error: "scope must be global|project|ticket" }, 400);
  if (scope !== "global" && (typeof refId !== "string" || !UUID.test(refId))) return c.json({ error: "refId must be a uuid" }, 400);
  if (title != null && typeof title !== "string") return c.json({ error: "title must be a string" }, 400);
  return c.json(await saveNote(c.get("actor").id, { body, scope, refId: scope === "global" ? undefined : refId, title: title ?? undefined }), 201);
});
const NOTES_LIST_MAX = 100;
app.get("/notes", async (c) => {
  const scope = c.req.query("scope");
  if (scope && !["global", "project", "ticket"].includes(scope)) {
    return c.json({ error: "invalid scope" }, 400);
  }
  const kind = c.req.query("kind");
  if (kind && !(NOTE_KINDS as readonly string[]).includes(kind)) {
    return c.json({ error: "invalid kind" }, 400);
  }
  const status = c.req.query("status");
  if (status && !(NOTE_STATUSES as readonly string[]).includes(status)) {
    return c.json({ error: "invalid status" }, 400);
  }
  const source = c.req.query("source");
  if (source && source !== "manual" && source !== "auto") {
    return c.json({ error: "invalid source" }, 400);
  }
  const beforeRaw = c.req.query("before");
  let before: Date | undefined;
  if (beforeRaw) {
    const ms = Date.parse(beforeRaw);
    if (Number.isNaN(ms)) return c.json({ error: "invalid before" }, 400);
    before = new Date(ms);
  }
  const n = Number(c.req.query("limit"));
  const list = await listNotes({
    scope: scope as never, refId: c.req.query("refId"),
    kind: kind as never, status: status as never, source: source as never,
    limit: Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), NOTES_LIST_MAX) : undefined,
    before,
  });
  if (status !== "proposed") return c.json(list);
  const old = await rulesReplacedBy(list.map((x) => x.id));
  return c.json(list.map((x) => (old.has(x.id) ? { ...x, replaces: old.get(x.id)!.body } : x)));
});
app.post("/notes/:id/accept", requireAdmin, async (c) => {
  const { expectedVersion } = await c.req.json().catch(() => ({}));
  const v = Number(expectedVersion);
  if (!Number.isInteger(v)) return c.json({ error: "expectedVersion required" }, 400);
  return c.json(await acceptNote(c.get("actor").id, c.req.param("id"), v));
});
app.get("/notes/:id", async (c) => c.json(await getNote(c.req.param("id"))));
app.patch("/notes/:id", async (c) => {
  const parsed = await jsonBody(c);
  if (parsed === BAD_JSON) return c.json({ error: "invalid JSON body" }, 400);
  const { expectedVersion, title, body } = (parsed ?? {}) as { expectedVersion?: unknown; title?: unknown; body?: unknown };
  const v = Number(expectedVersion);
  if (!Number.isInteger(v)) return c.json({ error: "expectedVersion required" }, 400);
  if (title !== undefined && typeof title !== "string") return c.json({ error: "title must be a string" }, 400);
  if (body !== undefined && (typeof body !== "string" || !body.trim())) return c.json({ error: "body must be a non-empty string" }, 400);
  return c.json(await updateNote(c.get("actor").id, c.req.param("id"), v, { title, body }));
});
app.delete("/notes/:id", async (c) => {
  const { expectedVersion } = await c.req.json().catch(() => ({}));
  const v = Number(expectedVersion ?? c.req.query("expectedVersion"));
  if (!Number.isInteger(v)) return c.json({ error: "expectedVersion required" }, 400);
  await deleteNote(c.get("actor").id, c.req.param("id"), v);
  return c.json({ ok: true });
});

app.get("/knowledge", async (c) => {
  const q = c.req.query("q") ?? "";
  const n = Number(c.req.query("limit"));
  const limit = Number.isFinite(n) && n > 0 ? n : undefined;
  const projectId = c.req.query("project") || undefined;
  const hits = await searchKnowledge(q, { limit, projectId, caller: "route:knowledge" });
  if (hits.wordsOnly) c.header("X-Words-Only", "1");
  return c.json(hits);
});

app.get("/knowledge/sessions", async (c) => {
  const actor = c.get("actor");
  if (!actor || (actor.role !== "member" && actor.role !== "admin")) {
    throw new ForbiddenError("forbidden");
  }
  const n = Number(c.req.query("limit"));
  const limit = Number.isFinite(n) && n > 0 ? n : undefined;
  const projectId = c.req.query("project") || undefined;
  return c.json(await listSessionDocs(limit, projectId));
});

app.delete("/knowledge/sessions", requireAdmin, async (c) => {
  const ref = c.req.query("ref");
  if (!ref) return c.json({ error: "Missing ref" }, 400);
  const removed = await forgetSession(ref);
  if (!removed) throw new NotFoundError("session not in the memory");
  return c.json({ removed });
});

app.get("/knowledge/sources", async (c) => {
  const actor = c.get("actor");
  if (!actor || (actor.role !== "member" && actor.role !== "admin")) {
    throw new ForbiddenError("forbidden");
  }
  return c.json(await listSources(c.req.query("project") || undefined));
});

app.get("/knowledge/searches", async (c) => {
  const actor = c.get("actor");
  if (!actor || (actor.role !== "member" && actor.role !== "admin")) {
    throw new ForbiddenError("forbidden");
  }
  const runId = c.req.query("run") || undefined;
  const projectId = c.req.query("project") || undefined;
  if (runId && !UUID.test(runId)) return c.json({ error: "run must be a uuid" }, 400);
  if (projectId && !UUID.test(projectId)) return c.json({ error: "project must be a uuid" }, 400);
  return c.json(await listKnowledgeQueries({ runId, projectId, noHits: c.req.query("noHits") === "1" }));
});

app.get("/knowledge/similar", async (c) => {
  const actor = c.get("actor");
  if (!actor || (actor.role !== "member" && actor.role !== "admin")) {
    throw new ForbiddenError("forbidden");
  }
  const kind = c.req.query("kind");
  const ref = c.req.query("ref");
  if (!kind || !ref) return c.json({ error: "Missing kind or ref" }, 400);
  return c.json(await similarSources(kind, ref, c.req.query("project") || undefined));
});

app.get("/knowledge/source", async (c) => {
  const kind = c.req.query("kind");
  const ref = c.req.query("ref");
  if (!kind || !ref) return c.json({ error: "Missing kind or ref" }, 400);
  return c.json({ text: await getKnowledgeSource(kind, ref) });
});

app.get("/knowledge/docs", async (c) => {
  const library = c.req.query("library");
  if (!library) return c.json({ error: "Missing library" }, 400);
  const topic = c.req.query("topic") || undefined;
  const result = await fetchDocs(library, topic);
  if (result.ok && c.req.query("save") === "1") {
    await upsertSourceDoc("session", `docs:context7:${library}`, result.text, getEmbedder());
  }
  return c.json(result);
});

// Hooks identify the project by the session's cwd (Claude Code sends it in
// every hook payload). Explicit ?project= wins; otherwise the project whose
// repoPath is the cwd or one of its ancestors. Fail-open: no match = no project.
async function resolveHookProject(c: { req: { query(k: string): string | undefined } }): Promise<string | null> {
  const explicit = c.req.query("project");
  if (explicit) return explicit;
  const cwd = c.req.query("cwd");
  if (!cwd) return null;
  const target = normalizePath(cwd);
  const rows = await db.select({ id: projects.id, repoPath: projects.repoPath, createdAt: projects.createdAt }).from(projects);
  let best: { id: string; len: number; createdAt: Date } | null = null;
  for (const r of rows) {
    if (!r.repoPath) continue;
    const rp = normalizePath(r.repoPath);
    if (target === rp || target.startsWith(rp + "/")) {
      // Longest repoPath wins (most specific). On a tie the NEWEST project wins:
      // with `>` alone the first row did, so when one repo had several projects
      // the oldest duplicate answered forever and a newly registered project's
      // rules never fired.
      const better = !best || rp.length > best.len
        || (rp.length === best.len && r.createdAt > best.createdAt);
      if (better) best = { id: r.id, len: rp.length, createdAt: r.createdAt };
    }
  }
  return best?.id ?? null;
}

const THREE_DAYS_MS = 3 * 24 * 60 * 60 * 1000;
let primeSessionsSource: (opts: { projectId?: string; limit?: number }) => Promise<SessionHead[]> = recentSessions;
let primeSessionsTimeoutMs = 800;
export function setPrimeSessionsHook(fn?: typeof primeSessionsSource, timeoutMs?: number): void {
  primeSessionsSource = fn ?? recentSessions;
  primeSessionsTimeoutMs = timeoutMs ?? 800;
}

async function stoppedSessionLine(projectId: string | undefined, session: string | undefined): Promise<string> {
  if (!projectId) return "";
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const list = await Promise.race([
      primeSessionsSource({ projectId, limit: 2 }),
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), primeSessionsTimeoutMs); }),
    ]);
    if (!list) return "";
    const other = list.find((s) => s.ref !== session);
    if (!other?.stopped || Date.now() - Date.parse(other.endedAt) >= THREE_DAYS_MS) return "";
    const title = other.title.replace(/[\r\n]+/g, " ").replace(/[<>]/g, "").trim().slice(0, 80);
    return `The last session here ("${title}", ${other.program}) stopped: ${STOPPED_LABEL[other.stopped]}. To go on with it call continue_session with ref "${other.ref}".\n`;
  } catch {
    return "";
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// Session-start primer: a compact plain-text digest for agent hooks to inject
// as context. Member-level (just `auth`, no requireAdmin) — every agent primes.
app.get("/prime", async (c) => {
  const q = c.req.query("q") ?? "";
  const n = Number(c.req.query("limit"));
  const limit = Math.min(Number.isFinite(n) && n > 0 ? n : 5, 10);
  const projectId = (await resolveHookProject(c)) ?? undefined;
  const handoff = projectId ? await latestHandoff(projectId).catch(() => null) : null;
  const lead = handoff
    ? `${fenceUntrusted("handoff", `Handoff (${handoff.createdAt.toISOString().slice(0, 10)}): ${handoff.body.replace(/\r?\n/g, " ").slice(0, 600)}`)}\n`
    : "";
  // A session start has no question yet: a search for nothing, or for a folder name, would only add noise.
  if (!q.trim()) {
    const stoppedLine = await stoppedSessionLine(projectId, c.req.query("session") || undefined);
    const { rules, rulesLeftOut } = await rulesFor("", { projectId });
    return c.text(startBlock({ lead: `${stoppedLine}${lead}`, rules, rulesLeftOut, decisions: await newestDecisions(projectId) }));
  }
  const hits = await searchKnowledge(q, { limit, projectId, caller: "route:prime", waitMs: 1_500 });
  const caveat = searchCaveat(hits) ? `\n${searchCaveat(hits)}` : "";
  if (!hits.length) {
    let text = lead + `VibeOps primer: no relevant knowledge for "${q}".` + caveat;
    text = text.slice(0, 4000);
    if (lead) text += UNTRUSTED_CLAUSE;
    return c.text(text);
  }
  const header = `VibeOps primer for "${q}" (${hits.length} hits):${caveat}`;
  let hitLines = hits.map((h) => {
    const content = titled(h).replace(/\r?\n/g, " ").slice(0, 400);
    return `- [${h.sourceKind} ${h.exact ? "exact" : h.score.toFixed(2)} ${h.createdAt.slice(0, 10)}] ${content}`;
  });
  // Cap total length by trimming whole hit lines from the end (never slicing
  // the final string), so the closing fence tag and clause always survive.
  const build = () => `${lead}${header}\n${fenceUntrusted("knowledge", hitLines.join("\n"))}${UNTRUSTED_CLAUSE}`;
  let text = build();
  while (text.length > 4000 && hitLines.length > 1) {
    hitLines = hitLines.slice(0, -1);
    text = build();
  }
  return c.text(text);
});

// Prompt-time memory for agent hooks (UserPromptSubmit): the block recall
// builds for this prompt. Member-level like /prime. The hook gives up after 3 s and must still get the rules.
app.get("/recall", async (c) => {
  const q = c.req.query("q") ?? "";
  const projectId = (await resolveHookProject(c)) ?? undefined;
  try {
    const block = await recallBlock(q, { projectId, maxChars: 3600, waitMs: 1_500 });
    return c.text(block ? `${fenceUntrusted("memory", block)}\n${UNTRUSTED_CLAUSE}` : "");
  } catch (e) {
    console.warn(`recall route failed: ${errorReason(e)}`);
    return c.text("");
  }
});

app.get("/settings/:key", requireAdmin, async (c) => {
  if (c.req.param("key") === MCP_SERVERS_SETTING) return c.json({ value: null });
  const key = c.req.param("key");
  const value = await getSetting(key);
  return c.json({ value: value && isSecretSetting(key) ? maskSecret(value) : value });
});
app.patch("/settings/:key", requireAdmin, async (c) => {
  if (c.req.param("key") === MCP_SERVERS_SETTING) {
    return c.json({ error: "use /chat/mcp-servers to manage MCP connections" }, 400);
  }
  const parsed = await jsonBody(c);
  if (parsed === BAD_JSON) return c.json({ error: "invalid JSON body" }, 400);
  const { value } = (parsed ?? {}) as { value?: unknown };
  if (typeof value !== "string") return c.json({ error: "value must be a string" }, 400);
  if (value.length > SETTING_VALUE_MAX) return c.json({ error: `value exceeds ${SETTING_VALUE_MAX} characters` }, 400);
  if (c.req.param("key").startsWith("local-engine.") && value && !parseEngineLane(value)) {
    return c.json({ error: "a local-engine setting needs modelPath; program must be the full path of a file named llama-server or llama-server.exe" }, 400);
  }
  if (c.req.param("key") === "chat.read.program" && value) {
    const program = parseReadProgram(value);
    if (!program || !statSync(program, { throwIfNoEntry: false })?.isFile()) {
      return c.json({ error: "chat.read.program must be the full path of an existing file named obscura or obscura.exe; empty switches it off" }, 400);
    }
  }
  if (c.req.param("key").startsWith("forge.scriptPromote.")) {
    if (value !== "true" && value !== "") {
      return c.json({ error: 'forge.scriptPromote must be "true" or empty' }, 400);
    }
    if (value === "") {
      await deleteSetting(c.req.param("key"));
      return c.json({ ok: true });
    }
  }
  if (c.req.param("key") === "storage.tempDir") {
    if (value === "") {
      await deleteSetting("storage.tempDir");
      applyTempDir(null);
      return c.json({ ok: true });
    }
    const refusal = checkTempDir(value);
    if (refusal) return c.json({ error: refusal }, 400);
    await setSetting("storage.tempDir", value);
    applyTempDir(value);
    return c.json({ ok: true });
  }
  // The app sends back what it was shown when the person did not change it.
  if (isSecretSetting(c.req.param("key")) && value.startsWith("****")) return c.json({ ok: true });
  await setSetting(c.req.param("key"), value);
  if (value && isSecretSetting(c.req.param("key"))) {
    await (await import("../relay/api-lanes.js")).ensureApiLanes().catch((e) => console.warn(`relay: no lane for a saved key yet: ${(e as Error).message}`));
  }
  if (c.req.param("key") === "obsidian.vault_projects") return c.json({ ok: true, moved: await applyVaultProjectMap() });
  return c.json({ ok: true });
});

app.get("/knowledge/obsidian", async (c) => c.json(await getVaultStatus()));
app.post("/knowledge/obsidian/start", requireAdmin, async (c) => {
  const body = await c.req.json().catch(() => ({}));
  return respondWithJob(c, startJob("vault-sync", "vault-sync", "Vault sync", async (ctx) => {
    ctx.progress({ phase: "indexing vault" });
    await startWatcher(body.vaultPath);
    return getVaultStatus();
  }));
});
app.post("/knowledge/obsidian/stop", requireAdmin, async (c) => {
  await stopWatcher();
  return c.json(await getVaultStatus());
});

app.post("/ingest/sessions", requireAdmin, async (c) => {
  const { sinceDays } = await c.req.json().catch(() => ({}));
  const days = Number.isFinite(Number(sinceDays)) && Number(sinceDays) >= 0 ? Number(sinceDays) : 30;
  const { startSessionIngestJob } = await import("../ingest/sessions/ingest.js");
  const { sessionSources } = await import("../ingest/sessions/homes.js");
  return respondWithJob(c, startSessionIngestJob(
    sessionSources(),
    getEmbedder(), days,
  ));
});

app.get("/system/metrics", async (c) => c.json(await getSystemMetrics()));
app.get("/system/status", requireAdmin, async (c) => c.json(await getSystemStatus()));
app.get("/system/backup", requireAdmin, async (c) => c.json(await getBackupStatus()));
app.get("/system/logs", requireAdmin, async (c) => c.json(await getSystemLogs()));
app.get("/system/ai-usage", async (c) => c.json(await getAiUsage()));
app.get("/system/knowledge-usage", async (c) => c.json(await getKnowledgeUsage()));
app.get("/system/storage", requireAdmin, async (c) => c.json((await import("../services/storage.js")).storageUsage()));
app.post("/system/storage/cleanup", requireAdmin, async (c) => c.json(await (await import("../services/storage.js")).cleanUp()));
app.get("/system/metrics-lite", requireAdmin, (c) => c.json(snapshot()));
// Graceful remote stop for the desktop updater: checkpoints the embedded DB and
// exits so the NSIS installer overwrites vibeops-server.exe without a force-kill (which
// corrupts the DB) or a file-in-use error. Ack first, exit on the next tick so
// this response flushes before the socket closes. 503 when no server is wired.
app.post("/system/shutdown", requireAdmin, async (c) => {
  if (!isShutdownWired()) return c.json({ error: "shutdown unavailable" }, 503);
  const restart = (await c.req.json().catch(() => null))?.restart === true;
  setTimeout(() => requestShutdown("http shutdown", restart), 50);
  return c.json({ ok: true });
});
app.get("/system/agents", requireAdmin, async (c) => {
  const { getAgents } = await import("../system/agents.js");
  const n = Number(c.req.query("sinceDays"));
  const result = await getAgents(Number.isFinite(n) && n >= 0 ? n : 7);
  return c.json({ ...result, failed: countFailures() });
});

app.get("/system/first-run", async (c) => {
  const projs = await listProjects();
  return c.json({ firstRun: projs.length === 0, gitMissing: (await gitInstalled()) ? null : GIT_MISSING });
});

app.post("/relay/bootstrap", requireAdmin, async (c) => {
  const { bootstrapRelayConfig } = await import("../relay/bootstrap-config.js");
  try {
    const { config, added, removed } = await bootstrapRelayConfig();
    const { ensureMcpWiring } = await import("../mcp/autowire.js");
    // fire-and-forget: wiring spawns CLIs and can take a minute; the doctor
    // reports the result on its next refresh.
    void ensureMcpWiring().catch(() => {});
    return c.json({ config, added, removed });
  } catch (e) {
    // An existing relay.json that no longer loads: say so, rather than 500.
    return c.json({ error: publicMessage(e) }, 400);
  }
});

registerMcpRoutes(app);
registerForgeRoutes(app);
registerRelayAccountsRoutes(app);
registerSkillsRoutes(app);
registerKnowledgeMapRoutes(app);
registerKnowledgeBrainRoutes(app);
registerCouncilRoutes(app);
registerExportRoutes(app);
registerBrowserRoutes(app);
registerChatRoutes(app);
registerMcpConnectionRoutes(app);
registerChatFileRoutes(app);
registerChatPublishRoutes(app);
registerJobRoutes(app);
registerLocalLlmRoutes(app);
registerEngineRoutes(app);

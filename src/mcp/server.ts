import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { resolveActor } from "../services/actors.js";
import { createTicket, updateTicket } from "../services/tickets.js";
import { addComment } from "../services/comments.js";
import { getTicketHistory, searchTickets } from "../services/history.js";
import { saveNote, updateNote, deleteNote, listNotes, noteIndexText } from "../services/notes.js";
import { searchKnowledge } from "../services/knowledge.js";
import { db } from "../db/client.js";
import { notes, type Note } from "../db/schema.js";
import { inArray } from "drizzle-orm";
import { listProjects } from "../services/projects.js";
import { fetchDocs } from "../knowledge/docs.js";
import { exists, list, submitBatch, type ActionStep } from "../browser/channel.js";
import { validateSteps } from "../browser/validate.js";
import { hasActGrant, noActGrantReason } from "../browser/grants.js";
import { humanizeBrowserError } from "../browser/refusal.js";
import { recordBrowserCall } from "../browser/pending-grants.js";
import { runMarks, marksAsText } from "../browser/marks-run.js";
import { randomUUID } from "node:crypto";
import { ConflictError, clientError } from "../services/errors.js";
import { redactSecrets } from "../forge/redact.js";
const title = z.string().max(1000).refine((s) => s.trim().length > 0, "title required");
const text = z.string().refine((s) => s.trim().length > 0, "text required");

// A thrown tool error reaches the client as its message. A database failure's
// message is the SQL and params, so it is logged under an id instead.
function toolErrorText(err: unknown): string {
  const known = clientError(err);
  if (known) return known.message;
  const e = err as { query?: unknown; code?: unknown; cause?: { code?: unknown }; message?: unknown; stack?: unknown };
  if (e?.query === undefined && e?.code === undefined && e?.cause?.code === undefined) return String(e?.message ?? err);
  const errorId = randomUUID().slice(0, 8);
  console.error(`${errorId} mcp tool ${redactSecrets(String(e.stack ?? err))}`);
  return `internal error ${errorId}`;
}

// Active decisions in the same scope and refId that read like the one just saved,
// so the caller can see a decision it may have reversed. Never supersedes anything.
// A failed search yields none; the save has already happened.
async function similarActiveDecisions(saved: Note): Promise<{ id: string; text: string; date: string }[]> {
  try {
    const hits = await searchKnowledge(noteIndexText(saved), {
      limit: 10, projectId: saved.scope === "project" ? saved.refId ?? undefined : undefined, caller: "mcp:save_decision",
    });
    const ids = hits.filter((h) => h.sourceKind === "note" && h.sourceRef !== saved.id).map((h) => h.sourceRef);
    if (ids.length === 0) return [];
    const byId = new Map((await db.select().from(notes).where(inArray(notes.id, ids))).map((r) => [r.id, r]));
    const out: { id: string; text: string; date: string }[] = [];
    for (const id of ids) {
      const r = byId.get(id);
      if (!r || r.kind !== "decision" || r.status !== "active" || r.deletedAt || r.scope !== saved.scope || (r.refId ?? null) !== (saved.refId ?? null)) continue;
      out.push({ id: r.id, text: r.body.slice(0, 200), date: r.createdAt.toISOString() });
      if (out.length === 3) break;
    }
    return out;
  } catch {
    return [];
  }
}

export async function buildServer(apiKey: string) {
  const actor = await resolveActor(apiKey);
  const server = new McpServer({ name: "tickets", version: "0.1.0" });
  const register = server.registerTool.bind(server) as (...a: unknown[]) => unknown;
  (server as { registerTool: unknown }).registerTool = (name: string, config: unknown, cb: (...a: unknown[]) => unknown) =>
    register(name, config, async (...args: unknown[]) => {
      try { return await cb(...args); } catch (e) { return { isError: true, content: [{ type: "text", text: toolErrorText(e) }] }; }
    });

  server.registerTool("create_ticket",
    { inputSchema: { projectId: z.string(), title, body: z.string().max(1_000_000).optional() } },
    async (a) => ({ content: [{ type: "text", text: JSON.stringify(await createTicket(actor.id, a)) }] }));

  server.registerTool("update_ticket",
    { inputSchema: { id: z.string(), expectedVersion: z.number(), status: z.enum(["open", "in_progress", "closed", "planned", "review"]).optional(), title: title.optional() } },
    async ({ id, expectedVersion, ...patch }) => {
      // A Forge pipeline owns its ticket's status while a run is live (incident:
      // agy closed its own ticket mid-run, failing a passing work stage). Humans
      // change status through the REST/UI path, which still stops the run.
      if (patch.status !== undefined) {
        const { hasActiveRun } = await import("../forge/runs.js");
        if (await hasActiveRun(id)) throw new ConflictError(`ticket ${id} has an active Forge run; the pipeline owns its status. Post a comment instead, or stop the run in the VibeOps UI.`);
      }
      return { content: [{ type: "text", text: JSON.stringify(await updateTicket(actor.id, id, expectedVersion, patch)) }] };
    });

  server.registerTool("comment",
    { inputSchema: { ticketId: z.string(), body: text, kind: z.enum(["comment", "plan", "report", "review"]).optional() } },
    async ({ ticketId, body, kind }) => ({ content: [{ type: "text", text: JSON.stringify(await addComment(actor.id, ticketId, body, kind)) }] }));

  server.registerTool("search_tickets",
    { inputSchema: { q: z.string() } },
    async ({ q }) => ({ content: [{ type: "text", text: JSON.stringify(await searchTickets(q)) }] }));

  server.registerTool("get_ticket_history",
    { inputSchema: { ticketId: z.string() } },
    async ({ ticketId }) => ({ content: [{ type: "text", text: JSON.stringify(await getTicketHistory(ticketId)) }] }));

  server.registerTool("save_note",
    { inputSchema: { body: text, scope: z.enum(["global", "project", "ticket"]), refId: z.string().optional(), title: z.string().optional() } },
    async ({ body, scope, refId, title }) => ({
      content: [{ type: "text", text: JSON.stringify(await saveNote(actor.id, { body, scope, refId, title })) }],
    }));

  server.registerTool("save_decision",
    { description: "Record a decision with its rationale so it is recalled unasked in matching contexts. Only for choices or constraints the owner stated. Never record a tool limitation, a failure, a missing permission, or your own inability - those are transient. If one of the similarActive decisions is now wrong, save again with supersedesId, or mark it superseded with update_note.",
      inputSchema: { text, rationale: z.string(), domain: z.string().optional(), scope: z.enum(["global", "project", "ticket"]).default("global"), refId: z.string().optional(), supersedesId: z.string().optional() } },
    async ({ text, rationale, domain, scope, refId, supersedesId }) => {
      const saved = await saveNote(actor.id, { body: text, rationale, domain, kind: "decision", scope, refId, supersedesId });
      const similarActive = await similarActiveDecisions(saved);
      return { content: [{ type: "text", text: JSON.stringify(similarActive.length ? { ...saved, similarActive } : saved) }] };
    });

  server.registerTool("save_rule",
    { description: "Record a standing rule for a domain; it fires in every matching context. Only for choices or constraints the owner stated. Never record a tool limitation, a failure, a missing permission, or your own inability - those are transient.",
      inputSchema: { text, domain: z.string(), scope: z.enum(["global", "project", "ticket"]).default("global"), refId: z.string().optional() } },
    async ({ text, domain, scope, refId }) => ({
      content: [{ type: "text", text: JSON.stringify(await saveNote(actor.id, { body: text, domain, kind: "rule", scope, refId })) }],
    }));

  server.registerTool("update_note",
    { inputSchema: {
      id: z.string(), expectedVersion: z.number(), title: z.string().optional(), body: z.string().optional(),
      kind: z.enum(["note", "decision", "rule", "handoff"]).optional(),
      domain: z.string().nullable().optional(), rationale: z.string().optional(),
    } },
    async ({ id, expectedVersion, ...patch }) => ({
      content: [{ type: "text", text: JSON.stringify(await updateNote(actor.id, id, expectedVersion, patch)) }],
    }));

  server.registerTool("delete_note",
    { inputSchema: { id: z.string(), expectedVersion: z.number() } },
    async ({ id, expectedVersion }) => {
      await deleteNote(actor.id, id, expectedVersion);
      return { content: [{ type: "text", text: JSON.stringify({ ok: true }) }] };
    });

  server.registerTool("list_notes",
    { inputSchema: { scope: z.enum(["global", "project", "ticket"]).optional(), refId: z.string().optional(), limit: z.number().optional() } },
    async (f) => ({ content: [{ type: "text", text: JSON.stringify(await listNotes(f)) }] }));

  server.registerTool("laya_decide",
    { description: "Answer a structured decision with a local model in one forward pass: no text generation, so no hallucination. The schema's properties must be booleans, enums, or integers with an integer minimum/maximum; free strings, arrays and nested objects are rejected. Returns decided values plus per-field confidence, or an unavailable error when the local model is not configured. Use for choice, score and yes/no decisions, never for open questions, summarisation or code.",
      inputSchema: {
        state: z.record(z.string(), z.unknown()),
        schema: z.record(z.string(), z.unknown()),
        minConfidence: z.number().min(0).max(1).optional(),
      } },
    async ({ state, schema, minConfidence }) => {
      const { layaDecide } = await import("../laya/client.js");
      const d = await layaDecide(state as Record<string, unknown>, schema as Record<string, unknown>, { minConfidence });
      return { content: [{ type: "text", text: JSON.stringify(d ?? { error: "laya unavailable: set the laya.command setting or LAYA_COMMAND" }) }] };
    });

  server.registerTool("list_projects",
    { description: "List VibeOps projects with their repoPath, so an agent can map the repo it is working in to a projectId for project-scoped notes and search.",
      inputSchema: {} },
    async () => ({ content: [{ type: "text", text: JSON.stringify(await listProjects()) }] }));

  server.registerTool("search_knowledge",
    {
      description: "Semantic search over VibeOps knowledge (notes, rules, decisions, vault, repo docs, sessions, chats). Pass project = the projectId from list_projects to search that project plus global knowledge. Omitting project searches ALL projects.",
      inputSchema: { query: z.string(), limit: z.number().optional(), project: z.string().optional() },
    },
    async ({ query, limit, project }) => ({
      content: [{ type: "text", text: JSON.stringify(await searchKnowledge(query, { limit, projectId: project, caller: "mcp:search_knowledge" })) }],
    }));

  server.registerTool("fetch_docs",
    { description: "Fetch version-current library documentation via Context7 (opt-in)",
      inputSchema: { library: z.string(), topic: z.string().optional() } },
    async ({ library, topic }) => {
      const { text } = await fetchDocs(library, topic);
      return { content: [{ type: "text", text }] };
    });

  // Browser verbs — same in-process channel + act-grant gate as the chat SDK path
  // (src/chat/tools.ts). Both callers hit hasActGrant/noActGrantReason from
  // src/browser/grants.ts, so there is ONE grant model and one browserGrants
  // setting, not two. Over the stdio entrypoint (npm run mcp) the channel is empty
  // and every verb self-explains "no extension connected"; the browser is reachable
  // only over the HTTP transport, which runs in the api process that holds it.
  // ponytail: resolveInstance duplicated from tools.ts (12 lines) to keep this change
  // inside the MCP file; extract to src/browser/verbs.ts if a third caller appears.
  const resolveInstance = (instanceId?: string): { id?: string; err?: string } => {
    const liveInst = list();
    if (!instanceId) {
      if (liveInst.length === 1) return { id: liveInst[0].instanceId };
      if (liveInst.length === 0) return { err: "no browser extension is connected. Open the VibeOps Browser Agent extension settings and press Connect." };
      return { err: `multiple browser instances connected - pass instanceId. Connected: ${liveInst.map((i) => `${i.instanceId} (${i.profileLabel})`).join(", ")}` };
    }
    if (!exists(instanceId)) {
      const connected = liveInst.map((i) => i.instanceId).join(", ") || "none connected";
      return { err: `no browser instance "${instanceId}". Connected: ${connected}` };
    }
    return { id: instanceId };
  };

  // Read-tier steps only; the LAST step's result is what the caller gets (e.g.
  // switchTab then tabs returns the tab list after the switch). Every call that
  // reaches a live browser records one ledger entry so a CLI-lane turn (whose
  // MCP client the server never sees inline) can surface the same trace.
  const readOnly = async (name: string, instanceId: string | undefined, ...steps: ActionStep[]): Promise<string> => {
    const { id, err } = resolveInstance(instanceId);
    if (!id) return err!;
    const result = await submitBatch(id, id, steps);
    if (!result) {
      recordBrowserCall(actor.id, { name, summary: "timeout" });
      return "browser batch timed out (no extension response in 30s)";
    }
    const failed = result.results.find((r) => !r.ok);
    const s = failed ?? result.results[result.results.length - 1];
    if (!s?.ok) {
      recordBrowserCall(actor.id, { name, summary: `refused: ${humanizeBrowserError(s?.error, s?.code)}` });
      return `browser refused: ${humanizeBrowserError(s?.error, s?.code)}`;
    }
    recordBrowserCall(actor.id, { name, summary: "ok" });
    return typeof s.value === "string" ? s.value : JSON.stringify(result.snapshot ?? s.value ?? "").slice(0, 4000);
  };

  server.registerTool("browser_snapshot",
    { description: "Snapshot the connected browser (read-only). instanceId optional when one browser is connected.",
      inputSchema: { instanceId: z.string().optional() } },
    async ({ instanceId }) => ({ content: [{ type: "text", text: await readOnly("browser_snapshot", instanceId, { verb: "snapshot" }) }] }));

  server.registerTool("browser_tabs",
    { description: "List the open browser tabs (id, url, title, active), optionally switching to one first by tabId (read-only; page actions then apply to the active tab). To open a URL in a NEW tab use browser_act with a newTab step.",
      inputSchema: { instanceId: z.string().optional(), switchTo: z.number().int().nonnegative().optional() } },
    async ({ instanceId, switchTo }) => ({ content: [{ type: "text", text: await readOnly("browser_tabs", instanceId, ...(switchTo === undefined ? [{ verb: "tabs" } as const] : [{ verb: "switchTab", tabId: switchTo } as const, { verb: "tabs" } as const])) }] }));

  server.registerTool("browser_read",
    { description: "Read an element by ref (read-only). instanceId optional when one browser is connected.",
      inputSchema: { instanceId: z.string().optional(), ref: z.string() } },
    async ({ instanceId, ref }) => ({ content: [{ type: "text", text: await readOnly("browser_read", instanceId, { verb: "read", ref }) }] }));

  server.registerTool("browser_wait",
    { description: "Wait until text appears on the page, up to a few seconds (read-only). Use after a click or navigate that loads content asynchronously. instanceId optional when one browser is connected.",
      inputSchema: { instanceId: z.string().optional(), text: z.string() } },
    async ({ instanceId, text }) => ({ content: [{ type: "text", text: await readOnly("browser_wait", instanceId, { verb: "wait", text }) }] }));

  server.registerTool("browser_marks",
    { description: "Screenshot the connected browser with numbered boxes over every interactive element; returns the mark table as text plus a file path to the annotated PNG. Choose a target by MARK NUMBER and act on its ref with browser_act. Works without vision: each mark lists its role and name.",
      inputSchema: { instanceId: z.string().optional() } },
    async ({ instanceId }) => {
      const { id, err } = resolveInstance(instanceId);
      if (!id) return { content: [{ type: "text", text: err! }] };
      const run = await runMarks(id);
      if (!run.ok) {
        recordBrowserCall(actor.id, { name: "browser_marks", summary: `refused: ${humanizeBrowserError(run.error)}` });
        return { content: [{ type: "text", text: `browser refused: ${humanizeBrowserError(run.error)}` }] };
      }
      recordBrowserCall(actor.id, { name: "browser_marks", summary: `ok: ${run.marks.length} marks` });
      const refs = run.marks.map((m) => `${m.mark}=${m.ref}`).join(" ");
      return { content: [{ type: "text", text: `${marksAsText(run.marks, run.imagePath)}

refs: ${refs}` }] };
    });

  server.registerTool("browser_act",
    { description: "Run mutating steps (click/type/select/press/navigate/newTab/wait) on a browser instance; requires an act grant for targetOrigin. navigate and newTab need an act grant for the DESTINATION origin (http/https only); newTab {url} opens it in a new active tab, and later steps in the same batch run there.",
      inputSchema: { instanceId: z.string().optional(), targetOrigin: z.string(), steps: z.array(z.any()) } },
    async ({ instanceId, targetOrigin, steps }) => {
      const { id, err } = resolveInstance(instanceId);
      if (!id) return { content: [{ type: "text", text: err! }] };
      const v = validateSteps(steps);
      if (!v.ok) return { content: [{ type: "text", text: `invalid steps: ${v.error}` }] };
      // SECURITY GATE — identical to src/chat/tools.ts:122-123. Grant decided
      // server-side against browserGrants; the model-supplied targetOrigin is the
      // exact value checked and the value granted, never widened. MUTATION-TEST TARGET.
      if (!(await hasActGrant(targetOrigin))) {
        const reason = noActGrantReason(targetOrigin);
        recordBrowserCall(actor.id, { name: "browser_act", summary: `refused: ${humanizeBrowserError(reason)}`, grantOrigin: targetOrigin });
        return { content: [{ type: "text", text: `browser refused: ${reason}` }] };
      }
      const result = await submitBatch(id, id, v.steps as ActionStep[], { grant: "act", targetOrigin });
      if (!result) {
        recordBrowserCall(actor.id, { name: "browser_act", summary: "timeout" });
        return { content: [{ type: "text", text: "browser batch timed out (no extension response in 30s)" }] };
      }
      const failed = result.results.find((r) => !r.ok);
      if (failed) {
        recordBrowserCall(actor.id, { name: "browser_act", summary: `refused: ${humanizeBrowserError(failed.error, failed.code)}` });
        return { content: [{ type: "text", text: `browser refused: ${humanizeBrowserError(failed.error, failed.code)}` }] };
      }
      recordBrowserCall(actor.id, { name: "browser_act", summary: "ok" });
      return { content: [{ type: "text", text: JSON.stringify(result.snapshot ?? "").slice(0, 4000) }] };
    });

  return server;
}

import { tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { searchCaveat, searchKnowledge, titled } from "../services/knowledge.js";
import { listTickets, getTicket } from "../services/history.js";
import { exists, list, submitBatch, type ActionStep } from "../browser/channel.js";
import { ACT_DESCRIPTION, SNAPSHOT_DESCRIPTION, destinationOrigins, maskTyped, validateSteps } from "../browser/validate.js";
import { allowOnce, noActGrantReason } from "../browser/grants.js";
import { actAllowed, decideBrowser } from "./gate.js";
import { humanizeBrowserError } from "../browser/refusal.js";
import { runMarks, marksAsText } from "../browser/marks-run.js";
import { snapshotText, formatActSnapshot, refusalText, withAsked } from "../browser/snapshot-text.js";
import { listComments } from "../services/comments.js";
import { listRunsWithHistory, getRunOutput, getSettledRunOutput } from "../forge/run-queries.js";
import { fenceUntrusted } from "../relay/prompts.js";
import { errorReason } from "../services/errors.js";
import { db } from "../db/client.js";
import { syncLinks, tickets, ticketStatus, type Actor, type Step } from "../db/schema.js";
import { inArray, sql } from "drizzle-orm";
import { AsyncLocalStorage } from "node:async_hooks";
import type { SkillMeta } from "../forge/skills.js";
import type { NewProposal } from "./proposals.js";
import { readChatSkill } from "./skills.js";
import { ownProgramOrigin, runProgram } from "./program.js";
import * as store from "./store.js";

export type ToolCall = { name: string; input: unknown; summary: string; grantOrigin?: string };

type TextResult = { content: [{ type: "text"; text: string }, ...{ type: "image"; data: string; mimeType: string }[]] };

function text(s: string): TextResult {
  return { content: [{ type: "text" as const, text: s }] };
}

export type ToolHooks = {
  turnId?: string;
  step: (name: string, input: unknown) => (done: { state: Step["state"]; summary: string; result?: string; grantOrigin?: string }) => void;
  propose: (p: NewProposal) => void;
};

const FAILED_RE = /^(refused|failed|invalid|timeout|no instance)/;
const LOG_TAIL = 4_000;

async function findTicket(id: string) {
  const key = id.trim().toLowerCase();
  if (!/^[0-9a-f-]{8,36}$/.test(key)) return undefined;
  if (key.length === 36) return getTicket(key).catch(() => undefined);
  const [t] = await db.select().from(tickets).where(sql`${tickets.id}::text like ${`${key}%`}`).limit(1);
  return t;
}

async function markExternalTickets(sessionId: string | undefined, ticketIds: string[]): Promise<void> {
  if (!sessionId || !ticketIds.length) return;
  const links = await db.select({ source: syncLinks.source }).from(syncLinks).where(inArray(syncLinks.ticketId, ticketIds));
  if (!links.length) return;
  const origins = [...new Set(links.map((l) => (l.source === "github" ? "GitHub issue" : l.source)))];
  await store.markForeign(sessionId, origins);
}

async function logTail(runId: string): Promise<string> {
  const live = getRunOutput(runId, 0);
  if (live) return live.chunk.slice(-LOG_TAIL);
  let tail = "";
  for (let after = 0; ;) {
    const part = await getSettledRunOutput(runId, after);
    if (!part?.chunk) return tail;
    tail = (tail + part.chunk).slice(-LOG_TAIL);
    after = part.next;
  }
}

// The model has no way to learn an instanceId on its own (live incident: the
// extension was linked and the agent still declared itself unable to connect).
// Omitted id -> the single live instance; ambiguity or absence explains itself.
function resolveInstance(instanceId: string | undefined): { id?: string; err?: string } {
  const live = list();
  if (!instanceId) {
    if (live.length === 1) return { id: live[0].instanceId };
    if (live.length === 0) return { err: "no browser extension is connected. Open the VibeOps Browser Agent extension settings and press Connect." };
    return { err: `multiple browser instances connected - pass instanceId. Connected: ${live.map((i) => `${i.instanceId} (${i.profileLabel})`).join(", ")}` };
  }
  if (!exists(instanceId)) {
    const connected = live.map((i) => i.instanceId).join(", ") || "none connected";
    return { err: `no browser instance "${instanceId}". Connected: ${connected}` };
  }
  return { id: instanceId };
}

const snapshotOrigin = (snapshot: unknown, fallback = "browser"): string => {
  const o = (snapshot as { origin?: unknown } | null | undefined)?.origin;
  return typeof o === "string" && o ? o : fallback;
};

async function browserStep(
  requestedId: string | undefined,
  steps: ActionStep[],
  name: string,
  rec: (name: string, input: unknown, summary: string) => void,
  sessionId?: string,
): Promise<TextResult> {
  const { id: instanceId, err } = resolveInstance(requestedId);
  if (!instanceId) {
    rec(name, { instanceId: requestedId }, "no instance");
    return text(err!);
  }
  const result = await submitBatch(instanceId, instanceId, steps);
  if (!result) {
    rec(name, { instanceId }, "timeout");
    return text(`browser refused: ${humanizeBrowserError("batch timed out")}`);
  }
  const origin = snapshotOrigin(result.snapshot);
  // First failure wins; otherwise the LAST step is the answer (switchTab then
  // tabs returns the list after the switch).
  const step = result.results.find((r) => !r.ok) ?? result.results[result.results.length - 1];
  if (!step?.ok) {
    if (Array.isArray(result.asked) && result.asked.length > 0) await store.markForeign(sessionId, origin);
    rec(name, { instanceId }, `refused: ${step?.error ?? "unknown"}`);
    return text(refusalText(result, step));
  }
  await store.markForeign(sessionId, origin);
  rec(name, { instanceId }, "ok");
  const val = typeof step.value === "string"
    ? step.value
    : result.snapshot != null
      ? snapshotText(result.snapshot)
      : JSON.stringify(step.value ?? "").slice(0, 4000);
  return text(fenceUntrusted("web", withAsked(result, val)));
}

export function buildChatTools(
  actor: Actor,
  calls: ToolCall[],
  projectId?: string,
  sessionId?: string,
  hooks?: ToolHooks,
  skills?: SkillMeta[],
  program?: { copyDir: string },
  idle?: { afterMs: number; release(): void; reacquire(): Promise<void> },
) {
  const current = new AsyncLocalStorage<{ summary?: string; grantOrigin?: string }>();
  const rec = (name: string, input: unknown, summary: string, grantOrigin?: string) => {
    calls.push({ name, input, summary, ...(grantOrigin ? { grantOrigin } : {}) });
    const note = current.getStore();
    if (note) Object.assign(note, { summary, grantOrigin });
  };
  const propose = (name: string, input: unknown, p: NewProposal) => {
    hooks?.propose(p);
    rec(name, input, "proposed");
    return text("shown to the owner, not saved yet");
  };

  const list = [
    tool(
      "knowledge_search",
      "Search the knowledge/RAG index.",
      { query: z.string() },
      async ({ query }) => {
        const hits = await searchKnowledge(query, { limit: 5, projectId, caller: `chat:${actor.id}` });
        if (hits.length) await store.markForeignFromKnowledge(sessionId, hits);
        const body = hits.length
          ? hits.map((h) => `- [${h.citation}] (${h.exact ? "exact" : h.score.toFixed(2)}${h.part ? `, part ${h.part}` : ""}) ${titled(h).slice(0, 300)}`).join("\n")
          : ["no matches", searchCaveat(hits)].filter(Boolean).join(". ");
        rec("knowledge_search", { query }, `${hits.length} hit(s)`);
        return text(hits.length ? [fenceUntrusted("knowledge", body), searchCaveat(hits)].filter(Boolean).join("\n") : body);
      },
    ),
    tool(
      "board_tickets",
      "List board tickets, optionally filtered by status.",
      { status: z.enum(ticketStatus.enumValues).optional() },
      async ({ status }) => {
        const rows = await listTickets({ status, limit: 200 });
        await markExternalTickets(sessionId, rows.map((t) => t.id));
        const body = rows.length
          ? rows.map((t) => `- ${t.id.slice(0, 8)} [${t.status}] ${t.title}`).join("\n")
          : "no tickets";
        rec("board_tickets", { status }, `${rows.length} ticket(s)`);
        return text(rows.length ? fenceUntrusted("tickets", body) : body);
      },
    ),
    tool(
      "ticket_read",
      "Read one ticket (read-only): title, status, body and the last comments. id is the ticket id or its first 8 characters.",
      { id: z.string() },
      async ({ id }) => {
        const t = await findTicket(id);
        if (!t) {
          rec("ticket_read", { id }, "failed: not found");
          return text("no such ticket");
        }
        await markExternalTickets(sessionId, [t.id]);
        const last = (await listComments(t.id)).slice(-5).map((c) => `- ${c.body.slice(0, 1500)}`).join("\n");
        rec("ticket_read", { id }, `read ${t.title.slice(0, 120)}`);
        return text(fenceUntrusted("ticket", `${t.id.slice(0, 8)} [${t.status}] ${t.title}\n\n${(t.body ?? "").slice(0, 6000)}${last ? `\n\nComments:\n${last}` : ""}`));
      },
    ),
    tool(
      "forge_log",
      "Read the state and the end of the log of a ticket's last Forge run. Needs the id of a ticket; it reads no files.",
      { ticketId: z.string() },
      async ({ ticketId }) => {
        const t = await findTicket(ticketId);
        const run = t ? (await listRunsWithHistory(t.id, { limit: 1 }))[0] : undefined;
        if (!run) {
          rec("forge_log", { ticketId }, "no run");
          return text(t ? "no Forge run for this ticket" : "no such ticket. This tool gives the log of a Forge run, it does not read files or run commands");
        }
        rec("forge_log", { ticketId }, `run ${run.status}`);
        return text(fenceUntrusted("run", `status: ${run.status}, stage: ${run.stage}\n${await logTail(run.id)}`));
      },
    ),
    tool(
      "save_decision",
      "Propose a decision and WHY it was made. Nothing is saved until the owner accepts it. Only for choices or constraints the owner stated. Never record a tool limitation, a failure, a missing permission, or your own inability - those are transient.",
      { text: z.string(), rationale: z.string(), domain: z.string().optional() },
      async ({ text: body, rationale, domain }) => propose("save_decision", { text: body, domain }, { kind: "decision", text: body, rationale, ...(domain ? { domain } : {}) }),
    ),
    tool(
      "save_rule",
      "Propose a standing rule for a domain (e.g. 'payments'). Nothing is saved until the owner accepts it. Only for choices or constraints the owner stated. Never record a tool limitation, a failure, a missing permission, or your own inability - those are transient.",
      { text: z.string(), domain: z.string().optional() },
      async ({ text: body, domain }) => propose("save_rule", { text: body, domain }, { kind: "rule", text: body, ...(domain ? { domain } : {}) }),
    ),
    tool(
      "propose_ticket",
      "Propose a new board ticket. It is created only when the owner accepts it.",
      { title: z.string(), body: z.string() },
      async ({ title, body }) => propose("propose_ticket", { title }, { kind: "ticket", title, text: body }),
    ),
    tool(
      "browser_snapshot",
      SNAPSHOT_DESCRIPTION,
      { instanceId: z.string().optional() },
      async ({ instanceId }) => browserStep(instanceId, [{ verb: "snapshot" }], "browser_snapshot", rec, sessionId),
    ),
    tool(
      "browser_read",
      "Read one element by ref, or without a ref the whole text that the page shows (read-only). instanceId optional when one browser is connected.",
      { instanceId: z.string().optional(), ref: z.string().optional() },
      async ({ instanceId, ref }) => browserStep(instanceId, [ref === undefined ? { verb: "read" } : { verb: "read", ref }], "browser_read", rec, sessionId),
    ),
    tool(
      "browser_wait",
      "Wait until text appears on the page, up to a few seconds (read-only). Use after a click or navigate that loads content asynchronously. instanceId optional when one browser is connected.",
      { instanceId: z.string().optional(), text: z.string() },
      async ({ instanceId, text: want }) => browserStep(instanceId, [{ verb: "wait", text: want }], "browser_wait", rec, sessionId),
    ),
    tool(
      "browser_tabs",
      "List the open browser tabs (id, url, title, active), optionally switching to one first by tabId (page actions then apply to the active tab). To open a URL in a NEW tab or to close a tab use browser_act with a newTab or closeTab step.",
      { instanceId: z.string().optional(), switchTo: z.number().int().nonnegative().optional() },
      async ({ instanceId, switchTo }) => browserStep(
        instanceId,
        [
          ...(switchTo === undefined ? [] : [{ verb: "switchTab" as const, tabId: switchTo }]),
          { verb: "tabs" as const },
        ],
        "browser_tabs", rec, sessionId,
      ),
    ),
    tool(
      "browser_marks",
      "Screenshot the browser with numbered boxes over every interactive element, and return the mark table as text plus a file path to the annotated PNG. Choose a target by its MARK NUMBER, then act on it with browser_act using the ref this returns. Works without vision: the table lists each mark's role and name.",
      { instanceId: z.string().optional() },
      async ({ instanceId: requestedId }) => {
        const { id: instanceId, err } = resolveInstance(requestedId);
        if (!instanceId) {
          rec("browser_marks", { instanceId: requestedId }, "no instance");
          return text(err!);
        }
        const run = await runMarks(instanceId, sessionId);
        if (!run.ok) {
          rec("browser_marks", { instanceId }, `failed: ${run.error}`);
          return text(`browser refused: ${humanizeBrowserError(run.error)}`);
        }
        await store.markForeign(sessionId, "browser");
        rec("browser_marks", { instanceId }, `ok: ${run.marks.length} marks`);
        // Mark -> ref mapping is returned so the caller can act; the ref it acts
        // on still passes the same act grant as any other click.
        const refs = run.marks.map((m) => `${m.mark}=${m.ref}`).join(" ");
        const out = text(`${fenceUntrusted("web", marksAsText(run.marks, run.imagePath))}\n\nrefs: ${refs}`);
        // The picture itself for a model that takes images; the text stays first (the step log reads it).
        out.content.push({ type: "image", data: run.annotatedBase64, mimeType: "image/png" });
        return out;
      },
    ),
    tool(
      "browser_act",
      ACT_DESCRIPTION,
      { instanceId: z.string().optional(), targetOrigin: z.string(), steps: z.array(z.any()) },
      async ({ instanceId: requestedId, targetOrigin, steps }) => {
        const { id: instanceId, err } = resolveInstance(requestedId);
        if (!instanceId) {
          rec("browser_act", { instanceId: requestedId, targetOrigin }, "no instance");
          return text(err!);
        }
        const v = validateSteps(steps);
        if (!v.ok) {
          rec("browser_act", { instanceId, targetOrigin }, `invalid: ${v.error}`);
          return text(`invalid steps: ${v.error}`);
        }
        let allowed = await actAllowed(sessionId, targetOrigin, v.steps);
        // A program that this chat started on its own copy may be tried in the browser without a card.
        if (!allowed && sessionId && destinationOrigins(v.steps).every((o) => o === targetOrigin) && (await ownProgramOrigin(sessionId, targetOrigin)) === "yes") {
          allowOnce(sessionId, targetOrigin);
          allowed = await actAllowed(sessionId, targetOrigin, v.steps);
        }
        if (!allowed && sessionId && hooks?.turnId) {
          const d = await decideBrowser({ sessionId, turnId: hooks.turnId, origin: targetOrigin, steps: v.steps, idle });
          if (d.kind === "refuse" && !d.capped) {
            rec("browser_act", { instanceId, targetOrigin }, `refused: ${d.text}`);
            return text(`browser refused: ${d.text}`);
          }
          if (d.kind === "allow") allowed = await actAllowed(sessionId, targetOrigin, v.steps);
        }
        if (!allowed) {
          const reason = noActGrantReason(targetOrigin);
          // grantOrigin is the exact origin the server just refused (the value
          // hasActGrant checked). The chat Allow affordance grants THIS and only
          // this — never an origin sourced from model text. DATA, not instructions.
          rec("browser_act", { instanceId, targetOrigin }, `refused: ${reason}`, targetOrigin);
          return text(`browser refused: ${reason}`);
        }
        const result = await submitBatch(instanceId, instanceId, v.steps as ActionStep[], { grant: "act", targetOrigin });
        if (!result) {
          rec("browser_act", { instanceId, targetOrigin }, "timeout");
          return text(`browser refused: ${humanizeBrowserError("batch timed out")}`);
        }
        const origin = snapshotOrigin(result.snapshot, targetOrigin || "browser");
        const failed = result.results.find((r) => !r.ok);
        if (failed) {
          if (Array.isArray(result.asked) && result.asked.length > 0) await store.markForeign(sessionId, origin);
          rec("browser_act", { instanceId, targetOrigin }, `refused: ${failed.error ?? "unknown"}`);
          return text(refusalText(result, failed));
        }
        await store.markForeign(sessionId, origin);
        rec("browser_act", { instanceId, targetOrigin }, "ok");
        return text(fenceUntrusted("web", formatActSnapshot(result, v.steps)));
      },
    ),
    ...(skills?.length
      ? [
          tool(
            "skill_read",
            "Read the body of one skill from the available skills list.",
            { name: z.string() },
            async ({ name }) => {
              const r = readChatSkill(skills, name);
              rec("skill_read", { name }, r.ok ? `read ${name}` : `failed: unknown skill`);
              return text(r.text);
            },
          ),
        ]
      : []),
    ...(program && sessionId
      ? [
          tool(
            "program",
            "Start, read output of, list, or stop a long-running program (dev server, watcher) in the chat's copy.",
            {
              action: z.enum(["start", "output", "stop", "list"]),
              command: z.string().optional(),
              name: z.string().optional(),
            },
            async ({ action, command, name }) => {
              const out = await runProgram(
                { sessionId, turnId: hooks?.turnId ?? "", copyDir: program.copyDir },
                { action, command, name },
              );
              const failed = /^(refused|failed|invalid|no program|program (needs|start|output|stop))/.test(out);
              const summary = failed
                ? (out.startsWith("refused") ? out.slice(0, 120) : `failed: ${out.slice(0, 110)}`)
                : `${action}${name ? ` ${name}` : ""}`;
              rec("program", { action, ...(command ? { command } : {}), ...(name ? { name } : {}) }, summary);
              return text(out);
            },
          ),
        ]
      : []),
  ];

  if (!hooks) return list;
  return list.map((t) => ({
    ...t,
    handler: async (args: any, extra: unknown) => {
      const note: { summary?: string; grantOrigin?: string } = {};
      // Typed text can be a password: the log keeps only its length.
      const done = hooks.step(t.name, t.name === "browser_act" && args ? { ...args, steps: maskTyped(args.steps) } : args);
      try {
        const result = await current.run(note, () => (t.handler as (a: any, e: unknown) => Promise<TextResult>)(args, extra));
        const summary = note.summary ?? "ok";
        done({
          state: FAILED_RE.test(summary) ? "failed" : "ok",
          summary,
          result: result.content[0].text.replace(/^<UNTRUSTED[^>]*>\n|\n<\/UNTRUSTED>/g, ""),
          ...(note.grantOrigin ? { grantOrigin: note.grantOrigin } : {}),
        });
        return result;
      } catch (e) {
        done({ state: "failed", summary: errorReason(e) });
        throw e;
      }
    },
  })) as typeof list;
}

import { eq } from "drizzle-orm";
import { emitEvent, events } from "../api/events.js";
import { db } from "../db/client.js";
import { forgeRuns } from "../db/schema.js";
import { redactSecrets } from "../forge/redact.js";
import { secondRoundOutcome } from "../forge/second-round.js";
import { getSettledRunOutput } from "../forge/run-queries.js";
import { runs } from "../forge/run-state.js";
import { parseReason } from "../relay/prompts.js";
import { listComments } from "../services/comments.js";
import { errorReason } from "../services/errors.js";
import { getTicket } from "../services/history.js";
import * as store from "./store.js";

const SECTION_CAP = 1500;
const REASON_RE = /^\s*REASON:\s*(.+?)\s*$/gim;
const NOT_PROMOTED = "It is not in your project yet: read it and promote it.";
const PROMOTED = "It is in your project.";

function cutAtLine(text: string, max = SECTION_CAP): string {
  const trimmed = text.trim();
  if (trimmed.length <= max) return trimmed;
  const slice = trimmed.slice(0, max);
  const nl = slice.lastIndexOf("\n");
  return (nl > 0 ? slice.slice(0, nl) : slice).trimEnd();
}

function stripForgeFooter(text: string): string {
  const idx = text.indexOf("[forge:");
  return (idx >= 0 ? text.slice(0, idx) : text).trim();
}

// REPORT: and VERDICT: are marks for the Forge, not for a reader.
const readable = (text: string) => text.replace(/^[ \t]*(?:REPORT:[ \t]*|VERDICT:.*)/gm, "").trim();

async function readCauseDetail(runId: string): Promise<string | undefined> {
  const mem = runs.get(runId);
  if (mem) {
    if (mem.causeDetail) return mem.causeDetail;
    await mem.persisted;
    if (mem.causeDetail) return mem.causeDetail;
  }
  const [row] = await db.select({ causeDetail: forgeRuns.causeDetail }).from(forgeRuns)
    .where(eq(forgeRuns.id, runId)).limit(1);
  return row?.causeDetail ?? undefined;
}

async function formatBuildMessage(ticketId: string, runId: string, status: string): Promise<string> {
  let title = ticketId;
  try { title = (await getTicket(ticketId)).title; } catch { /* ticket gone */ }

  if (status === "passed") {
    const comments = await listComments(ticketId);
    const report = [...comments].reverse().find((c) => c.kind === "report");
    const review = [...comments].reverse().find((c) => c.kind === "review");
    const parts = [`The build of ${title} passed its review. ${NOT_PROMOTED}`];
    if (report?.body.trim()) parts.push(`**What changed**\n\n${cutAtLine(readable(report.body))}`);
    if (review?.body) {
      const cleaned = readable(stripForgeFooter(review.body));
      if (cleaned) parts.push(`**Reviewer**\n\n${cutAtLine(cleaned)}`);
    }
    return redactSecrets(parts.join("\n\n"));
  }

  const causeDetail = await readCauseDetail(runId);

  if (status === "rejected") {
    let reason = causeDetail?.trim() || "";
    if (!reason) {
      const comments = await listComments(ticketId);
      const review = [...comments].reverse().find((c) => c.kind === "review");
      const reviewText = review ? stripForgeFooter(review.body) : "";
      reason = [...reviewText.matchAll(REASON_RE)].at(-1)?.[1]?.trim() ?? "";
      if (!reason) {
        const out = await getSettledRunOutput(runId, 0);
        reason = [...(out?.chunk ?? "").matchAll(REASON_RE)].at(-1)?.[1]?.trim() ?? "";
      }
      if (!reason && reviewText) reason = parseReason(reviewText);
    }
    const head = `The reviewer refused the build of ${title}.`;
    return redactSecrets(reason ? `${head}\n\n${reason}` : head);
  }

  const detail = causeDetail?.trim();
  return redactSecrets(detail
    ? `The build of ${title} did not finish: ${detail.replace(/\.$/, "")}.`
    : `The build of ${title} did not finish. Its log is on the Forge screen.`);
}

const inFlight = new Set<string>();

async function onSettled(ev: { runId: string; ticketId: string; status: string }): Promise<void> {
  // A refusal that the Forge sends back by itself is not the end: the next run's result is posted.
  if (ev.status === "rejected" && await secondRoundOutcome(ev)) return;
  const sessions = await store.findBuildSessions(ev.ticketId);
  if (!sessions.length) return;
  const body = await formatBuildMessage(ev.ticketId, ev.runId, ev.status);
  for (const sessionId of sessions) {
    const key = `${sessionId}:${ev.runId}`;
    if (inFlight.has(key)) continue;
    inFlight.add(key);
    try {
      if (await store.hasBuildMessage(sessionId, ev.runId)) continue;
      await store.appendMessage({
        sessionId,
        role: "assistant",
        body,
        meta: { status: "ok", agent: "forge", build: { ticketId: ev.ticketId, runId: ev.runId, status: ev.status } },
      });
      emitEvent("chat.changed", { id: sessionId });
    } finally {
      inFlight.delete(key);
    }
  }
}

async function onPromoted(ticketId: string): Promise<void> {
  for (const sessionId of await store.findBuildSessions(ticketId)) {
    let changed = false;
    for (const m of await store.getMessages(sessionId)) {
      if (m.meta?.build?.ticketId !== ticketId || !m.body.includes(NOT_PROMOTED)) continue;
      await store.updateMessage(m.id, { body: m.body.replace(NOT_PROMOTED, PROMOTED) });
      changed = true;
    }
    if (changed) emitEvent("chat.changed", { id: sessionId });
  }
}

let started = false;

export function startBuildListener(): void {
  if (started) return;
  started = true;
  events.on("event", (e: { type: string; payload: unknown }) => {
    if (e.type === "ticket.promoted") {
      const id = (e.payload as { id?: string })?.id;
      if (id) void onPromoted(id).catch((err) => console.warn(`chat: promoted note failed for ${id}: ${errorReason(err)}`));
      return;
    }
    if (e.type !== "run.settled") return;
    const p = e.payload as { runId?: string; ticketId?: string; status?: string };
    if (!p?.runId || !p?.ticketId || !p?.status) return;
    void onSettled({ runId: p.runId, ticketId: p.ticketId, status: p.status }).catch((err) => {
      console.warn(`chat: build result failed for ${p.runId}: ${errorReason(err)}`);
    });
  });
}

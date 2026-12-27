import type { RelayConfig } from "../relay/config.js";
import { splitEffort } from "../relay/effort.js";
import { StaleVersionError } from "../services/errors.js";
import { getTicket } from "../services/history.js";
import { updateTicket } from "../services/tickets.js";
import { pairsForRole } from "./router.js";
import { listRunsWithHistory } from "./run-queries.js";
import { parsePair, startPipeline } from "./runs.js";

export const REWORK_INSTRUCTION =
  "This is a rework pass on an existing sandbox with prior commits. Address ONLY the review " +
  "findings shown above; do not add scope, refactor unrelated code, or re-architect. Keep the diff minimal.";

export type Picks = { planAgent: string; workAgent: string; reviewAgent: string; planModel?: string; workModel?: string; reviewModel?: string };

// Optional agent/model picks for rework/resume. Omitted agents stay "auto" (today's
// behaviour); supplied values get the same shape checks as /forge/pipeline, and
// unknown agent/model names are rejected by startPipeline (caught -> 400).
export function agentPicks(body: Record<string, unknown>): { error: string } | Picks {
  const { planAgent = "auto", workAgent = "auto", reviewAgent = "auto", planModel, workModel, reviewModel } = body;
  for (const [key, val] of Object.entries({ planAgent, workAgent, reviewAgent })) {
    if (typeof val !== "string" || !val) return { error: `${key} must be a non-empty string` };
  }
  for (const [key, val] of Object.entries({ planModel, workModel, reviewModel })) {
    if (val !== undefined && typeof val !== "string") return { error: `${key} must be a string` };
  }
  return { planAgent, workAgent, reviewAgent, planModel, workModel, reviewModel } as Picks;
}

export async function inheritPicks(ticketId: string, body: Record<string, unknown>, statuses: string[], config: RelayConfig): Promise<Record<string, unknown>> {
  const prev = (await listRunsWithHistory(ticketId)).find((r) => statuses.includes(r.status));
  if (!prev) return body;
  const out = { ...body };
  for (const role of ["plan", "work", "review"] as const) {
    if (body[`${role}Agent`] !== undefined || body[`${role}Model`] !== undefined) continue;
    const { agent, model } = parsePair(prev.agents[role]);
    const { model: bareModel, effort } = splitEffort(model);
    const pair = pairsForRole(config, role).find((p) => p.agent === agent && p.model?.toLowerCase() === bareModel?.toLowerCase());
    if (pair) { out[`${role}Agent`] = pair.agent; out[`${role}Model`] = effort ? `${pair.model ?? ""}#${effort}` : pair.model; }
  }
  return out;
}

// Puts a refused or passed ticket back to work. startPipeline's resumeStage "work"
// needs the ticket in_progress, so it is moved there first and reverted if the start
// fails. The caller posts the findings comment (it is the newest review).
// auto: a round VibeOps starts by itself, for the ticket as it was when that was decided.
export async function sendBack(
  actorId: string, config: RelayConfig, ticketId: string, picks: Picks, findings: string, auto?: { round: number; version: number },
): Promise<{ runId: string; doctorWarnings: string[] }> {
  let ticket = await getTicket(ticketId);
  if (auto && ticket.version !== auto.version) throw new StaleVersionError(auto.version, ticket.version);
  const prevStatus = ticket.status;
  if (prevStatus !== "in_progress") ticket = await updateTicket(actorId, ticketId, ticket.version, { status: "in_progress" });
  try {
    return await startPipeline(actorId, config, {
      ticketId, ...picks,
      resumeStage: "work",
      extraPrompt: `${REWORK_INSTRUCTION}\nThe newest review is a checkpoint FAIL that supersedes any earlier PASS.`,
      operatorNotes: `This round was sent back with these points. They are its scope: the report need not repeat ticket points that are not named here.\n${findings}`,
      autoRound: auto?.round,
    });
  } catch (e) {
    if (prevStatus !== "in_progress") await updateTicket(actorId, ticketId, ticket.version, { status: prevStatus }).catch(() => {});
    throw e;
  }
}

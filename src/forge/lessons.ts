import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveNote, updateNote, listNotes } from "../services/notes.js";
import { listActors } from "../services/actors.js";
import { getSetting } from "../services/settings.js";
import { redactSecrets } from "./redact.js";
import { StaleVersionError, NotFoundError, ConflictError, errorReason } from "../services/errors.js";
import { createEndpointTracker } from "./endpoint-status.js";
import { loadRelayConfig, resolveCmd } from "../relay/config.js";
import { runAgent } from "../relay/dispatch.js";
import { fenceUntrusted, UNTRUSTED_CLAUSE } from "../relay/prompts.js";

const tracker = createEndpointTracker("lesson writer", "forge.lessons.agent / forge.lessons.model", "agent");
export const getLessonsEndpointStatus = tracker.status;
export const resetLessonsEndpointStatus = tracker.reset;

const LESSONS_TITLE = "prompt-lessons";
const CANDIDATES_TITLE = "prompt-lessons-candidates";
export const LESSONS_CAP = 1500;

// Only an admin-authored note counts: a member key can save a note with the same
// title, and that text would otherwise be injected as "follow these" rules.
async function findNote(title: string, projectId: string) {
  const adminIds = (await listActors()).filter((a) => a.role === "admin").map((a) => a.id);
  const [note] = await listNotes({ scope: "project", refId: projectId, title, actorIds: adminIds, limit: 1 });
  return note;
}

export async function getLessons(projectId: string): Promise<string> {
  const note = await findNote(LESSONS_TITLE, projectId);
  return note?.body ?? "";
}

export async function getCandidates(projectId: string): Promise<string[]> {
  const note = await findNote(CANDIDATES_TITLE, projectId);
  if (!note?.body) return [];
  return note.body.split("\n").filter((l) => l.trim() !== "");
}

export function capLessons(text: string, cap = LESSONS_CAP): string {
  const lines = text.split("\n");
  while (lines.length && lines.join("\n").length > cap) lines.shift();
  return lines.join("\n");
}

async function upsertNote(actorId: string, projectId: string, title: string, body: string): Promise<void> {
  const existing = await findNote(title, projectId);
  if (!existing) {
    await saveNote(actorId, { body, scope: "project", refId: projectId, title });
    return;
  }
  try {
    await updateNote(actorId, existing.id, existing.version, { body });
  } catch (e) {
    if (!(e instanceof StaleVersionError)) throw e;
    const fresh = await findNote(title, projectId);
    if (!fresh) {
      await saveNote(actorId, { body, scope: "project", refId: projectId, title });
      return;
    }
    await updateNote(actorId, fresh.id, fresh.version, { body });
  }
}

// Redact BEFORE capping: capping first can slice a secret in half at the 1500
// boundary, leaving a partial credential that no longer matches redactSecrets'
// patterns and slips through unredacted.
// Capping drops whole oldest lines from the top so no line is cut mid-line.
async function writeNote(actorId: string, projectId: string, title: string, text: string): Promise<void> {
  const capped = capLessons(redactSecrets(text));
  if (!capped) return;
  try {
    await upsertNote(actorId, projectId, title, capped);
  } catch (e) {
    console.warn(`forge: failed to update ${title} note:`, errorReason(e));
  }
}

export async function setLessons(actorId: string, projectId: string, text: string): Promise<void> {
  await writeNote(actorId, projectId, LESSONS_TITLE, text);
}

export function lessonsClause(lessons: string): string {
  if (!lessons) return "";
  return `\n\nPrompting lessons learned (follow these):\n${lessons}`;
}

export type HarvestContext = {
  projectId: string;
  ticketTitle: string;
  status: string;
  verdict?: string;
  reviewFindings?: string;
  checkOutput?: string;
  changedFiles?: string[];
  reviewer?: string; // "agent" or "agent:model" of the lane that reviewed the run
};

export async function harvestLessons(actorId: string, ctx: HarvestContext): Promise<string | undefined> {
  if (!ctx.reviewFindings && !ctx.checkOutput) return undefined;

  // Findings stay with the lane that already saw them unless the owner names one.
  const set = await getSetting("forge.lessons.agent");
  const [reviewAgent, ...reviewModel] = (ctx.reviewer ?? "").split(":");
  const agentName = set || reviewAgent;
  const model = set
    ? (await getSetting("forge.lessons.model")) || "gemini-4-hydrogen-low"
    : reviewModel.join(":") || undefined;
  const target = model ? `${agentName}:${model}` : agentName;
  if (!agentName) {
    tracker.fail("review lane", "the lane that reviewed the run is not known");
    return undefined;
  }

  let agent: ReturnType<typeof loadRelayConfig>["agents"][string];
  try {
    const config = loadRelayConfig(process.env.VIBEOPS_RELAY_CONFIG);
    const agentDef = config.agents[agentName];
    if (!agentDef) {
      tracker.fail(target, "agent not in relay config");
      return undefined;
    }
    agent = { ...agentDef, cmd: resolveCmd(agentDef, model), timeoutMs: 120_000 };
  } catch (e) {
    tracker.fail(target, (e as Error).message);
    return undefined;
  }

  const prompt = [
    `Ticket: ${ctx.ticketTitle}`,
    ctx.reviewFindings ? fenceUntrusted("review-findings", ctx.reviewFindings.slice(0, 4000)) : "",
    ctx.checkOutput ? fenceUntrusted("failing-checks", ctx.checkOutput.slice(-1500)) : "",
    ctx.changedFiles?.length ? fenceUntrusted("changed-files", ctx.changedFiles.join("\n")) : "",
    UNTRUSTED_CLAUSE,
    "Reply with exactly one line and nothing else: RULE: <one generalisable rule, max 200 chars>",
  ].filter(Boolean).join("\n\n");

  const cwd = mkdtempSync(join(tmpdir(), "vibeops-lessons-"));
  let res: { ok: boolean; output: string };
  try {
    res = await runAgent(agent, prompt, cwd, undefined, undefined, undefined, model);
  } catch (e) {
    tracker.fail(target, (e as Error).message);
    return undefined;
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }

  if (!res.ok) {
    tracker.fail(target, res.output.slice(0, 200));
    return undefined;
  }
  tracker.ok(target);

  const match = res.output.match(/^\s*RULE:\s*(.+?)\s*$/im);
  if (!match) return undefined;

  const cleanLesson = match[1].replace(/^[-*•\s]+/, "").trim().slice(0, 200).trim();
  if (cleanLesson.length < 5 || cleanLesson.startsWith("<")) return undefined;

  try {
    const live = await getLessons(ctx.projectId);
    if (live.includes(cleanLesson)) return cleanLesson;

    const candidates = await getCandidates(ctx.projectId);
    if (candidates.some((c) => c.includes(cleanLesson))) return cleanLesson;

    const updated = candidates.length ? `${candidates.join("\n")}\n- ${cleanLesson}` : `- ${cleanLesson}`;
    await writeNote(actorId, ctx.projectId, CANDIDATES_TITLE, updated);
    return cleanLesson;
  } catch {
    return undefined;
  }
}

export async function promoteCandidate(
  actorId: string,
  projectId: string,
  index: number,
  expectLine?: string,
): Promise<{ line: string; live: string; candidates: string[] }> {
  const candidates = await getCandidates(projectId);
  if (!Number.isInteger(index) || index < 0 || index >= candidates.length) {
    throw new NotFoundError(`candidate index ${index} out of range`);
  }
  const line = candidates[index];
  if (expectLine !== undefined && expectLine !== line) {
    throw new ConflictError("candidate line mismatch");
  }

  // ponytail: no lock between live and candidates writes; a crash after writing
  // live leaves the line in both notes, which is harmless because harvest dedupes.
  const live = await getLessons(projectId);
  const liveLines = live ? live.split("\n").filter((l) => l.trim() !== "") : [];
  const nextLive = liveLines.includes(line)
    ? live
    : capLessons(live ? `${live}\n${line}` : line);
  if (nextLive !== live) {
    await upsertNote(actorId, projectId, LESSONS_TITLE, nextLive);
  }

  const nextCandidates = candidates.filter((_, i) => i !== index);
  await upsertNote(actorId, projectId, CANDIDATES_TITLE, nextCandidates.join("\n"));
  return { line, live: nextLive, candidates: nextCandidates };
}

export async function rejectCandidate(
  actorId: string,
  projectId: string,
  index: number,
  expectLine?: string,
): Promise<{ line: string; candidates: string[] }> {
  const candidates = await getCandidates(projectId);
  if (!Number.isInteger(index) || index < 0 || index >= candidates.length) {
    throw new NotFoundError(`candidate index ${index} out of range`);
  }
  const line = candidates[index];
  if (expectLine !== undefined && expectLine !== line) {
    throw new ConflictError("candidate line mismatch");
  }

  const nextCandidates = candidates.filter((_, i) => i !== index);
  await upsertNote(actorId, projectId, CANDIDATES_TITLE, nextCandidates.join("\n"));
  return { line, candidates: nextCandidates };
}


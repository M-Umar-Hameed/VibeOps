import { saveNote, updateNote, listNotes } from "../services/notes.js";
import { redactSecrets } from "./redact.js";
import { StaleVersionError } from "../services/errors.js";
import { createEndpointTracker } from "./endpoint-status.js";

const tracker = createEndpointTracker("lesson harvester", "VIBEOPS_LESSONS_ENDPOINT");
export const getLessonsEndpointStatus = tracker.status;
export const resetLessonsEndpointStatus = tracker.reset;

const LESSONS_TITLE = "prompt-lessons";
export const LESSONS_CAP = 1500;

async function findNote(title: string, projectId: string) {
  const rows = await listNotes({ scope: "project", refId: projectId, limit: 200 });
  return rows.find((n) => n.title === title);
}

export async function getLessons(projectId: string): Promise<string> {
  const note = await findNote(LESSONS_TITLE, projectId);
  return note?.body ?? "";
}

export function capLessons(text: string, cap = LESSONS_CAP): string {
  const lines = text.split("\n");
  while (lines.length && lines.join("\n").length > cap) lines.shift();
  return lines.join("\n");
}

// Redact BEFORE capping: capping first can slice a secret in half at the 1500
// boundary, leaving a partial credential that no longer matches redactSecrets'
// patterns and slips through unredacted.
// Capping drops whole oldest lines from the top so no line is cut mid-line.
async function writeNote(actorId: string, projectId: string, title: string, text: string): Promise<void> {
  const capped = capLessons(redactSecrets(text));
  if (!capped) return;
  try {
    const existing = await findNote(title, projectId);
    if (!existing) {
      await saveNote(actorId, { body: capped, scope: "project", refId: projectId, title });
      return;
    }
    try {
      await updateNote(actorId, existing.id, existing.version, { body: capped });
    } catch (e) {
      if (!(e instanceof StaleVersionError)) throw e;
      const fresh = await findNote(title, projectId);
      if (!fresh) {
        await saveNote(actorId, { body: capped, scope: "project", refId: projectId, title });
        return;
      }
      await updateNote(actorId, fresh.id, fresh.version, { body: capped });
    }
  } catch (e) {
    console.warn(`forge: failed to update ${title} note:`, (e as Error).message);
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
};

export async function harvestLessons(actorId: string, ctx: HarvestContext): Promise<string | undefined> {
  if (!ctx.reviewFindings && !ctx.checkOutput) return undefined;

  const endpoint = process.env.VIBEOPS_LESSONS_ENDPOINT || "http://127.0.0.1:8086/v1/completions";
  const prompt = [
    "Task: Fix unit tests for auth middleware",
    "Findings: Critical: verifyToken not exported",
    "Rule: Always export helper functions required by unit tests.",
    "",
    "Task: Support stream rollback in chat",
    "Findings: Critical: missing message rollback on error",
    "Rule: Always restore previous state on streaming failures.",
    "",
    `Task: ${ctx.ticketTitle}`,
    ctx.reviewFindings ? `Findings: ${ctx.reviewFindings.slice(0, 300).replace(/\r?\n/g, " ")}` : "",
    ctx.checkOutput ? `Failing checks: ${ctx.checkOutput.slice(0, 200).replace(/\r?\n/g, " ")}` : "",
    "Rule:",
  ].filter(Boolean).join("\n");

  let res: Response;
  try {
    res = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        prompt,
        max_tokens: 30,
        temperature: 0.1,
        stop: ["\n", "Task:", "Findings:"],
      }),
      signal: AbortSignal.timeout(4000),
    });
  } catch (e) {
    tracker.fail(endpoint, (e as Error).message);
    return undefined;
  }

  if (!res.ok) {
    tracker.fail(endpoint, `HTTP ${res.status}`);
    return undefined;
  }
  tracker.ok(endpoint);

  try {
    const data = await res.json() as { choices?: { text?: string }[] };
    const text = (data.choices?.[0]?.text || "").trim();
    if (!text || text.length < 5) return undefined;

    const cleanLesson = text.replace(/^[-*•\s]+/, "").trim();
    const existing = await getLessons(ctx.projectId);
    if (existing.includes(cleanLesson)) return cleanLesson;

    const updated = existing ? `${existing}\n- ${cleanLesson}` : `- ${cleanLesson}`;
    await setLessons(actorId, ctx.projectId, updated);
    return cleanLesson;
  } catch {
    return undefined;
  }
}


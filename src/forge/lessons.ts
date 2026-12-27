import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveNote, updateNote, listNotes } from "../services/notes.js";
import { listActors } from "../services/actors.js";
import { getSetting } from "../services/settings.js";
import { redactSecrets } from "./redact.js";
import { StaleVersionError, NotFoundError, ConflictError, ValidationError, errorReason } from "../services/errors.js";
import { createEndpointTracker } from "./endpoint-status.js";
import { loadRelayConfig, resolveCmd } from "../relay/config.js";
import { runAgent } from "../relay/dispatch.js";
import { fenceUntrusted, UNTRUSTED_CLAUSE } from "../relay/prompts.js";
import { getEmbedder } from "../knowledge/embedder.js";

const tracker = createEndpointTracker("lesson writer", "forge.lessons.agent / forge.lessons.model", "agent");
export const getLessonsEndpointStatus = tracker.status;
export const resetLessonsEndpointStatus = tracker.reset;

const LESSONS_TITLE = "prompt-lessons";
const CANDIDATES_TITLE = "prompt-lessons-candidates";
const DECLINED_TITLE = "prompt-lessons-declined";
export const LESSONS_CAP = 1500;
export const PROPOSALS_MAX = 40;
const LESSON_SIM_THRESHOLD = 0.86;

export type LessonFlag = "nohelp" | "removed" | "declined" | "maderoom";
export type LessonEntry = {
  text: string;
  n: number;
  t: string[];
  a: number;
  l: number;
  u?: number;
  x?: LessonFlag;
};

const MARKER_RE = /\s*\[\[([^\]]+)\]\]\s*$/;

export function parseLine(raw: string): LessonEntry {
  const m = raw.match(MARKER_RE);
  const text = (m ? raw.slice(0, m.index) : raw).trim();
  const entry: LessonEntry = { text, n: 1, t: [], a: 0, l: 0 };
  if (!m) return entry;
  for (const part of m[1].trim().split(/\s+/)) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const k = part.slice(0, eq);
    const v = part.slice(eq + 1);
    if (k === "n") {
      const num = parseInt(v, 10);
      if (Number.isInteger(num) && num >= 1) entry.n = num;
    } else if (k === "t" && v) {
      entry.t = v.split(",").filter(Boolean);
    } else if (k === "a") {
      const num = parseInt(v, 10);
      if (Number.isInteger(num) && num >= 0) entry.a = num;
    } else if (k === "l") {
      const num = parseInt(v, 10);
      if (Number.isInteger(num) && num >= 0) entry.l = num;
    } else if (k === "u") {
      const num = parseInt(v, 10);
      if (Number.isInteger(num) && num >= 1) entry.u = num;
    } else if (k === "x" && (v === "nohelp" || v === "removed" || v === "declined" || v === "maderoom")) {
      entry.x = v;
    }
  }
  return entry;
}

export function formatLine(e: LessonEntry): string {
  const parts: string[] = [];
  if (e.n > 1 || e.t.length || e.a > 0 || e.l > 0 || e.u !== undefined || e.x) {
    parts.push(`n=${e.n}`);
  }
  if (e.t.length) parts.push(`t=${e.t.join(",")}`);
  if (e.a > 0) parts.push(`a=${e.a}`);
  if (e.l > 0) parts.push(`l=${e.l}`);
  if (e.u !== undefined) parts.push(`u=${e.u}`);
  if (e.x) parts.push(`x=${e.x}`);
  return parts.length ? `${e.text} [[${parts.join(" ")}]]` : e.text;
}

export function stripCounts(text: string): string {
  if (!text) return "";
  return text.split("\n").map((l) => l.replace(MARKER_RE, "")).join("\n");
}

function parseEntries(body: string | undefined): LessonEntry[] {
  if (!body) return [];
  return body.split("\n").filter((l) => l.trim() !== "").map(parseLine);
}

function sortProposals(entries: LessonEntry[]): LessonEntry[] {
  return [...entries].sort((a, b) => b.n - a.n);
}

function normalizeWords(s: string): string {
  return s
    .replace(/^[-*•\s]+/, "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function cosine(a: number[], b: number[]): number {
  let dot = 0, na = 0, nb = 0;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (!na || !nb) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

async function findMatchingEntry(candidateText: string, entries: LessonEntry[], waitMs = 3_000): Promise<number> {
  const normCand = normalizeWords(candidateText);
  if (!normCand) return -1;
  const exact = entries.findIndex((e) => normalizeWords(e.text) === normCand);
  if (exact >= 0) return exact;
  if (!entries.length) return -1;
  try {
    const embedder = getEmbedder();
    const clean = (s: string) => s.replace(/^[-*•\s]+/, "").trim();
    const vecs = await embedder.embed([clean(candidateText), ...entries.map((e) => clean(e.text))], "query", waitMs);
    const v0 = vecs[0];
    if (!v0?.length) return -1;
    let bestIdx = -1;
    let bestSim = -1;
    for (let i = 0; i < entries.length; i++) {
      const vi = vecs[i + 1];
      if (!vi?.length) continue;
      const sim = cosine(v0, vi);
      if (sim >= LESSON_SIM_THRESHOLD && sim > bestSim) {
        bestSim = sim;
        bestIdx = i;
      }
    }
    return bestIdx;
  } catch {
    return -1;
  }
}

// Only an admin-authored note counts: a member key can save a note with the same
// title, and that text would otherwise be injected as "follow these" rules.
async function findNote(title: string, projectId: string) {
  const adminIds = (await listActors()).filter((a) => a.role === "admin").map((a) => a.id);
  const [note] = await listNotes({ scope: "project", refId: projectId, title, actorIds: adminIds, limit: 1 });
  return note;
}

export async function getLessons(projectId: string): Promise<string> {
  const note = await findNote(LESSONS_TITLE, projectId);
  return stripCounts(note?.body ?? "");
}

export async function getInUse(projectId: string): Promise<LessonEntry[]> {
  const note = await findNote(LESSONS_TITLE, projectId);
  return parseEntries(note?.body);
}

export async function getProposals(projectId: string): Promise<LessonEntry[]> {
  const note = await findNote(CANDIDATES_TITLE, projectId);
  return sortProposals(parseEntries(note?.body));
}

export async function getCandidates(projectId: string): Promise<string[]> {
  return (await getProposals(projectId)).map((e) => e.text);
}

export function capLessons(text: string, cap = LESSONS_CAP): string {
  const lines = text.split("\n");
  while (lines.length && stripCounts(lines.join("\n")).length > cap) lines.shift();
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
  ticketId?: string;
  external?: boolean;
  ticketTitle: string;
  status: string;
  verdict?: string;
  reviewFindings?: string;
  checkOutput?: string;
  changedFiles?: string[];
  reviewer?: string; // "agent" or "agent:model" of the lane that reviewed the run
};

function shortTicketId(id?: string): string | undefined {
  if (!id) return undefined;
  const s = id.replace(/[^a-zA-Z0-9]/g, "").slice(0, 8);
  return s || undefined;
}

async function isAutoEnabled(): Promise<boolean> {
  return (await getSetting("forge.lessons.auto")) !== "false";
}

function enforceProposalCap(list: LessonEntry[], incoming: LessonEntry): LessonEntry[] {
  if (list.length < PROPOSALS_MAX) return [...list, incoming];
  let dropIdx = -1;
  let oldestL = Infinity;
  for (let i = 0; i < list.length; i++) {
    if (list[i].n === 1 && list[i].l < oldestL) {
      oldestL = list[i].l;
      dropIdx = i;
    }
  }
  if (dropIdx < 0) {
    console.warn("forge: prompt-lessons-candidates is full with repeated rules; dropping new proposal");
    return list;
  }
  const next = list.filter((_, i) => i !== dropIdx);
  next.push(incoming);
  return next;
}

async function writeProposals(actorId: string, projectId: string, entries: LessonEntry[]): Promise<LessonEntry[]> {
  const sorted = sortProposals(entries.map((e) => ({ ...e, text: redactSecrets(e.text) })));
  await upsertNote(actorId, projectId, CANDIDATES_TITLE, sorted.map(formatLine).join("\n"));
  return sorted;
}

async function writeInUse(actorId: string, projectId: string, entries: LessonEntry[]): Promise<LessonEntry[]> {
  const redacted = entries.map((e) => ({ ...e, text: redactSecrets(e.text) }));
  await upsertNote(actorId, projectId, LESSONS_TITLE, redacted.map(formatLine).join("\n"));
  return redacted;
}

async function getDeclined(projectId: string): Promise<LessonEntry[]> {
  const note = await findNote(DECLINED_TITLE, projectId);
  return parseEntries(note?.body);
}

async function addDeclined(actorId: string, projectId: string, line: string): Promise<void> {
  const clean = redactSecrets(stripCounts(line)).trim();
  if (!clean) return;
  const existing = await getDeclined(projectId);
  const next = capLessons(existing.length ? `${existing.map((e) => e.text).join("\n")}\n${clean}` : clean);
  if (next) await upsertNote(actorId, projectId, DECLINED_TITLE, next);
}

export type SightingOutcome = "added" | "counted_proposal" | "counted_in_use" | "auto_promoted" | "nohelp_demoted" | "dropped_full";

export async function recordSighting(
  actorId: string,
  projectId: string,
  rawLesson: string,
  opts: { ticketId?: string; external?: boolean; now?: number } = {},
): Promise<SightingOutcome> {
  const now = opts.now ?? Date.now();
  const external = !!opts.external;
  const tid = shortTicketId(opts.ticketId);
  const clean = redactSecrets(stripCounts(rawLesson)).replace(/^[-*•\s]+/, "").trim().slice(0, 200).trim();
  const line = `- ${clean}`;

  const [inUse, proposals, declined] = await Promise.all([
    getInUse(projectId),
    getProposals(projectId),
    getDeclined(projectId),
  ]);

  const inUseIdx = await findMatchingEntry(line, inUse);
  if (inUseIdx >= 0) {
    const entry = { ...inUse[inUseIdx], a: inUse[inUseIdx].a + 1, l: now };
    if (!external && entry.a >= 3) {
      const nextInUse = inUse.filter((_, i) => i !== inUseIdx);
      const demoted: LessonEntry = { text: entry.text, n: entry.n, t: [], a: 0, l: now, x: "nohelp" };
      const nextProposals = enforceProposalCap(proposals, demoted);
      await writeInUse(actorId, projectId, nextInUse);
      await writeProposals(actorId, projectId, nextProposals);
      return "nohelp_demoted";
    }
    const nextInUse = inUse.map((e, i) => (i === inUseIdx ? entry : e));
    await writeInUse(actorId, projectId, nextInUse);
    return "counted_in_use";
  }

  const propIdx = await findMatchingEntry(line, proposals);
  if (propIdx >= 0) {
    const prev = proposals[propIdx];
    const t = [...prev.t];
    if (!external && tid && !t.includes(tid)) t.push(tid);
    const updated: LessonEntry = { ...prev, text: !external && !prev.t.length && !prev.x ? line : prev.text, n: prev.n + 1, t, l: now };

    if (!external && !updated.x && updated.t.length >= 2 && (await isAutoEnabled())) {
      const promoted: LessonEntry = { text: updated.text, n: updated.n, t: updated.t, a: 0, l: now, u: updated.n };
      const nextInUse = [...inUse];
      let nextProposals = proposals.filter((_, i) => i !== propIdx);

      // Evict the least-recently-seen in-use rule(s) until the new rule fits under LESSONS_CAP.
      while (
        nextInUse.length > 0 &&
        stripCounts([...nextInUse.map((e) => e.text), promoted.text].join("\n")).length > LESSONS_CAP
      ) {
        let oldestIdx = 0;
        for (let i = 1; i < nextInUse.length; i++) {
          if (nextInUse[i].l < nextInUse[oldestIdx].l) oldestIdx = i;
        }
        const [evicted] = nextInUse.splice(oldestIdx, 1);
        nextProposals = enforceProposalCap(nextProposals, {
          text: evicted.text,
          n: evicted.n,
          t: [],
          a: 0,
          l: evicted.l,
          x: "maderoom",
        });
      }
      nextInUse.push(promoted);
      await writeInUse(actorId, projectId, nextInUse);
      await writeProposals(actorId, projectId, nextProposals);
      return "auto_promoted";
    }

    const nextProposals = proposals.map((e, i) => (i === propIdx ? updated : e));
    await writeProposals(actorId, projectId, nextProposals);
    return "counted_proposal";
  }

  const matchedDeclined = (await findMatchingEntry(line, declined)) >= 0;
  const incoming: LessonEntry = {
    text: line,
    n: 1,
    t: !external && tid ? [tid] : [],
    a: 0,
    l: now,
    ...(matchedDeclined ? { x: "declined" as const } : {}),
  };
  const nextProposals = enforceProposalCap(proposals, incoming);
  if (nextProposals === proposals) return "dropped_full";
  await writeProposals(actorId, projectId, nextProposals);
  return "added";
}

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
    await recordSighting(actorId, ctx.projectId, cleanLesson, {
      ticketId: ctx.ticketId,
      external: ctx.external,
    });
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
  text?: string,
): Promise<{ line: string; live: string; candidates: string[] }> {
  const proposals = await getProposals(projectId);
  if (!Number.isInteger(index) || index < 0 || index >= proposals.length) {
    throw new NotFoundError(`candidate index ${index} out of range`);
  }
  const entry = proposals[index];
  if (expectLine !== undefined && expectLine !== entry.text) {
    throw new ConflictError("candidate line mismatch");
  }

  let finalLine = entry.text;
  if (text !== undefined) {
    const cleaned = redactSecrets(stripCounts(text)).replace(/^[-*•\s]+/, "").trim();
    if (cleaned.length < 5 || cleaned.length > 200) {
      throw new ValidationError("Lesson must be between 5 and 200 characters.");
    }
    finalLine = `- ${cleaned}`;
  }

  const inUse = await getInUse(projectId);
  const alreadyLive = inUse.some((e) => e.text === finalLine);
  let nextInUse = inUse;
  if (!alreadyLive) {
    const strippedNext = stripCounts([...inUse.map((e) => e.text), finalLine].join("\n"));
    if (strippedNext.length > LESSONS_CAP) {
      throw new ConflictError("Remove one first.");
    }
    nextInUse = [...inUse, { text: finalLine, n: entry.n, t: entry.t, a: 0, l: entry.l || Date.now() }];
    await writeInUse(actorId, projectId, nextInUse);
  }

  const nextProposals = await writeProposals(actorId, projectId, proposals.filter((_, i) => i !== index));
  return {
    line: finalLine,
    live: stripCounts(nextInUse.map(formatLine).join("\n")),
    candidates: nextProposals.map((e) => e.text),
  };
}

export async function rejectCandidate(
  actorId: string,
  projectId: string,
  index: number,
  expectLine?: string,
): Promise<{ line: string; candidates: string[] }> {
  const proposals = await getProposals(projectId);
  if (!Number.isInteger(index) || index < 0 || index >= proposals.length) {
    throw new NotFoundError(`candidate index ${index} out of range`);
  }
  const entry = proposals[index];
  if (expectLine !== undefined && expectLine !== entry.text) {
    throw new ConflictError("candidate line mismatch");
  }

  const nextProposals = await writeProposals(actorId, projectId, proposals.filter((_, i) => i !== index));
  await addDeclined(actorId, projectId, entry.text);
  return { line: entry.text, candidates: nextProposals.map((e) => e.text) };
}

export async function removeInUse(
  actorId: string,
  projectId: string,
  index: number,
  expectLine?: string,
): Promise<{ line: string; live: string; candidates: string[] }> {
  const inUse = await getInUse(projectId);
  if (!Number.isInteger(index) || index < 0 || index >= inUse.length) {
    throw new NotFoundError(`in-use lesson index ${index} out of range`);
  }
  const entry = inUse[index];
  if (expectLine !== undefined && expectLine !== entry.text) {
    throw new ConflictError("in-use lesson line mismatch");
  }

  const nextInUse = inUse.filter((_, i) => i !== index);
  const proposals = await getProposals(projectId);
  const moved: LessonEntry = { text: entry.text, n: entry.n, t: [], a: 0, l: Date.now(), x: "removed" };
  const nextProposals = await writeProposals(actorId, projectId, enforceProposalCap(proposals, moved));
  await writeInUse(actorId, projectId, nextInUse);
  return {
    line: entry.text,
    live: stripCounts(nextInUse.map(formatLine).join("\n")),
    candidates: nextProposals.map((e) => e.text),
  };
}


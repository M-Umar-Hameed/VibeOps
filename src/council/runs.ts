import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import type { RelayConfig } from "../relay/config.js";
import { resolveCmd } from "../relay/config.js";
import { applyEffort } from "../relay/effort.js";
import { pickAgents } from "../forge/router.js";
import { downEngineLanes } from "../forge/runs.js";
import type { ChildProcess } from "node:child_process";
import { runAgent, killTree } from "../relay/invoke.js";
import { composeChairmanPrompt, composePersonaPrompt, parseChairman } from "./personas.js";
import { roleStyle } from "../relay/style.js";
import { getSetting } from "../services/settings.js";
import { redactSecrets } from "../forge/redact.js";
import { ConflictError, NotFoundError } from "../services/errors.js";
import { createTicket } from "../services/tickets.js";
import { stripGateDirectives } from "../forge/policy.js";
import { loadCouncilSessions, saveCouncilSessions } from "./store.js";
import { buildRepoBriefing, resolveContextBudget } from "./briefing.js";
import { estimateTokens } from "../services/usage.js";
import { projectExists, projectWorkdir } from "../services/projects.js";
import { repoIndexed, searchKnowledge } from "../services/knowledge.js";

type Session = {
  id: string;
  prompt: string;
  projectId?: string;
  status: "running" | "awaiting-answers" | "decided" | "consumed" | "failed" | "stopped";
  round: number;
  output: string;
  believer?: string;
  investor?: string;
  skeptic?: string;
  personaRounds?: { round: number; believer: string; investor: string; skeptic: string }[];
  qa?: { question: string; answer: string }[];
  verdict?: ReturnType<typeof parseChairman>;
  error?: string;
  startedAt: string;
  finishedAt?: string;
};

const MAX_ACTIVE = 3;
const KEEP_FINISHED = 20;
const OUTPUT_CAP = 400_000;

const sessions = new Map<string, Session>();
// In-memory only: live agent processes per session, for stopCouncil.
const procs = new Map<string, Set<ChildProcess>>();

const stopped = (s: Session) => s.status === "stopped";

function track(session: Session): (child: ChildProcess) => void {
  return (child) => {
    if (stopped(session)) { void killTree(child).catch(() => {}); return; }
    const set = procs.get(session.id) ?? new Set();
    procs.set(session.id, set);
    set.add(child);
    child.once("exit", () => {
      set.delete(child);
      if (set.size === 0 && procs.get(session.id) === set) procs.delete(session.id);
    });
  };
}

function fail(session: Session, e: Error): void {
  procs.delete(session.id);
  if (stopped(session)) return;
  append(session, `\ncouncil error: ${e.message}\n`);
  session.error = redactSecrets(e.message).slice(0, 2000);
  session.status = "failed";
  session.finishedAt = new Date().toISOString();
  persist();
}

export function stopCouncil(id: string) {
  const session = sessions.get(id);
  if (!session) throw new NotFoundError("council not found");
  if (session.status !== "running" && session.status !== "awaiting-answers") {
    throw new ConflictError("council not running");
  }
  session.status = "stopped";
  session.finishedAt = new Date().toISOString();
  append(session, "\ncouncil stopped\n");
  for (const child of procs.get(id) ?? []) void killTree(child).catch(() => {});
  procs.delete(id);
  persist();
  return getCouncil(id);
}

let saved: Promise<void> = Promise.resolve();
function persist(): void {
  // ponytail: whole-map snapshot on each transition; <=23 sessions, negligible.
  // Live console output is excluded — it is ephemeral and can be large.
  const rows = [...sessions.values()].map(({ output, ...s }) => s);
  // One after the other: a server database has several connections, and the older list could be written last.
  saved = saved.then(() => saveCouncilSessions(rows)).catch(() => {});
}

export async function restoreCouncilSessions(list?: Session[]): Promise<void> {
  // `list` overload is for deterministic tests; production loads from the store.
  const rows = (list ?? (await loadCouncilSessions())) as Session[];
  for (const s of rows) {
    if (sessions.has(s.id)) continue;
    // A session still "running" when the process died cannot resume. Report it
    // as failed rather than leaving it running forever. awaiting-answers sessions
    // wait on the human, not on compute, so they survive unchanged.
    if (s.status === "running") {
      s.status = "failed";
      s.finishedAt = s.finishedAt ?? new Date().toISOString();
      s.error = "server restarted while the session was running";
    }
    s.output = "";
    sessions.set(s.id, s);
  }
  persist();
}

function trim(): void {
  const finished = [...sessions.values()].filter((s) => s.status !== "running" && s.status !== "awaiting-answers")
    .sort((a, b) => (b.finishedAt ?? "").localeCompare(a.finishedAt ?? ""));
  for (const s of finished.slice(KEEP_FINISHED)) sessions.delete(s.id);
}

function activeCount(): number {
  return [...sessions.values()].filter((s) => s.status === "running" || s.status === "awaiting-answers").length;
}

function append(session: Session, text: string): void {
  if (session.output.length < OUTPUT_CAP) session.output += redactSecrets(text);
}

export async function startCouncil(
  actorId: string,
  config: RelayConfig,
  opts: { prompt: string; projectId?: string }
): Promise<{ councilId: string }> {
  if (!opts.prompt || opts.prompt.length < 10 || opts.prompt.length > 10000) {
    throw new Error("prompt must be between 10 and 10000 characters");
  }
  if (opts.projectId !== undefined && !(await projectExists(opts.projectId))) {
    throw new NotFoundError("project not found");
  }
  if (activeCount() >= MAX_ACTIVE) {
    throw new ConflictError("too many active council sessions");
  }

  const id = randomUUID();
  const session: Session = {
    id,
    prompt: opts.prompt,
    projectId: opts.projectId,
    status: "running",
    round: 1,
    output: "",
    startedAt: new Date().toISOString(),
  };
  sessions.set(id, session);
  trim();
  persist();

  runCouncilPipeline(session, config).catch((e) => fail(session, e as Error));

  return { councilId: id };
}

async function runPersonas(session: Session, config: RelayConfig): Promise<void> {
  mkdirSync(config.workdir, { recursive: true });
  let briefing = "";
  try {
    const budget = resolveContextBudget(await getSetting("council.contextTokenBudget"));
    if (budget !== 0) {
      const root = (session.projectId ? await projectWorkdir(session.projectId) : null) ?? config.workdir;
      let code: Awaited<ReturnType<typeof searchKnowledge>> = [];
      if (session.projectId && (await repoIndexed(session.projectId))) {
        code = await searchKnowledge(session.prompt, { projectId: session.projectId, limit: 5 }).catch(() => []);
      }
      briefing = await buildRepoBriefing(root, budget, code);
      if (briefing) {
        append(session, `\n=== COUNCIL context (${estimateTokens(briefing.length)} est. tokens from ${root}) ===\n`);
      }
    }
  } catch (e) {
    briefing = "";
    append(session, `\nCOUNCIL briefing skipped: ${(e as Error).message}\n`);
  }
  if (stopped(session)) return;
  const personasPick = pickAgents(config, "cheapest-first", await downEngineLanes(config)).plan;
  const personaAgent = { ...config.agents[personasPick.agent] };
  const personaApplied = applyEffort(personaAgent, personasPick.agent, personasPick.model, resolveCmd(personaAgent, personasPick.model));
  personaAgent.cmd = personaApplied.cmd;
  if (personaApplied.env) personaAgent.env = { ...personaAgent.env, ...personaApplied.env };

  const workdir = config.workdir;

  const runPersona = async (role: "believer" | "investor" | "skeptic") => {
    // On a later round, feed the accumulated Q&A and this role's own prior
    // position so it can concede/maintain. Read happens before any await that
    // overwrites session[role], so concurrent roles do not race.
    const round = session.qa && session.qa.length > 0
      ? { qa: session.qa, priorResponse: session[role] ?? "" }
      : undefined;
    const prompt = composePersonaPrompt(role, session.prompt, round, briefing);
    if (stopped(session)) return;
    let buf = "";
    const res = await runAgent(personaAgent, prompt, workdir, (chunk) => { buf += chunk; }, track(session));
    if (stopped(session)) return;
    // Personas run concurrently; buffer locally and append header+body atomically
    // so the shared console never interleaves roles. Header format is load-bearing.
    append(session, `\n=== COUNCIL ${role} ===\n${buf}`);
    if (!res.ok) throw new Error(`${role} failed: ${res.output}`);
    session[role] = res.output;
  };

  await Promise.all([
    runPersona("believer"),
    runPersona("investor"),
    runPersona("skeptic"),
  ]);
  if (stopped(session)) return;

  session.personaRounds = [...(session.personaRounds ?? []), {
    round: session.round,
    believer: session.believer!,
    investor: session.investor!,
    skeptic: session.skeptic!,
  }];
  persist();
}

async function runCouncilPipeline(session: Session, config: RelayConfig): Promise<void> {
  await runPersonas(session, config);
  await runChairman(session, config);
}

async function runChairman(session: Session, config: RelayConfig): Promise<void> {
  if (stopped(session)) return;
  const chairmanPick = pickAgents(config, "quality-first", await downEngineLanes(config)).plan;
  const chairmanAgent = { ...config.agents[chairmanPick.agent] };
  const chairmanApplied = applyEffort(chairmanAgent, chairmanPick.agent, chairmanPick.model, resolveCmd(chairmanAgent, chairmanPick.model));
  chairmanAgent.cmd = chairmanApplied.cmd;
  if (chairmanApplied.env) chairmanAgent.env = { ...chairmanAgent.env, ...chairmanApplied.env };

  // Chairman output is user-facing (spec, verdict) — humanizer prose.
  const prompt = composeChairmanPrompt({
    idea: session.prompt,
    believer: session.believer!,
    investor: session.investor!,
    skeptic: session.skeptic!,
    qa: session.qa,
  }) + roleStyle("chairman", (await getSetting("agents.commProfile")) ?? "");

  if (stopped(session)) return;
  append(session, `\n=== COUNCIL chairman ===\n`);
  mkdirSync(config.workdir, { recursive: true });
  const res = await runAgent(chairmanAgent, prompt, config.workdir, (chunk) => append(session, chunk), track(session));
  if (stopped(session)) return;
  if (!res.ok) throw new Error(`chairman failed: ${res.output}`);

  session.verdict = parseChairman(res.output);
  if (session.round >= 3 || session.verdict.questions.length === 0) {
    session.status = "decided";
    session.finishedAt = new Date().toISOString();
  } else {
    session.status = "awaiting-answers";
  }
  procs.delete(session.id);
  persist();
}

export async function submitAnswers(councilId: string, config: RelayConfig, answers: string[]): Promise<void> {
  const session = sessions.get(councilId);
  if (!session) throw new NotFoundError("council not found");
  if (session.status !== "awaiting-answers") throw new ConflictError("council not awaiting answers");

  const questions = session.verdict?.questions || [];
  const qa = questions.map((q, i) => ({ question: q, answer: answers[i] || "" }));
  session.qa = [...(session.qa || []), ...qa];
  session.round++;
  session.status = "running";
  persist();

  runPersonas(session, config)
    .then(() => runChairman(session, config))
    .catch((e) => fail(session, e as Error));
}

// A failed session's persona/chairman work already lives in the row; re-run only
// the stage that died instead of restarting and re-paying for completed rounds.
// A personaRounds entry for the current round means personas finished and the
// chairman failed; its absence means personas (this round) never completed.
export async function resumeCouncil(councilId: string, config: RelayConfig): Promise<void> {
  const session = sessions.get(councilId);
  if (!session) throw new NotFoundError("council not found");
  if (session.status !== "failed") {
    throw new ConflictError(
      `council session is ${session.status}; only a failed session can be resumed`,
    );
  }
  if (activeCount() >= MAX_ACTIVE) {
    throw new ConflictError("too many active council sessions");
  }

  const personasDone = (session.personaRounds ?? []).some((r) => r.round === session.round);
  session.status = "running";
  session.finishedAt = undefined;
  session.error = undefined;
  persist();

  const resume = personasDone
    ? runChairman(session, config)
    : runPersonas(session, config).then(() => runChairman(session, config));
  resume.catch((e) => fail(session, e as Error));
}

export async function createTicketFromCouncil(
  actorId: string,
  councilId: string,
  projectId: string,
  force = false,
  requiresVerification = false
): Promise<any> {
  const session = sessions.get(councilId);
  if (!session) throw new NotFoundError("council not found");
  
  if (session.status !== "decided" && !(session.status === "awaiting-answers" && force)) {
    throw new ConflictError("council not decided or awaiting answers");
  }
  
  if (session.verdict?.decision !== "GO" && !force) {
    throw new ConflictError("verdict is not GO and force is not set");
  }

  if (!(await projectExists(projectId))) throw new NotFoundError("project not found");

  const spec = session.verdict?.spec || "";
  const rating = session.verdict?.rating || 0;
  const decision = session.verdict?.decision || "NEEDS-INFO";
  const title = session.verdict?.title || "Untitled";

  const formatPersona = (text?: string) => text ? text.split("\n")[0].trim().substring(0, 100) : "N/A";
  const body = `${spec}\n\n---\nCouncil verdict: ${rating}/10 ${decision} (round ${session.round})\n- Believer: ${formatPersona(session.believer)}\n- Investor: ${formatPersona(session.investor)}\n- Skeptic: ${formatPersona(session.skeptic)}`;  
  const ticket = await createTicket(actorId, { projectId, title, body: stripGateDirectives(body), status: "open", requiresVerification });
  session.status = "consumed";
  session.finishedAt = new Date().toISOString();
  persist();
  return ticket;
}

export function deleteCouncil(id: string): void {
  const session = sessions.get(id);
  if (!session) throw new NotFoundError("council not found");
  if (session.status === "running" || session.status === "awaiting-answers") {
    throw new ConflictError(`council session is ${session.status}; stop it before deleting`);
  }
  sessions.delete(id);
  persist();
}

export function getCouncil(id: string) {
  const session = sessions.get(id);
  if (!session) throw new NotFoundError("council not found");
  const { output, verdict, ...rest } = session;
  return { ...rest, ...(verdict || {}) };
}

export function getCouncilOutput(id: string, after: number) {
  const session = sessions.get(id);
  if (!session) return undefined;
  const from = Math.max(0, Math.min(after, session.output.length));
  return { chunk: session.output.slice(from), next: session.output.length, status: session.status };
}

function previewOf(text: string): string {
  if (text.length <= 80) return text;
  const cut = text.slice(0, 81).lastIndexOf(" ");
  return `${text.slice(0, cut > 0 ? cut : 80)}...`;
}

export function listCouncils() {
  return [...sessions.values()]
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
    .map((s) => ({ id: s.id, status: s.status, round: s.round, startedAt: s.startedAt, promptPreview: previewOf(s.prompt) }));
}

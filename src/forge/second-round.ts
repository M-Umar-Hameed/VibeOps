import { desc, eq } from "drizzle-orm";
import { db } from "../db/client.js";
import { forgeRuns } from "../db/schema.js";
import { loadRelayConfig } from "../relay/config.js";
import { events } from "../api/events.js";
import { listActors } from "../services/actors.js";
import { addComment, listComments } from "../services/comments.js";
import { StaleVersionError, publicMessage } from "../services/errors.js";
import { getTicket } from "../services/history.js";
import { getSetting } from "../services/settings.js";
import { agentPicks, inheritPicks, sendBack } from "./send-back.js";
import { hasActiveRun } from "./run-queries.js";
import { runs } from "./run-state.js";
import { sandboxExists } from "./sandbox.js";

// A refusal the Forge may send back by itself. Stops, limits, time limits, crashes,
// no changes, base conflicts and protected paths are not refusals of the work.
const REFUSAL_CAUSES = new Set(["reviewer", "gate", "acceptance_test", "checks"]);

export type Settled = { runId: string; ticketId: string; status: string };

// forge.secondRounds: how many rounds VibeOps starts by itself after a refusal.
// Unset, malformed or outside 0..3 gives 1.
export function resolveSecondRounds(setting: string | null): number {
  const n = parseInt(setting ?? "", 10);
  return Number.isInteger(n) && n >= 0 && n <= 3 ? n : 1;
}

let stopping = false;
let watching = false;
const decided = new Map<string, Promise<boolean>>();

// Resolves true only when this call started a new run. Memoized per run, so the
// watcher and the chat listener both ask and only one of them starts a round.
export function secondRoundOutcome(ev: Settled): Promise<boolean> {
  let done = decided.get(ev.runId);
  if (!done) {
    done = decideSecondRound(ev).catch((e: Error) => {
      console.warn(`forge: second round check for ${ev.runId} failed: ${e.message}`);
      return false;
    });
    decided.set(ev.runId, done);
  }
  return done;
}

async function decideSecondRound(ev: Settled): Promise<boolean> {
  // settle() emits run.settled before the row is written and the lessons are harvested. The next
  // round starts after both, so it is started with the lesson this refusal produced.
  const live = runs.get(ev.runId);
  await live?.done;
  await live?.harvested;
  if (stopping || ev.status !== "rejected") return false;
  const [run] = await db.select().from(forgeRuns).where(eq(forgeRuns.id, ev.runId)).limit(1);
  if (!run || run.status !== "rejected" || !run.cause || !REFUSAL_CAUSES.has(run.cause)) return false;
  // Only the newest run of the ticket: a run a person started since then takes over.
  const [newest] = await db.select({ id: forgeRuns.id }).from(forgeRuns)
    .where(eq(forgeRuns.ticketId, ev.ticketId)).orderBy(desc(forgeRuns.startedAt)).limit(1);
  if (newest?.id !== ev.runId) return false;
  const ticket = await getTicket(ev.ticketId);
  if (ticket.status !== "planned") return false;
  if (await hasActiveRun(ev.ticketId) || !sandboxExists(ev.ticketId)) return false;

  // The findings are the newest review of this run. Its author started the run.
  const comments = await listComments(ev.ticketId);
  const review = [...comments].reverse().find((c) => c.kind === "review" && c.createdAt.getTime() >= run.startedAt.getTime());
  const actor = (await listActors()).find((a) => a.id === review?.authorId && a.role === "admin" && !a.revoked);
  if (!review || !actor) return false;
  const verdicts = [...review.body.matchAll(/^\s*VERDICT:\s*(PASS|FAIL)\b/gim)];
  if (verdicts.at(-1)?.[1].toUpperCase() !== "FAIL") return false;

  const done = run.autoRound ?? 0;
  if (done >= resolveSecondRounds(await getSetting("forge.secondRounds"))) return false;
  const round = done + 2; // round 1 is the person's start
  try {
    const config = loadRelayConfig(process.env.VIBEOPS_RELAY_CONFIG);
    const picks = agentPicks(await inheritPicks(ev.ticketId, {}, ["rejected"], config));
    if ("error" in picks) throw new Error(picks.error);
    await sendBack(actor.id, config, ev.ticketId, picks, review.body, { round: done + 1, version: ticket.version });
  } catch (e) {
    if (e instanceof StaleVersionError) return false; // somebody closed, changed or started the ticket in the meantime
    await addComment(actor.id, ev.ticketId, `forge: no second round: ${publicMessage(e)}`, "comment").catch(() => {});
    return false;
  }
  await addComment(actor.id, ev.ticketId, `forge: round ${round} by itself, with the points of the review`, "comment").catch(() => {});
  return true;
}

// Live events only, no boot scan: a run that settled while the server was down is not
// started again after a restart.
export function watchSecondRounds(): void {
  if (watching) return;
  watching = true;
  events.on("event", (e: { type: string; payload: unknown }) => {
    if (e.type === "run.settled") void secondRoundOutcome(e.payload as Settled);
  });
}

export function stopSecondRounds(): void {
  stopping = true;
}

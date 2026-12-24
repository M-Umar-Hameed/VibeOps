import type { Actor, Proposal } from "../db/schema.js";
import { stripGateDirectives } from "../forge/policy.js";
import { getTicket } from "../services/history.js";
import { listProjects } from "../services/projects.js";
import type { ToolHooks } from "./tools.js";
import { saveNote } from "../services/notes.js";
import { createTicket } from "../services/tickets.js";
import { ConflictError, NotFoundError, ValidationError } from "../services/errors.js";
import * as store from "./store.js";

export type NewProposal = Omit<Proposal, "state" | "ref">;
export type ChatSink = { sessionId: string; actorId?: string; projectId?: string; propose: (p: NewProposal) => void; step: ToolHooks["step"] };

// A CLI lane stores through MCP, outside the chat tools: while its turn runs, the turn takes the proposal. Keyed by the turn's id.
export const cliSinks = new Map<string, ChatSink>();

// ponytail: a program that cannot send the turn's id is known by the actor of its key only, so others with that key count as the chat while it runs.
export function chatSink(turn: string | undefined, actorId: string, projectId?: string): ChatSink | undefined {
  if (turn) return cliSinks.get(turn);
  const all = [...cliSinks.values()].filter((s) => s.actorId === actorId);
  return all.filter((s) => s.projectId === projectId).at(-1) ?? all.at(-1);
}

export async function proposeInChat(p: NewProposal, find: (projectId?: string) => ChatSink | undefined): Promise<ChatSink | undefined> {
  if (!find()) return;
  const target = p.scope === "global" ? undefined
    : p.scope === "ticket" ? (await getTicket(p.refId ?? "").catch(() => undefined))?.projectId
    : p.refId;
  const sink = find(target);
  if (!sink) return;
  // Say on the card where it will go when that is not the chat's project.
  const elsewhere = p.scope === "global" ? !!sink.projectId : !!target && target !== sink.projectId;
  if (elsewhere) {
    const project = target ? (await listProjects()).find((x) => x.id === target)?.name ?? target : "all projects";
    p = { ...p, project, ...(p.kind === "ticket" ? {} : { title: `Will be saved for ${project}` }) };
  }
  sink.propose(p);
  return sink;
}

const answering = new Set<string>();

export async function answerProposal(actor: Actor, messageId: string, index: number, accept: boolean, busy: (messageId: string) => boolean): Promise<Proposal> {
  const key = `${messageId}:${index}`;
  if (answering.has(key)) throw new ConflictError("this proposal is being answered");
  answering.add(key);
  try {
    const message = await store.getMessage(messageId);
    const proposal = message?.meta?.proposals?.[index];
    if (!message || !proposal) throw new NotFoundError("proposal not found");
    if (proposal.state !== "open") throw new ConflictError(`this proposal was already ${proposal.state}`);
    // The running turn still writes this row and would put the proposal back to open.
    if (busy(message.id)) throw new ConflictError("wait until the turn has ended");
    if (accept) {
      const chatProject = (await store.getSession(message.sessionId))?.projectId ?? undefined;
      if (proposal.kind === "ticket") {
        const projectId = proposal.refId ?? chatProject;
        if (!projectId) throw new ValidationError("pick a project for this chat first");
        // The text is the model's: it must not carry the owner's Forge gate lines.
        const body = stripGateDirectives(proposal.text);
        proposal.ref = (await createTicket(actor.id, { projectId, title: proposal.title || body.slice(0, 80), body })).id;
      } else {
        const scope = proposal.scope ?? (chatProject ? "project" : "global");
        proposal.ref = (await saveNote(actor.id, {
          body: proposal.text, rationale: proposal.rationale, domain: proposal.domain, kind: proposal.kind,
          scope, refId: proposal.refId ?? (scope === "project" ? chatProject : undefined), supersedesId: proposal.supersedesId,
        })).id;
      }
    }
    proposal.state = accept ? "accepted" : "declined";
    await store.updateMessage(message.id, { meta: message.meta! });
    return proposal;
  } finally {
    answering.delete(key);
  }
}

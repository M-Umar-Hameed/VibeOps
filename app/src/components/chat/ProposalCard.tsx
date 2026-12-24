import type { ReactNode } from "react";
import { go } from "../Markdown.js";
import type { Proposal } from "../../api/chat.js";

export const button = "h-9 px-3 rounded-lg bg-surface-container-high border border-white/10 text-on-surface text-sm hover:bg-surface-container-highest disabled:opacity-50 disabled:cursor-not-allowed";

export function Card({ question, children, actions }: { question: string; children?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="rounded-xl border border-white/10 bg-surface-container p-3 space-y-2">
      <p className="font-medium">{question}</p>
      {children}
      {actions && <div className="flex flex-wrap gap-2">{actions}</div>}
    </div>
  );
}

export const done = (line: ReactNode) => <p className="text-xs text-on-surface-variant">{line}</p>;

const field = "whitespace-pre-wrap text-on-surface-variant max-h-48 overflow-y-auto [overflow-wrap:anywhere]";

export function ProposalCard({ proposal: p, project, busy, onAnswer }: {
  proposal: Proposal; project?: string; busy?: boolean; onAnswer?: (accept: boolean) => void;
}) {
  const noun = p.kind === "decision" ? "Decision" : "Rule";
  if (p.state === "declined") return done("Discarded");
  if (p.state === "accepted") {
    if (p.kind !== "ticket") return done(`${noun} saved`);
    const href = `/tickets/${p.ref}`;
    return done(
      <a href={href} className="underline underline-offset-2 hover:text-on-surface" onClick={(e) => { e.preventDefault(); go(href); }}>
        Ticket {p.ref?.slice(0, 8)} created
      </a>,
    );
  }
  // p.project is set when it will not go to the chat's own project.
  const question = p.kind === "ticket"
    ? `Create this ticket${p.project ? ` for ${p.project}` : ""}?`
    : `Save this ${noun.toLowerCase()} for ${p.project ?? project ?? "all projects"}?`;
  return (
    <Card question={question} actions={onAnswer && (
      <>
        <button type="button" className={button} disabled={busy} onClick={() => onAnswer(true)}>{p.kind === "ticket" ? "Create" : "Save"}</button>
        <button type="button" className={button} disabled={busy} onClick={() => onAnswer(false)}>Discard</button>
      </>
    )}>
      {p.title && <p>{p.title}</p>}
      <p className={field}>{p.text}</p>
      {/* Everything that is stored as the owner's word is shown before the answer. */}
      {p.kind !== "ticket" && p.rationale && <p className={field}>Why: {p.rationale}</p>}
      {p.kind !== "ticket" && p.domain && <p className={field}>Area: {p.domain}</p>}
      {p.scope === "ticket" && p.kind !== "ticket" && <p className={field}>Ticket: {p.refId?.slice(0, 8)}</p>}
      {p.supersedesId && <p className={field}>Replaces the older entry {p.supersedesId.slice(0, 8)}</p>}
    </Card>
  );
}

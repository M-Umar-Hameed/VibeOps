import type { ReactNode } from "react";
import { go } from "../Markdown.js";
import type { Proposal } from "../../api/chat.js";
import { BuildRunLine } from "./BuildLine.js";

export const button = "h-9 px-3 rounded-lg bg-surface-container-high border border-white/10 text-on-surface text-sm hover:bg-surface-container-highest disabled:opacity-50 disabled:cursor-not-allowed";

export function Card({ question, title, children, actions }: { question: string; title?: string; children?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="rounded-xl border border-white/10 bg-surface-container p-3 space-y-2">
      <p className={title ? "text-xs text-on-surface-variant" : "font-medium"}>{question}</p>
      {title && <p className="font-medium">{title}</p>}
      {children}
      {actions && <div className="flex flex-wrap gap-2">{actions}</div>}
    </div>
  );
}

export const done = (line: ReactNode) => <p className="text-xs text-on-surface-variant">{line}</p>;

const field = "whitespace-pre-wrap text-on-surface-variant max-h-48 overflow-y-auto [overflow-wrap:anywhere]";

export function ProposalCard({ proposal: p, project, hasProject, busy, onAnswer }: {
  proposal: Proposal; project?: string; hasProject?: boolean; busy?: boolean; onAnswer?: (accept: boolean, build?: boolean) => void;
}) {
  const noun = p.kind === "decision" ? "Decision" : "Rule";
  if (p.state === "declined") return done("Discarded");
  if (p.state === "accepted") {
    if (p.kind !== "ticket") return done(`${noun} saved`);
    const href = `/tickets/${p.ref}`;
    const ticketLink = (
      <a href={href} className="underline underline-offset-2 hover:text-on-surface" onClick={(e) => { e.preventDefault(); go(href); }}>
        Ticket {p.ref?.slice(0, 8)} created
      </a>
    );
    if (p.buildError) {
      return done(<>{ticketLink}. The build did not start: {p.buildError}</>);
    }
    if (p.runId && p.ref) {
      return <BuildRunLine ticketId={p.ref} runId={p.runId} />;
    }
    return done(ticketLink);
  }
  const canBuild = !!hasProject || !!p.refId;
  // p.project is set when it will not go to the chat's own project.
  const question = p.kind === "ticket"
    ? `Create this ticket${p.project ? ` for ${p.project}` : ""}?`
    : `Save this ${noun.toLowerCase()} for ${p.project ?? project ?? "all projects"}?`;
  return (
    <Card question={question} title={p.title} actions={onAnswer && (
      p.kind === "ticket" ? (
        <>
          <button
            type="button"
            className={button}
            disabled={busy || !canBuild}
            title={canBuild ? "Creates the ticket and starts the Forge" : "Pick a project for this chat first"}
            onClick={() => onAnswer(true, true)}
          >
            Build
          </button>
          <button type="button" className={button} disabled={busy} onClick={() => onAnswer(true)}>Create only</button>
          <button type="button" className={button} disabled={busy} onClick={() => onAnswer(false)}>Discard</button>
        </>
      ) : (
        <>
          <button type="button" className={button} disabled={busy} onClick={() => onAnswer(true)}>Save</button>
          <button type="button" className={button} disabled={busy} onClick={() => onAnswer(false)}>Discard</button>
        </>
      )
    )}>
      <p className={field}>{p.text}</p>
      {p.kind === "ticket" && onAnswer && !canBuild && (
        <p className="text-xs text-outline">Pick a project for this chat first</p>
      )}
      {/* Everything that is stored as the owner's word is shown before the answer. */}
      {p.kind !== "ticket" && p.rationale && <p className={field}>Why: {p.rationale}</p>}
      {p.kind !== "ticket" && p.domain && <p className={field}>Area: {p.domain}</p>}
      {p.scope === "ticket" && p.kind !== "ticket" && <p className={field}>Ticket: {p.refId?.slice(0, 8)}</p>}
      {p.supersedesId && <p className={field}>Replaces the older entry {p.supersedesId.slice(0, 8)}</p>}
    </Card>
  );
}

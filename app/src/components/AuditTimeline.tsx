import type { Event } from "../api/types.js";
import { statusLabel } from "../lib/status.js";

const word = (field: string, v: unknown) => (v === null || v === undefined || v === "" ? "none" : field === "status" || field === "priority" ? statusLabel(String(v)) : String(v));

function sentence(e: Event): string {
  if (e.action === "ticket.created") return "created the ticket";
  if (e.action === "comment.added") return "added a comment";
  const parts = Object.entries(e.changes ?? {}).map(([k, v]) => {
    if (k === "body") return "edited the spec";
    if (k === "assigneeId") return "changed the assignee";
    if (k === "title") return `renamed it to "${v.to}"`;
    return `changed ${k} from ${word(k, v.from)} to ${word(k, v.to)}`;
  });
  return parts.length ? parts.join(", ") : statusLabel(e.action.replace(".", " ")).toLowerCase();
}

export function AuditTimeline({ events, actorName }: { events: Event[] | undefined; actorName: (id: string) => string }) {
  const newestFirst = [...(events ?? [])].sort((a, b) => b.at.localeCompare(a.at));
  if (newestFirst.length === 0) return <p className="text-sm text-outline">No history yet</p>;
  return (
    <ul className="divide-y divide-white/5">
      {newestFirst.map((e) => {
        const line = `${actorName(e.actorId)} ${sentence(e)}`;
        return (
          <li key={e.id} className="flex items-center justify-between gap-4 h-9 text-sm">
            <span className="truncate text-on-surface-variant" title={line}>{line}</span>
            <span className="text-xs text-outline shrink-0 tabular-nums">{new Date(e.at).toLocaleString()}</span>
          </li>
        );
      })}
    </ul>
  );
}

import type { Comment } from "../api/types.js";
import { statusLabel } from "../lib/status.js";
import { Avatar } from "./Avatar.js";
import { Markdown } from "./Markdown.js";

export function CommentList({ items, actorName }: { items: Comment[] | undefined; actorName: (id: string) => string }) {
  if (!items || items.length === 0) return <p className="text-sm text-outline">No comments yet</p>;
  return (
    <div className="divide-y divide-white/5">
      {items.map(c => (
        <div key={c.id} className="flex gap-3 py-3">
          <Avatar actorId={c.authorId} size="md" />
          <div className="flex-1 min-w-0 space-y-1">
            <div className="flex items-baseline gap-3">
              <span className="text-sm font-semibold text-on-surface">{actorName(c.authorId)}</span>
              {/* The Forge writes these in the owner's name. */}
              {(c.kind === "plan" || c.kind === "report" || c.kind === "review") && <span className="text-xs text-outline">{statusLabel(c.kind)}</span>}
              <span className="text-xs text-outline tabular-nums">{new Date(c.createdAt).toLocaleString()}</span>
            </div>
            <div className="text-sm text-on-surface-variant break-words max-w-[70ch]"><Markdown text={c.body} /></div>
          </div>
        </div>
      ))}
    </div>
  );
}

import type { Comment } from "../api/types.js";
import { Avatar } from "./Avatar.js";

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
              <span className="text-xs text-outline tabular-nums">{new Date(c.createdAt).toLocaleString()}</span>
            </div>
            <p className="text-sm text-on-surface-variant whitespace-pre-wrap break-words max-w-[70ch]">{c.body}</p>
          </div>
        </div>
      ))}
    </div>
  );
}

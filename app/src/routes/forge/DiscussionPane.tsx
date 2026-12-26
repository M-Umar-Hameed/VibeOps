import { BTN } from "../../lib/ui.js";
import { useState, useEffect } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../../lib/api.js";
import { CommentList } from "../../components/CommentList.js";
import type { Ticket } from "./types.js";

type DiscussionPaneProps = {
  selectedTicket: Ticket;
  actors: any[];
  onTicketUpdated: (ticket: Ticket) => void;
};

export function DiscussionPane({ selectedTicket, actors, onTicketUpdated }: DiscussionPaneProps) {
  const queryClient = useQueryClient();
  const [commentInput, setCommentInput] = useState("");
  const [commentError, setCommentError] = useState("");
  const [postingComment, setPostingComment] = useState(false);
  const [requestingChanges, setRequestingChanges] = useState(false);

  useEffect(() => {
    setCommentInput("");
    setCommentError("");
  }, [selectedTicket.id]);

  const commentsQ = useQuery({
    queryKey: ["tickets", selectedTicket.id, "comments"],
    queryFn: () => api.get(`/tickets/${selectedTicket.id}/comments`),
  });
  const ticketComments = Array.isArray(commentsQ.data) ? commentsQ.data : [];
  const lastComment = ticketComments.length ? ticketComments[ticketComments.length - 1] : undefined;
  const canRetryStatus = selectedTicket.status === "review"
    && typeof lastComment?.body === "string"
    && lastComment.body.startsWith("CHANGE REQUEST:");

  const actorName = (aid: string) => actors.find((a: any) => a.id === aid)?.name ?? aid;

  const handlePostComment = async () => {
    if (!selectedTicket || !commentInput.trim()) return;
    setPostingComment(true);
    setCommentError("");
    try {
      await api.post(`/tickets/${selectedTicket.id}/comments`, { body: commentInput });
      setCommentInput("");
      await queryClient.invalidateQueries({ queryKey: ["tickets", selectedTicket.id, "comments"] });
    } catch (e: any) {
      setCommentError(e.message || "Failed to post comment");
    } finally {
      setPostingComment(false);
    }
  };

  const handleRequestChanges = async () => {
    if (!selectedTicket) return;
    const text = commentInput.trim();
    if (!text && !canRetryStatus) return;
    setRequestingChanges(true);
    setCommentError("");
    try {
      if (text) {
        const body = `CHANGE REQUEST:\n${commentInput}`;
        await api.post(`/tickets/${selectedTicket.id}/comments`, { body });
        setCommentInput("");
        await queryClient.invalidateQueries({ queryKey: ["tickets", selectedTicket.id, "comments"] });
      }
      if (selectedTicket.status === "review") {
        const updated = await api.patch(`/tickets/${selectedTicket.id}`, {
          expectedVersion: selectedTicket.version,
          status: "planned",
        });
        await queryClient.invalidateQueries({ queryKey: ["forge", "tickets"] });
        onTicketUpdated(updated as Ticket);
      } else {
        await queryClient.invalidateQueries({ queryKey: ["forge", "tickets"] });
      }
    } catch (e: any) {
      setCommentError(e.message || "Failed to request changes");
    } finally {
      setRequestingChanges(false);
    }
  };

  return (
    <div className="border-t border-white/10 pt-4 flex flex-col gap-4">
      <h3 className="text-[15px] font-semibold text-on-surface">Discussion</h3>
      <CommentList items={ticketComments} actorName={actorName} />
      
      <div className="space-y-2">
        <textarea 
          className="w-full bg-surface-container-lowest border border-white/10 rounded-xl p-4 text-sm text-on-surface focus:border-primary-fixed-dim focus:ring-1 focus:ring-primary-fixed-dim/30 outline-none transition-colors min-h-[88px] resize-y" 
          aria-label="Comment"
          placeholder="Comment, or prefix with CHANGE REQUEST:"
          value={commentInput}
          onChange={(e) => setCommentInput(e.target.value)}
        />
        <div className="flex justify-end gap-2">
          <button 
            className={BTN}
            disabled={(!commentInput.trim() && !canRetryStatus) || postingComment || requestingChanges || (selectedTicket.status !== "review" && selectedTicket.status !== "planned")}
            onClick={handleRequestChanges}
            title="Enabled when status is review or planned"
          >
            Request changes
          </button>
          <button 
            className={BTN}
            disabled={!commentInput.trim() || postingComment || requestingChanges}
            onClick={handlePostComment}
          >
            Post comment
          </button>
        </div>
      </div>
      {commentError && <div className="text-error text-xs">{commentError}</div>}
    </div>
  );
}

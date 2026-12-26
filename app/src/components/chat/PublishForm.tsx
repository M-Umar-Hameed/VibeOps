import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { api } from "../../lib/api.js";
import { BTN_MAIN, FIELD } from "../../lib/ui.js";
import type { PrProposal } from "../../api/chat.js";

export function PublishForm({ sessionId, proposal, pending, onClose, onPublished }: {
  sessionId: string;
  proposal: PrProposal;
  pending: boolean;
  onClose: () => void;
  onPublished?: () => void;
}) {
  const queryClient = useQueryClient();
  const [title, setTitle] = useState(proposal.title);
  const [body, setBody] = useState(proposal.body);
  const [base, setBase] = useState(proposal.base);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      await api.post(`/chat/sessions/${sessionId}/pr`, { title, body, base });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["chat", "pr", sessionId] }),
        queryClient.invalidateQueries({ queryKey: ["chat", "copy", sessionId] }),
        queryClient.invalidateQueries({ queryKey: ["chat", "publish", sessionId] }),
        queryClient.invalidateQueries({ queryKey: ["chat", "sessions"] }),
      ]);
      onPublished?.();
      onClose();
    } catch (err: any) {
      setError(err?.message || "Failed to open pull request");
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      onSubmit={(e) => void submit(e)}
      aria-label="Open a pull request"
      className="space-y-2 border-t border-white/10 pt-3"
    >
      <div className="space-y-1">
        <label htmlFor={`pr-title-${sessionId}`} className="block text-xs text-on-surface-variant">Title</label>
        <input
          id={`pr-title-${sessionId}`}
          type="text"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          disabled={busy || pending}
          className={`${FIELD} w-full`}
        />
      </div>
      <div className="space-y-1">
        <label htmlFor={`pr-body-${sessionId}`} className="block text-xs text-on-surface-variant">Text</label>
        <textarea
          id={`pr-body-${sessionId}`}
          rows={4}
          value={body}
          onChange={(e) => setBody(e.target.value)}
          disabled={busy || pending}
          className={`${FIELD} w-full h-auto py-2`}
        />
      </div>
      <div className="space-y-1">
        <label htmlFor={`pr-base-${sessionId}`} className="block text-xs text-on-surface-variant">Base branch</label>
        <input
          id={`pr-base-${sessionId}`}
          type="text"
          value={base}
          onChange={(e) => setBase(e.target.value)}
          disabled={busy || pending}
          className={`${FIELD} w-full font-mono`}
        />
      </div>
      <p className="text-xs text-on-surface-variant">{proposal.sentence}</p>
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="submit"
          className={BTN_MAIN}
          disabled={busy || pending || !title.trim() || !base.trim()}
          title={pending ? "Wait until the reply finishes" : undefined}
        >
          Open pull request
        </button>
        <button
          type="button"
          className="text-xs text-on-surface-variant hover:text-on-surface px-2 h-9"
          disabled={busy}
          onClick={onClose}
        >
          Cancel
        </button>
        {error && <span role="alert" className="text-error text-xs">{error}</span>}
      </div>
    </form>
  );
}

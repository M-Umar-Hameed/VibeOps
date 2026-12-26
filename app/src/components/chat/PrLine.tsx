import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../../lib/api.js";
import { BTN } from "../../lib/ui.js";
import type { PrState } from "../../api/chat.js";

const PR_POLL_MS = 60_000;

export function PrLine({ sessionId, pending, onBringComments }: {
  sessionId: string;
  pending: boolean;
  onBringComments: (text: string) => void;
}) {
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const prQuery = useQuery<PrState | null>({
    queryKey: ["chat", "pr", sessionId],
    queryFn: () => api.get(`/chat/sessions/${sessionId}/pr`) as Promise<PrState | null>,
    refetchOnMount: "always",
    refetchInterval: PR_POLL_MS,
    refetchIntervalInBackground: false,
  });

  const pr = prQuery.data;
  if (!pr || (!pr.state && !pr.error)) return null;

  const checksText = pr.checks.total > 0
    ? `${pr.checks.passed} of ${pr.checks.total} passed${pr.checks.failed > 0 ? `, ${pr.checks.failed} failed` : ""}`
    : null;
  const commentsText = typeof pr.openComments === "number"
    ? `${pr.openComments} open review ${pr.openComments === 1 ? "comment" : "comments"}`
    : null;

  const pushAgain = async () => {
    setBusy(true);
    setError("");
    try {
      await api.post(`/chat/sessions/${sessionId}/pr/push`);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["chat", "pr", sessionId] }),
        queryClient.invalidateQueries({ queryKey: ["chat", "copy", sessionId] }),
      ]);
    } catch (e: any) {
      setError(e?.message || "Failed to push");
    } finally {
      setBusy(false);
    }
  };

  const bringComments = async () => {
    setBusy(true);
    setError("");
    try {
      const res = (await api.post(`/chat/sessions/${sessionId}/pr/comments`)) as { text: string };
      onBringComments(res.text);
      await queryClient.invalidateQueries({ queryKey: ["chat", "session", sessionId] });
    } catch (e: any) {
      setError(e?.message || "Failed to load comments");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-wrap items-center gap-3 border-t border-white/10 pt-3 text-xs text-on-surface-variant">
      {pr.url ? (
        <a
          href={pr.url}
          target="_blank"
          rel="noreferrer"
          className="font-mono text-on-surface hover:underline"
        >
          #{pr.number ?? "PR"}
        </a>
      ) : (
        <span className="font-mono text-on-surface">#{pr.number ?? "PR"}</span>
      )}
      {pr.state && <span>{pr.state}</span>}
      {checksText && (
        <span className={pr.checks.failed > 0 ? "text-error" : undefined}>{checksText}</span>
      )}
      {commentsText && <span>{commentsText}</span>}
      {pr.newerCommits && (
        <button
          type="button"
          className={BTN}
          disabled={busy || pending}
          title={pending ? "Wait until the reply finishes" : undefined}
          onClick={() => void pushAgain()}
        >
          Push again
        </button>
      )}
      {pr.state && (
        <button
          type="button"
          className={BTN}
          disabled={busy || pending}
          title={pending ? "Wait until the reply finishes" : undefined}
          onClick={() => void bringComments()}
        >
          Bring the comments into the chat
        </button>
      )}
      {(error || pr.error) && <span role="alert" className="text-error text-xs">{error || pr.error}</span>}
    </div>
  );
}

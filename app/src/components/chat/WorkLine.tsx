import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../../lib/api.js";
import { BTN, BTN_MAIN } from "../../lib/ui.js";
import { parseUnifiedDiff } from "../../lib/diff-parse.js";
import type { CopyState } from "../../api/chat.js";
import { ConfirmButton } from "../ConfirmButton.js";
import { SandboxDiffViewer } from "../../routes/forge/SandboxDiffViewer.js";
import { patchDraft } from "./useTurn.js";
import { MoreMenu } from "./MoreMenu.js";

function changedLabel(files: number, additions: number, deletions: number): string {
  const fileWord = files === 1 ? "file" : "files";
  return `${files} ${fileWord} changed, +${additions} -${deletions}`;
}

export function AnswerChangedLine({ sessionId, changed, checkpoint, copy, pending }: {
  sessionId: string;
  changed: { files: number; additions: number; deletions: number };
  checkpoint?: string;
  copy?: CopyState;
  pending: boolean;
}) {
  const queryClient = useQueryClient();
  const [openDiff, setOpenDiff] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const checkpoints = copy?.exists ? (copy.checkpoints ?? []) : [];
  const inList = !!checkpoint && checkpoints.includes(checkpoint);
  const isNewest = inList && checkpoints[0] === checkpoint;

  useEffect(() => {
    if (!inList) setOpenDiff(false);
  }, [inList]);

  useEffect(() => {
    setOpenDiff(false);
    setError("");
  }, [sessionId]);

  const diffQuery = useQuery<{ diff: string }>({
    queryKey: ["chat", "copy-diff", sessionId, checkpoint],
    queryFn: () => api.get(`/chat/sessions/${sessionId}/copy/diff?commit=${encodeURIComponent(checkpoint!)}`) as Promise<{ diff: string }>,
    enabled: openDiff && inList,
  });

  const label = changedLabel(changed.files, changed.additions, changed.deletions);

  if (!inList) {
    return <p className="text-xs text-outline">{label}</p>;
  }

  const undo = async () => {
    setBusy(true);
    setError("");
    try {
      await api.post(`/chat/sessions/${sessionId}/copy/undo`);
      await queryClient.invalidateQueries({ queryKey: ["chat", "copy", sessionId] });
      void queryClient.invalidateQueries({ queryKey: ["chat", "sessions"] });
    } catch (e: any) {
      setError(e?.message || "Action failed");
    } finally {
      setBusy(false);
    }
  };

  const diffText = diffQuery.data?.diff ?? "";
  const parsed = parseUnifiedDiff(diffText);

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          aria-expanded={openDiff}
          onClick={() => setOpenDiff((v) => !v)}
          className="flex items-center gap-1 h-6 text-xs text-on-surface-variant hover:text-on-surface"
        >
          <span aria-hidden="true" className={`material-symbols-outlined text-[16px] text-outline transition-transform ${openDiff ? "rotate-180" : ""}`}>expand_more</span>
          {label}
        </button>
        {isNewest && !pending && (
          <button
            type="button"
            className="text-xs text-on-surface-variant hover:text-on-surface disabled:opacity-50 disabled:cursor-not-allowed"
            disabled={busy}
            onClick={() => void undo()}
          >
            Undo
          </button>
        )}
        {error && <span role="alert" className="text-error text-xs">{error}</span>}
      </div>
      {openDiff && (
        diffQuery.isError ? (
          <p role="alert" className="text-error text-xs">{(diffQuery.error as Error).message}</p>
        ) : diffQuery.isPending ? (
          <p className="text-xs text-outline">Loading diff...</p>
        ) : (
          <SandboxDiffViewer diff={diffText} diffParsed={parsed.files} onError={setError} />
        )
      )}
    </div>
  );
}

export function WorkLine({ sessionId, pending, changedAnswersCount }: {
  sessionId: string;
  pending: boolean;
  changedAnswersCount: number;
}) {
  const queryClient = useQueryClient();
  const [openDiff, setOpenDiff] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    setOpenDiff(false);
    setError("");
  }, [sessionId]);

  const copyQuery = useQuery<CopyState>({
    queryKey: ["chat", "copy", sessionId],
    queryFn: () => api.get(`/chat/sessions/${sessionId}/copy`) as Promise<CopyState>,
  });

  const data = copyQuery.data;
  const count = data?.exists ? data.files.length : 0;
  const showTotal = changedAnswersCount > 1;

  const diffQuery = useQuery<{ diff: string }>({
    queryKey: ["chat", "copy", sessionId, "diff"],
    queryFn: () => api.get(`/chat/sessions/${sessionId}/copy/diff`) as Promise<{ diff: string }>,
    enabled: openDiff && showTotal && count > 0,
  });

  if (!data?.exists || (count === 0 && !data.behind)) return null;

  const fileWord = count === 1 ? "file" : "files";
  const line = changedLabel(count, data.additions, data.deletions);

  const runAction = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError("");
    try {
      await fn();
      await queryClient.invalidateQueries({ queryKey: ["chat", "copy", sessionId] });
      void queryClient.invalidateQueries({ queryKey: ["chat", "sessions"] });
    } catch (e: any) {
      setError(e?.message || "Action failed");
    } finally {
      setBusy(false);
    }
  };

  const updateCopy = () => runAction(async () => {
    const res = (await api.post(`/chat/sessions/${sessionId}/copy/update`)) as CopyState;
    if (res?.exists && res.conflicts?.length) {
      patchDraft(sessionId, { text: `Resolve the merge conflicts in ${res.conflicts.join(", ")}.` });
    }
  });

  const diffText = diffQuery.data?.diff ?? "";
  const parsed = parseUnifiedDiff(diffText);

  return (
    <div className="space-y-2 border-t border-white/10 pt-3">
      {showTotal && count > 0 && (
        <>
          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              aria-expanded={openDiff}
              onClick={() => setOpenDiff((v) => !v)}
              className="flex items-center gap-1 h-6 text-xs text-on-surface-variant hover:text-on-surface"
            >
              <span aria-hidden="true" className={`material-symbols-outlined text-[16px] text-outline transition-transform ${openDiff ? "rotate-180" : ""}`}>expand_more</span>
              {line}
            </button>
          </div>
          {openDiff && (
            diffQuery.isError ? (
              <p role="alert" className="text-error text-xs">{(diffQuery.error as Error).message}</p>
            ) : diffQuery.isPending ? (
              <p className="text-xs text-outline">Loading diff...</p>
            ) : (
              <SandboxDiffViewer diff={diffText} diffParsed={parsed.files} onError={setError} />
            )
          )}
        </>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {count > 0 && (
          <button
            type="button"
            className={BTN_MAIN}
            disabled={busy || pending}
            title={pending ? "Wait until the reply finishes" : undefined}
            onClick={() => void runAction(() => api.post(`/chat/sessions/${sessionId}/copy/take-over`))}
          >
            Take over
          </button>
        )}
        {count > 0 && <MoreMenu sessionId={sessionId} pending={pending} disabled={busy} />}
        {data.behind && (
          <button
            type="button"
            className={BTN}
            disabled={busy || pending}
            title={pending ? "Wait until the reply finishes" : undefined}
            onClick={() => void updateCopy()}
          >
            Update the copy
          </button>
        )}
        {count > 0 && (
          <ConfirmButton
            className={BTN}
            disabled={busy || pending}
            question={`Throw away ${count} ${fileWord}?`}
            confirmLabel="Throw away"
            onConfirm={() => void runAction(() => api.del(`/chat/sessions/${sessionId}/copy`))}
          >
            Throw away
          </ConfirmButton>
        )}
        {error && <span role="alert" className="text-error text-xs">{error}</span>}
      </div>
    </div>
  );
}

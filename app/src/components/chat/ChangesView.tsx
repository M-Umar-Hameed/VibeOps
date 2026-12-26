import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../../lib/api.js";
import { BTN, BTN_MAIN } from "../../lib/ui.js";
import { parseUnifiedDiff } from "../../lib/diff-parse.js";
import type { CopyState } from "../../api/chat.js";
import { ConfirmButton } from "../ConfirmButton.js";
import { SandboxDiffViewer } from "../../routes/forge/SandboxDiffViewer.js";
import { patchDraft } from "./useTurn.js";
import { MoreMenu } from "./MoreMenu.js";

export function ChangesView({ sessionId, pending }: { sessionId: string; pending: boolean }) {
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const copyQuery = useQuery<CopyState>({
    queryKey: ["chat", "copy", sessionId],
    queryFn: () => api.get(`/chat/sessions/${sessionId}/copy`) as Promise<CopyState>,
  });
  const data = copyQuery.data;
  const count = data?.exists ? data.files.length : 0;

  const diffQuery = useQuery<{ diff: string }>({
    queryKey: ["chat", "copy", sessionId, "diff"],
    queryFn: () => api.get(`/chat/sessions/${sessionId}/copy/diff`) as Promise<{ diff: string }>,
    enabled: count > 0,
  });

  if (copyQuery.isPending) return <p className="p-3 text-xs text-outline">Loading...</p>;
  if (copyQuery.isError) return <p role="alert" className="p-3 text-xs text-error">{(copyQuery.error as Error).message}</p>;
  if (!data?.exists || (count === 0 && !data.behind)) return <p className="p-3 text-xs text-outline">No changes</p>;

  const fileWord = count === 1 ? "file" : "files";
  const diffText = diffQuery.data?.diff ?? "";
  const parsed = parseUnifiedDiff(diffText);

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

  return (
    <div className="flex-1 min-h-0 flex flex-col gap-3 p-3 overflow-y-auto">
      {count === 0 ? (
        <p className="text-xs text-outline">No changes</p>
      ) : diffQuery.isError ? (
        <p role="alert" className="text-error text-xs">{(diffQuery.error as Error).message}</p>
      ) : diffQuery.isPending ? (
        <p className="text-xs text-outline">Loading diff...</p>
      ) : (
        <SandboxDiffViewer diff={diffText} diffParsed={parsed.files} onError={setError} />
      )}
      <div className="flex flex-wrap items-center gap-2 shrink-0">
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

import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../../lib/api.js";
import { BTN, BTN_MAIN, FIELD } from "../../lib/ui.js";
import type { PublishInfo } from "../../api/chat.js";
import { PublishForm } from "./PublishForm.js";

type PanelMode = "none" | "squash" | "branch" | "pr";

export function MoreMenu({ sessionId, pending, disabled }: {
  sessionId: string;
  pending: boolean;
  disabled?: boolean;
}) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<PanelMode>("none");
  const [squashMsg, setSquashMsg] = useState("");
  const [branchName, setBranchName] = useState("feature/");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const moreRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setOpen(false);
    setMode("none");
    setError("");
  }, [sessionId]);

  const publishQuery = useQuery<PublishInfo>({
    queryKey: ["chat", "publish", sessionId],
    queryFn: () => api.get(`/chat/sessions/${sessionId}/publish`) as Promise<PublishInfo>,
  });

  const info = publishQuery.data;
  const prSupported = info?.ok === true && !!info.pr;
  const unsupportedReason = info && !info.ok ? info.reason : undefined;

  const closePanel = () => {
    setMode("none");
    setError("");
    moreRef.current?.focus();
  };

  useEffect(() => {
    if (!open && mode === "none") return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && open) {
        e.stopPropagation();
        setOpen(false);
        moreRef.current?.focus();
      } else if (e.key === "Escape" && (mode === "squash" || mode === "branch")) {
        e.stopPropagation();
        closePanel();
      }
    };
    const onDown = (e: MouseEvent) => {
      if (open && menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("mousedown", onDown);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("mousedown", onDown);
    };
  }, [open, mode]);

  const submitSquash = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      await api.post(`/chat/sessions/${sessionId}/copy/squash`, { message: squashMsg });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["chat", "copy", sessionId] }),
        queryClient.invalidateQueries({ queryKey: ["chat", "publish", sessionId] }),
        queryClient.invalidateQueries({ queryKey: ["chat", "sessions"] }),
      ]);
      closePanel();
    } catch (err: any) {
      setError(err?.message || "Action failed");
    } finally {
      setBusy(false);
    }
  };

  const submitBranch = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      await api.post(`/chat/sessions/${sessionId}/copy/keep-branch`, { name: branchName });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["chat", "copy", sessionId] }),
        queryClient.invalidateQueries({ queryKey: ["chat", "publish", sessionId] }),
        queryClient.invalidateQueries({ queryKey: ["chat", "sessions"] }),
      ]);
      closePanel();
    } catch (err: any) {
      setError(err?.message || "Action failed");
    } finally {
      setBusy(false);
    }
  };

  const moreTitle = pending ? "Wait until the reply finishes" : unsupportedReason;

  return (
    <>
      <div className="relative" ref={menuRef}>
        <button
          ref={moreRef}
          type="button"
          className={BTN}
          aria-haspopup="menu"
          aria-expanded={open}
          disabled={disabled || busy || pending}
          title={moreTitle}
          onClick={() => setOpen((v) => !v)}
        >
          More
        </button>
        {open && (
          <div
            role="menu"
            aria-label="More actions"
            className="absolute left-0 top-full mt-1 z-20 min-w-56 rounded-lg bg-surface-container-highest border border-white/10 py-1"
          >
            <button
              type="button"
              role="menuitem"
              className="w-full text-left px-3 h-9 text-sm text-on-surface hover:bg-surface-container-high transition-colors duration-150"
              onClick={() => {
                setOpen(false);
                setError("");
                setSquashMsg(info?.squashMessage ?? "");
                setMode("squash");
              }}
            >
              Take over as one commit
            </button>
            <button
              type="button"
              role="menuitem"
              className="w-full text-left px-3 h-9 text-sm text-on-surface hover:bg-surface-container-high transition-colors duration-150"
              onClick={() => {
                setOpen(false);
                setError("");
                setBranchName("feature/");
                setMode("branch");
              }}
            >
              Keep as a branch
            </button>
            <button
              type="button"
              role="menuitem"
              disabled={!prSupported}
              title={unsupportedReason}
              className="w-full text-left px-3 h-9 text-sm text-on-surface hover:bg-surface-container-high transition-colors duration-150 disabled:opacity-50 disabled:cursor-not-allowed"
              onClick={() => {
                setOpen(false);
                setError("");
                setMode("pr");
              }}
            >
              Open a pull request
            </button>
          </div>
        )}
      </div>

      {mode === "squash" && (
        <form onSubmit={(e) => void submitSquash(e)} className="w-full space-y-2 border-t border-white/10 pt-3">
          <label htmlFor={`squash-msg-${sessionId}`} className="block text-xs text-on-surface-variant">
            Commit message
          </label>
          <textarea
            id={`squash-msg-${sessionId}`}
            rows={4}
            value={squashMsg}
            onChange={(e) => setSquashMsg(e.target.value)}
            disabled={busy || pending}
            className={`${FIELD} w-full h-auto py-2`}
          />
          <div className="flex flex-wrap items-center gap-2">
            <button type="submit" className={BTN_MAIN} disabled={busy || pending || !squashMsg.trim()}>
              Take over
            </button>
            <button
              type="button"
              className="text-xs text-on-surface-variant hover:text-on-surface px-2 h-9"
              disabled={busy}
              onClick={closePanel}
            >
              Cancel
            </button>
            {error && <span role="alert" className="text-error text-xs">{error}</span>}
          </div>
        </form>
      )}

      {mode === "branch" && (
        <form onSubmit={(e) => void submitBranch(e)} className="w-full space-y-2 border-t border-white/10 pt-3">
          <label htmlFor={`branch-name-${sessionId}`} className="block text-xs text-on-surface-variant">
            Branch name
          </label>
          <input
            id={`branch-name-${sessionId}`}
            type="text"
            value={branchName}
            onChange={(e) => setBranchName(e.target.value)}
            disabled={busy || pending}
            className={`${FIELD} w-full font-mono`}
          />
          <div className="flex flex-wrap items-center gap-2">
            <button type="submit" className={BTN_MAIN} disabled={busy || pending || !branchName.trim()}>
              Keep branch
            </button>
            <button
              type="button"
              className="text-xs text-on-surface-variant hover:text-on-surface px-2 h-9"
              disabled={busy}
              onClick={closePanel}
            >
              Cancel
            </button>
            {error && <span role="alert" className="text-error text-xs">{error}</span>}
          </div>
        </form>
      )}

      {mode === "pr" && info?.ok && info.pr && (
        <div className="w-full">
          <PublishForm
            sessionId={sessionId}
            proposal={info.pr}
            pending={pending}
            onClose={closePanel}
          />
        </div>
      )}
    </>
  );
}

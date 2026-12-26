import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { api } from "../../lib/api.js";

const R = 6;
const CIRC = 2 * Math.PI * R;

export function ContextRing({ sessionId, context, windowSize, messageCount, pending }: {
  sessionId?: string | null;
  context?: number;
  windowSize?: number;
  messageCount: number;
  pending: boolean;
}) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const btnRef = useRef<HTMLButtonElement>(null);
  const wrapRef = useRef<HTMLSpanElement>(null);
  const wasOpen = useRef(false);

  useEffect(() => {
    setOpen(false);
    setError("");
  }, [sessionId]);

  useEffect(() => {
    if (!open && wasOpen.current) btnRef.current?.focus();
    wasOpen.current = open;
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.stopPropagation(); setOpen(false); }
    };
    const onDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("mousedown", onDown);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("mousedown", onDown);
    };
  }, [open]);

  if (context === undefined || windowSize === undefined || windowSize <= 0) return null;

  const ratio = Math.max(0, Math.min(1, context / windowSize));
  const amber = ratio >= 0.8;
  const dash = `${(ratio * CIRC).toFixed(2)} ${CIRC.toFixed(2)}`;
  const label = `${context.toLocaleString("en-US")} of ${windowSize.toLocaleString("en-US")} tokens in the window`;
  const canCompact = !!sessionId && messageCount > 6 && !pending;

  const compact = async () => {
    if (!sessionId || busy) return;
    setOpen(false);
    setBusy(true);
    setError("");
    try {
      await api.post(`/chat/sessions/${sessionId}/compact`, {});
      await queryClient.invalidateQueries({ queryKey: ["chat", "session", sessionId] });
      void queryClient.invalidateQueries({ queryKey: ["chat", "sessions"] });
    } catch (e: any) {
      setError(e?.message || "Could not summarise older messages");
    } finally {
      setBusy(false);
    }
  };

  return (
    <span ref={wrapRef} className="relative inline-flex items-center gap-1.5">
      <button
        ref={btnRef}
        type="button"
        aria-label={label}
        title={label}
        aria-expanded={canCompact ? open : undefined}
        disabled={busy}
        onClick={() => { if (canCompact) setOpen((v) => !v); }}
        className="h-7 w-7 shrink-0 flex items-center justify-center rounded-md hover:bg-surface-container-highest transition-colors duration-150 disabled:opacity-50 disabled:cursor-not-allowed"
      >
        {busy ? (
          <span aria-hidden="true" className="size-3 rounded-full border border-outline border-t-transparent animate-spin motion-reduce:animate-none" />
        ) : (
          <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
            <circle cx="8" cy="8" r={R} fill="none" strokeWidth="2" className="stroke-white/15" />
            <circle
              cx="8"
              cy="8"
              r={R}
              fill="none"
              strokeWidth="2"
              strokeLinecap="round"
              strokeDasharray={dash}
              transform="rotate(-90 8 8)"
              className={amber ? "stroke-primary-fixed-dim" : "stroke-outline"}
            />
          </svg>
        )}
      </button>
      {open && canCompact && (
        <div role="menu" aria-label="Context window" className="absolute left-0 bottom-8 z-50 min-w-max rounded-lg border border-white/10 bg-surface-container p-1">
          <button
            type="button"
            role="menuitem"
            onClick={() => void compact()}
            className="w-full h-8 px-2.5 rounded-md text-left text-xs text-on-surface hover:bg-surface-container-highest transition-colors duration-150 whitespace-nowrap"
          >
            Summarise older messages
          </button>
        </div>
      )}
      {error && <span role="alert" className="text-error text-xs">{error}</span>}
    </span>
  );
}

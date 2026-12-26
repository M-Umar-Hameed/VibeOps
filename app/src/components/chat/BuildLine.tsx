import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../../lib/api.js";
import { BTN, FIELD } from "../../lib/ui.js";
import { elapsedLabel, failureLine, stageLabel } from "../../lib/run-summary.js";
import { SELECTED_TICKET_KEY } from "../../routes/forge/types.js";
import { RUN_ACTIVE, type BuildRun, type ChatMessage } from "../../api/chat.js";
import { go, Markdown } from "../Markdown.js";

const linkClass = "underline underline-offset-2 hover:text-on-surface";
const textareaClass = `block w-full resize-y ${FIELD.replace("h-9 ", "py-2 ")}`;

export function BuildRunLine({ ticketId, runId }: { ticketId: string; runId: string }) {
  const { data, isError, error } = useQuery<BuildRun[]>({
    queryKey: ["chat", "build", runId],
    queryFn: () => api.get(`/forge/runs?ticketId=${ticketId}`) as Promise<BuildRun[]>,
    retry: false,
    refetchIntervalInBackground: false,
    refetchInterval: (q) => {
      const rows = q.state.data;
      const run = rows?.find((r) => r.id === runId) ?? rows?.[0];
      return run && RUN_ACTIVE(run.status) && document.visibilityState === "visible" ? 5000 : false;
    },
  });

  const run = data?.find((r) => r.id === runId) ?? data?.[0];
  const active = !!run && RUN_ACTIVE(run.status);

  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [active]);

  const ticketHref = `/tickets/${ticketId}`;
  const ticketLink = (
    <a href={ticketHref} className={linkClass} onClick={(e) => { e.preventDefault(); go(ticketHref); }}>
      Ticket {ticketId.slice(0, 8)}
    </a>
  );

  if (isError) {
    return (
      <p className="text-xs text-on-surface-variant">
        {ticketLink}
        {" - "}
        <span className="text-error">{(error as Error)?.message || "Failed to load run"}</span>
      </p>
    );
  }

  const stateText = run ? (active ? stageLabel(run.stage) : (failureLine(run.status) ?? "The build passed its review")) : stageLabel("");
  const startMs = run ? Date.parse(run.startedAt) : NaN;
  const endMs = run?.finishedAt ? Date.parse(run.finishedAt) : active ? now : startMs;
  const elapsed = Number.isNaN(startMs) ? "" : elapsedLabel(startMs, Number.isNaN(endMs) ? startMs : endMs);

  return (
    <p className="text-xs text-on-surface-variant">
      {ticketLink}
      {" - "}
      <span aria-live="polite">{stateText}</span>
      {elapsed ? `, ${elapsed}` : ""}
      {" - "}
      <a
        href="/forge"
        className={linkClass}
        onClick={(e) => {
          e.preventDefault();
          localStorage.setItem(SELECTED_TICKET_KEY, ticketId);
          go("/forge");
        }}
      >
        Open the run on the Forge screen
      </a>
    </p>
  );
}

export function BuildResult({ message: m, newest }: { message: ChatMessage; newest: boolean }) {
  const queryClient = useQueryClient();
  const build = m.meta!.build!;
  const isPassed = build.status === "passed";
  const isFailed = build.status === "rejected" || build.status === "failed";

  const ticketQ = useQuery<{ status: string }>({
    queryKey: ["chat", "build-ticket", build.ticketId],
    queryFn: () => api.get(`/tickets/${build.ticketId}`) as Promise<{ status: string }>,
    enabled: newest && isPassed,
    retry: false,
  });

  const [promoting, setPromoting] = useState(false);
  const [result, setResult] = useState<"promoted" | "sent" | null>(null);
  const [error, setError] = useState("");
  const [openSendBack, setOpenSendBack] = useState(false);
  const [findings, setFindings] = useState("");
  const [sending, setSending] = useState(false);

  const promoteLock = useRef(false);
  const sendBackLock = useRef(false);
  const sendBackBtnRef = useRef<HTMLButtonElement>(null);
  const wasOpen = useRef(false);

  useEffect(() => {
    if (wasOpen.current && !openSendBack && result === null) {
      sendBackBtnRef.current?.focus();
    }
    wasOpen.current = openSendBack;
  }, [openSendBack, result]);

  const inReview = isPassed && ticketQ.data?.status === "review";
  const showPromote = newest && inReview && result === null;
  const showSendBack = newest && (inReview || isFailed) && result === null;

  const promote = async () => {
    if (promoteLock.current) return;
    promoteLock.current = true;
    setPromoting(true);
    setError("");
    try {
      await api.post(`/forge/tickets/${build.ticketId}/promote`);
      setResult("promoted");
      void queryClient.invalidateQueries({ queryKey: ["chat", "build-ticket", build.ticketId] });
    } catch (e: any) {
      promoteLock.current = false;
      setError(e?.message || "Failed to promote");
    } finally {
      setPromoting(false);
    }
  };

  const closeSendBack = () => {
    setOpenSendBack(false);
    setFindings("");
    setError("");
  };

  const sendBack = async () => {
    const text = findings.trim();
    if (!text || sendBackLock.current) return;
    sendBackLock.current = true;
    setSending(true);
    setError("");
    try {
      await api.post(`/forge/tickets/${build.ticketId}/send-back`, { findings: text });
      setOpenSendBack(false);
      setFindings("");
      setResult("sent");
      void queryClient.invalidateQueries({ queryKey: ["chat", "build-ticket", build.ticketId] });
    } catch (e: any) {
      setError(e?.message || "Failed to send back");
    } finally {
      sendBackLock.current = false;
      setSending(false);
    }
  };

  return (
    <div className="space-y-2">
      <p className="text-xs text-outline">Forge</p>
      {m.body && <Markdown text={m.body} />}
      {(showPromote || showSendBack) && !openSendBack && (
        <div className="flex flex-wrap gap-2">
          {showPromote && (
            <button type="button" className={BTN} disabled={promoting} onClick={() => void promote()}>
              Promote
            </button>
          )}
          {showSendBack && (
            <button
              ref={sendBackBtnRef}
              type="button"
              className={BTN}
              disabled={promoting}
              onClick={() => { setOpenSendBack(true); setError(""); }}
            >
              Send back
            </button>
          )}
        </div>
      )}
      {showSendBack && openSendBack && (
        <div className="space-y-2">
          <textarea
            autoFocus
            aria-label="What is wrong?"
            placeholder="What is wrong?"
            rows={3}
            value={findings}
            disabled={sending}
            onChange={(e) => setFindings(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                closeSendBack();
              }
            }}
            className={textareaClass}
          />
          <div className="flex flex-wrap gap-2">
            <button type="button" className={BTN} disabled={sending || !findings.trim()} onClick={() => void sendBack()}>
              Send to the worker
            </button>
            <button type="button" className={BTN} disabled={sending} onClick={closeSendBack}>
              Cancel
            </button>
          </div>
        </div>
      )}
      {result === "promoted" && (
        <p role="status" aria-live="polite" className="text-xs text-on-surface-variant">
          The change is in the project
        </p>
      )}
      {result === "sent" && (
        <p role="status" aria-live="polite" className="text-xs text-on-surface-variant">
          The worker is on it again
        </p>
      )}
      {error && <p role="alert" className="text-error text-xs">{error}</p>}
    </div>
  );
}

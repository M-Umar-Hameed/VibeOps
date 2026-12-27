import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../../lib/api.js";
import { BTN_MAIN, FIELD } from "../../lib/ui.js";
import type { Question, QuestionDetail } from "../../api/chat.js";
import { button, done } from "./ProposalCard.js";

const ANSWERED: Record<string, string> = {
  once: "Allowed once",
  always: "Always allowed in this chat",
  everywhere: "Always allowed",
  no: "Declined",
  expired: "Timed out",
  stopped: "Stopped",
};

function formatSize(bytes: number): string {
  return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`;
}

function QuestionBody({ detail, summary, projectName }: {
  detail?: QuestionDetail | null;
  summary: string;
  projectName?: string;
}) {
  if (!detail) {
    return <p className="font-mono text-xs text-on-surface [overflow-wrap:anywhere]">{summary}</p>;
  }
  if (detail.kind === "edit") {
    return (
      <div className="space-y-2">
        <p className="font-mono text-xs text-on-surface [overflow-wrap:anywhere]">{detail.path}</p>
        {detail.edits.map((e, i) => (
          <div key={i} className="rounded-lg border border-white/10 bg-surface-container-lowest overflow-x-auto font-mono text-xs">
            {e.old.length > 0 && e.old.split(/\r?\n/).map((line, j) => (
              <div key={`o-${j}`} className="bg-red-500/10 text-red-300 px-2 whitespace-pre">-{line}</div>
            ))}
            {e.new.length > 0 && e.new.split(/\r?\n/).map((line, j) => (
              <div key={`n-${j}`} className="bg-green-500/10 text-green-300 px-2 whitespace-pre">+{line}</div>
            ))}
          </div>
        ))}
        {detail.more && detail.more > 0 && (
          <p className="text-xs text-outline">and {detail.more} more {detail.more === 1 ? "edit" : "edits"}</p>
        )}
      </div>
    );
  }
  if (detail.kind === "write") {
    const head = detail.head.split(/\r?\n/).slice(0, 20).join("\n");
    return (
      <div className="space-y-2">
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-xs">
          <span className="font-mono text-on-surface [overflow-wrap:anywhere]">{detail.path}</span>
          <span className="text-on-surface-variant">{detail.exists ? "replaces the file" : "new file"}</span>
          <span className="text-outline font-mono">{formatSize(detail.size)}</span>
        </div>
        <pre className="max-h-[240px] overflow-auto rounded-lg border border-white/10 bg-surface-container-lowest p-2 font-mono text-xs text-on-surface whitespace-pre">{head}</pre>
      </div>
    );
  }
  if (detail.kind === "browser") {
    return (
      <div className="space-y-1">
        <p className="text-xs text-on-surface [overflow-wrap:anywhere]">Act on <span className="font-mono">{detail.origin}</span>?</p>
        <ul className="list-disc pl-5 text-xs text-on-surface-variant [overflow-wrap:anywhere]">
          {detail.steps.map((s, i) => <li key={i}>{s}</li>)}
        </ul>
      </div>
    );
  }
  if (detail.kind === "own-data") {
    return (
      <div className="space-y-1">
        <p className="text-xs text-on-surface [overflow-wrap:anywhere]">This model is free, and its host may keep what it reads. Let it see your own data?</p>
        <pre className="max-h-[240px] overflow-auto rounded-lg border border-white/10 bg-surface-container-lowest p-2 font-mono text-xs text-on-surface whitespace-pre-wrap [overflow-wrap:anywhere]">{detail.input}</pre>
      </div>
    );
  }
  if (detail.kind === "command") {
    return (
      <div className="space-y-1">
        <pre className="font-mono text-xs text-on-surface whitespace-pre-wrap [overflow-wrap:anywhere]">{detail.command}</pre>
        <p className="text-xs text-outline">{projectName ? `in the chat's copy of ${projectName}` : "in the chat's copy"}</p>
      </div>
    );
  }
  return (
    <pre className="max-h-[240px] overflow-auto rounded-lg border border-white/10 bg-surface-container-lowest p-2 font-mono text-xs text-on-surface whitespace-pre-wrap [overflow-wrap:anywhere]">{detail.input}</pre>
  );
}

function heading(detail?: QuestionDetail | null): string | null {
  switch (detail?.kind) {
    case "edit": return "Change this file?";
    case "write": return detail.exists ? "Replace this file?" : "Create this file?";
    case "command": return "Run this command?";
    case "browser":
    case "own-data": return null;
    default: return "Allow this?";
  }
}

function QuestionItem({ question: q, projectName, onAnswered }: {
  question: Question;
  projectName?: string;
  onAnswered: (updated: Question) => void;
}) {
  const [askingNo, setAskingNo] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const noBtnRef = useRef<HTMLButtonElement>(null);
  const wasAskingNo = useRef(false);

  useEffect(() => {
    if (askingNo) inputRef.current?.focus();
    else if (wasAskingNo.current) noBtnRef.current?.focus();
    wasAskingNo.current = askingNo;
  }, [askingNo]);

  const marked = q.origins.length > 0;
  const alwaysWhat = !marked ? q.detail?.always : undefined;
  const browser = q.detail?.kind === "browser";

  const submit = async (answer: "once" | "always" | "everywhere" | "no", text?: string) => {
    setBusy(true);
    setError("");
    try {
      const trimmed = text?.trim();
      const body = answer === "no" && trimmed ? { answer, text: trimmed } : { answer };
      const updated = (await api.post(`/chat/questions/${q.id}`, body)) as Question;
      onAnswered(updated?.id ? updated : { ...q, status: answer, answerText: trimmed ?? null });
    } catch (e: any) {
      setError(e?.message || "Failed to send answer");
    } finally {
      setBusy(false);
    }
  };

  return (
    <section role="group" aria-label="Question from the agent" className="rounded-xl border border-white/10 bg-surface-container p-3 space-y-2">
      <span role="status" className="sr-only">Question from the agent waiting for your answer</span>
      {heading(q.detail) && <p className="font-medium">{heading(q.detail)}</p>}
      <QuestionBody detail={q.detail} summary={q.summary} projectName={projectName} />
      {q.lastSentence && <p className="text-xs text-on-surface-variant">{q.lastSentence}</p>}
      {marked && (
        <p className="text-xs text-on-surface-variant">Read from the web: {q.origins.join(", ")}</p>
      )}
      {!askingNo ? (
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className={BTN_MAIN} disabled={busy} onClick={() => void submit("once")}>
            Allow once
          </button>
          {browser && (
            <>
              <button type="button" className={button} disabled={busy} onClick={() => void submit("always")}>
                Allow in this chat
              </button>
              <button type="button" className={button} disabled={busy} onClick={() => void submit("everywhere")}>
                Always allow
              </button>
            </>
          )}
          {alwaysWhat && (
            <button
              type="button"
              className={button}
              disabled={busy}
              onClick={() => void submit("always")}
            >
              Always in this chat: {alwaysWhat}
            </button>
          )}
          <button ref={noBtnRef} type="button" className={button} disabled={busy} onClick={() => { setAskingNo(true); setError(""); }}>
            No
          </button>
          {error && <span role="alert" className="text-error text-xs">{error}</span>}
        </div>
      ) : (
        <div
          className="flex flex-wrap items-center gap-2"
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.stopPropagation();
              setAskingNo(false);
              setReason("");
              setError("");
            }
          }}
        >
          <input
            ref={inputRef}
            type="text"
            aria-label="Tell it why (optional)"
            placeholder="Tell it why (optional)"
            value={reason}
            disabled={busy}
            onChange={(e) => setReason(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                void submit("no", reason);
              }
            }}
            className={`${FIELD} flex-1 min-w-48`}
          />
          <button type="button" className={button} disabled={busy} onClick={() => void submit("no", reason)}>
            Send
          </button>
          {error && <span role="alert" className="text-error text-xs">{error}</span>}
        </div>
      )}
    </section>
  );
}

function AnsweredItem({ question: q, projectName }: { question: Question; projectName?: string }) {
  const [open, setOpen] = useState(false);
  const label = ANSWERED[q.status] ?? q.status;
  return (
    <div className="space-y-1">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex items-center gap-1 h-6 text-xs text-on-surface-variant hover:text-on-surface"
      >
        <span aria-hidden="true" className={`material-symbols-outlined text-[16px] text-outline transition-transform ${open ? "rotate-180" : ""}`}>expand_more</span>
        {done(label)}
      </button>
      {open && (
        <div className="pl-5 space-y-1 text-xs text-on-surface-variant">
          <QuestionBody detail={q.detail} summary={q.summary} projectName={projectName} />
          {q.lastSentence && <p>{q.lastSentence}</p>}
          {q.answerText && <p>Why: {q.answerText}</p>}
        </div>
      )}
    </div>
  );
}

export function QuestionList({ sessionId, projectName, pending }: { sessionId: string; projectName?: string; pending: boolean }) {
  const queryClient = useQueryClient();
  const [answered, setAnswered] = useState<Question[]>([]);

  useEffect(() => { setAnswered([]); }, [sessionId]);

  const query = useQuery<{ questions?: Question[] }>({
    queryKey: ["chat", "questions", sessionId],
    queryFn: () => api.get(`/chat/sessions/${sessionId}/questions`) as Promise<{ questions?: Question[] }>,
  });

  const openQuestions = (query.data?.questions ?? []).filter((q) => !answered.some((a) => a.id === q.id));
  if (!openQuestions.length && !(pending && answered.length)) return null;

  const handleAnswered = (updated: Question) => {
    setAnswered((prev) => (prev.some((x) => x.id === updated.id) ? prev : [...prev, updated]));
    void queryClient.invalidateQueries({ queryKey: ["chat", "questions", sessionId] });
    void queryClient.invalidateQueries({ queryKey: ["chat", "sessions"] });
  };

  return (
    <div className="space-y-2">
      {pending && answered.map((q) => <AnsweredItem key={q.id} question={q} projectName={projectName} />)}
      {openQuestions.map((q) => <QuestionItem key={q.id} question={q} projectName={projectName} onAnswered={handleAnswered} />)}
    </div>
  );
}

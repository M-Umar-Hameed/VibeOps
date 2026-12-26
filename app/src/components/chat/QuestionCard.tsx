import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../../lib/api.js";
import { FIELD } from "../../lib/ui.js";
import type { Question } from "../../api/chat.js";
import { button, done } from "./ProposalCard.js";

const COMMAND_TOOLS = new Set(["bash", "powershell", "shell", "run_command", "exec", "terminal"]);
const EDIT_TOOLS = new Set([
  "edit", "write", "multiedit", "notebookedit",
  "write_file", "edit_file", "create_file", "delete_file", "patch", "apply_patch",
  "write_to_file", "replace_file_content", "multi_replace_file_content", "save_file",
]);

function toolKind(tool: string): "command" | "edit" | "other" {
  const lower = tool.trim().toLowerCase();
  if (COMMAND_TOOLS.has(lower)) return "command";
  if (EDIT_TOOLS.has(lower)) return "edit";
  return "other";
}

function commandPrefix(cmd: string): string {
  return cmd.trim().split(/\s+/).filter(Boolean).slice(0, 2).join(" ");
}

function editPath(q: Question): string {
  return q.summary.startsWith(`${q.tool} `) ? q.summary.slice(q.tool.length + 1) : q.summary;
}

const ANSWERED: Record<string, string> = {
  once: "Allowed once",
  always: "Always allowed in this chat",
  no: "Declined",
  expired: "Timed out",
  stopped: "Stopped",
};

function QuestionItem({ question: q, onAnswered }: { question: Question; onAnswered: (updated: Question) => void }) {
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

  const kind = toolKind(q.tool);
  const marked = q.origins.length > 0;
  const prefix = kind === "command" ? commandPrefix(q.summary) : "";
  const canAlways = !marked && kind !== "other" && (kind === "edit" || !!prefix);
  const alwaysWhat = kind === "edit" ? "all file changes" : `commands that begin with ${prefix}`;

  const submit = async (answer: "once" | "always" | "no", text?: string) => {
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
      {kind === "command" ? (
        <pre className="font-mono text-xs text-on-surface whitespace-pre-wrap [overflow-wrap:anywhere]">{q.summary}</pre>
      ) : kind === "edit" ? (
        <p className="text-sm text-on-surface">
          <span>{q.tool} </span>
          <span className="font-mono text-xs [overflow-wrap:anywhere]">{editPath(q)}</span>
        </p>
      ) : (
        <p className="font-mono text-xs text-on-surface [overflow-wrap:anywhere]">{q.summary}</p>
      )}
      {q.lastSentence && <p className="text-xs text-on-surface-variant">{q.lastSentence}</p>}
      {marked && (
        <p className="text-xs text-on-surface-variant">Read from the web: {q.origins.join(", ")}</p>
      )}
      {!askingNo ? (
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className={button} disabled={busy} onClick={() => void submit("once")}>
            Allow once
          </button>
          {canAlways && (
            <button
              type="button"
              className={button}
              disabled={busy}
              title={alwaysWhat}
              onClick={() => void submit("always")}
            >
              Always in this chat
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

function AnsweredItem({ question: q }: { question: Question }) {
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
          <p className="font-mono [overflow-wrap:anywhere]">{q.summary}</p>
          {q.lastSentence && <p>{q.lastSentence}</p>}
          {q.answerText && <p>Why: {q.answerText}</p>}
        </div>
      )}
    </div>
  );
}

export function QuestionList({ sessionId }: { sessionId: string }) {
  const queryClient = useQueryClient();
  const [answered, setAnswered] = useState<Question[]>([]);

  useEffect(() => { setAnswered([]); }, [sessionId]);

  const query = useQuery<{ questions?: Question[] }>({
    queryKey: ["chat", "questions", sessionId],
    queryFn: () => api.get(`/chat/sessions/${sessionId}/questions`) as Promise<{ questions?: Question[] }>,
  });

  const openQuestions = (query.data?.questions ?? []).filter((q) => !answered.some((a) => a.id === q.id));
  if (!openQuestions.length && !answered.length) return null;

  const handleAnswered = (updated: Question) => {
    setAnswered((prev) => (prev.some((x) => x.id === updated.id) ? prev : [...prev, updated]));
    void queryClient.invalidateQueries({ queryKey: ["chat", "questions", sessionId] });
    void queryClient.invalidateQueries({ queryKey: ["chat", "sessions"] });
  };

  return (
    <div className="space-y-2">
      {answered.map((q) => <AnsweredItem key={q.id} question={q} />)}
      {openQuestions.map((q) => <QuestionItem key={q.id} question={q} onAnswered={handleAnswered} />)}
    </div>
  );
}

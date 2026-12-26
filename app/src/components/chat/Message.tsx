import { useEffect, useRef, useState, type ReactNode } from "react";
import { attachmentFile, Markdown } from "../Markdown.js";
import { AttachmentImage } from "../AttachmentImage.js";
import { Steps, type StepsState } from "./Steps.js";
import { InfoLine } from "./InfoLine.js";
import { button } from "./ProposalCard.js";
import type { ChatMessage, ModelOption, Step } from "../../api/chat.js";

const IMAGE_RE = /!\[([^[\]\n]{0,500})\]\(([^()\n]{1,2000})\)/g;

export function splitImages(body: string) {
  const images: { markdown: string; name: string; file: string }[] = [];
  const text = body.replace(IMAGE_RE, (markdown, name: string, path: string) => {
    const file = attachmentFile(path);
    if (!file) return markdown;
    images.push({ markdown, name, file });
    return "";
  });
  return { text: images.length ? text.trimEnd() : body, images };
}

const action = "text-xs text-on-surface-variant hover:text-on-surface disabled:opacity-50";

export function CopyButton({ text }: { text: string }) {
  const [label, setLabel] = useState<"Copy" | "Copied" | "Copy failed">("Copy");
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => { clearTimeout(timer.current); }, []);
  const flash = (next: "Copied" | "Copy failed") => {
    setLabel(next);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setLabel("Copy"), 2000);
  };
  return (
    <button type="button" className={action}
      onClick={() => {
        const clip = navigator.clipboard;
        if (!clip?.writeText) { flash("Copy failed"); return; }
        void clip.writeText(text).then(() => flash("Copied"), () => flash("Copy failed"));
      }}>
      {label}
    </button>
  );
}

export function UserMessage({ body, onEdit, children }: { body: string; onEdit?: () => void; children?: ReactNode }) {
  const { text, images } = splitImages(body);
  return (
    <div className="group flex flex-col items-end gap-1">
      <div className="max-w-[85%] rounded-xl bg-surface-container-high px-3 py-2 space-y-2">
        {text && <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{text}</p>}
        {images.map((i) => <div key={i.markdown}><AttachmentImage file={i.file} alt={i.name} /></div>)}
      </div>
      {children ?? (
        <div className="flex gap-3 h-4 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100">
          <CopyButton text={text} />
          {onEdit && <button type="button" className={action} onClick={onEdit}>Edit</button>}
        </div>
      )}
    </div>
  );
}

export function stepsOf(m: ChatMessage): Step[] {
  return m.meta?.steps ?? (m.toolCalls ?? []).map((t, id) => ({ ...t, id, state: "ok" as const }));
}

const ENDED = { timeout: "ran out of time.", stopped: "Stopped.", interrupted: "Interrupted." };

export function AgentMessage({ message: m, onRetry, onContinue, onTicket, onOtherAgent, options, openId, stepsInitial, copy, children }: {
  message: ChatMessage;
  onRetry?: () => void;
  onContinue?: () => void;
  onTicket: () => void;
  onOtherAgent?: (model: string) => void;
  options: ModelOption[];
  openId?: number | null;
  stepsInitial?: StepsState;
  copy?: string;
  children?: ReactNode;
}) {
  const [choosing, setChoosing] = useState(false);
  const meta = m.meta;
  const agent = meta?.agent ?? "The agent";
  const stepList = stepsOf(m);
  const hitLimit = meta?.status === "failed" && !!meta.error?.startsWith("Stopped after ");
  const retry = onRetry && <button type="button" className={button} onClick={onRetry}>Try again</button>;
  return (
    <div data-message-id={m.id} className="space-y-2">
      <Steps steps={stepList} openId={openId} initial={stepsInitial} copy={copy} />
      {m.body && <Markdown text={m.body} />}
      {children}
      {meta?.status === "failed" && (
        <div className="rounded-xl border border-error/40 p-3 space-y-2">
          <p className="text-error">{hitLimit ? meta.error : `${agent} stopped with an error`}</p>
          {meta.error && (
            <details className="text-xs text-on-surface-variant">
              <summary className="cursor-pointer">Details</summary>
              <pre className="mt-1 max-h-[240px] overflow-auto font-mono whitespace-pre-wrap [overflow-wrap:anywhere]">{meta.error}</pre>
            </details>
          )}
          {(onRetry || (hitLimit && onContinue)) && (
            <div className="flex flex-wrap gap-2">
              {hitLimit && onContinue && <button type="button" className={button} onClick={onContinue}>Continue</button>}
              {retry}
              {onRetry && onOtherAgent && (choosing ? (
                <select autoFocus aria-label="Other agent" defaultValue="" onChange={(e) => onOtherAgent(e.target.value)}
                  className="h-9 px-3 rounded-lg bg-surface-container-high border border-white/10 text-sm">
                  <option value="" disabled>Choose an agent</option>
                  {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                </select>
              ) : (
                <button type="button" className={button} onClick={() => setChoosing(true)}>Use another agent</button>
              ))}
            </div>
          )}
        </div>
      )}
      {meta && meta.status !== "ok" && meta.status !== "failed" && (
        <div className="flex items-center gap-3 text-on-surface-variant">
          <span>{meta.status === "timeout" ? `${agent} ${ENDED.timeout}` : ENDED[meta.status]}</span>
          {onContinue && (meta.status === "stopped" || meta.status === "timeout" || meta.status === "interrupted") && (
            <button type="button" className={action} onClick={onContinue}>Continue</button>
          )}
          {onRetry && <button type="button" className={action} onClick={onRetry}>Try again</button>}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <InfoLine meta={meta} stepCount={stepList.length} />
        <CopyButton text={m.body} />
        {onRetry && (!meta || meta.status === "ok") && <button type="button" className={action} onClick={onRetry}>Try again</button>}
        <button type="button" className={action} onClick={onTicket}>Make a ticket</button>
      </div>
    </div>
  );
}

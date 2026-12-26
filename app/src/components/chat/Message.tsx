import { useState, type ReactNode } from "react";
import { attachmentFile, Markdown } from "../Markdown.js";
import { AttachmentImage } from "../AttachmentImage.js";
import { Steps, duration } from "./Steps.js";
import { button } from "./ProposalCard.js";
import { shownModel, type ChatMessage, type ModelOption, type Step } from "../../api/chat.js";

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
  const [copied, setCopied] = useState(false);
  return (
    <button type="button" className={action}
      onClick={() => { void navigator.clipboard?.writeText(text).then(() => setCopied(true), () => {}); }}>
      {copied ? "Copied" : "Copy"}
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

export function AgentMessage({ message: m, onRetry, onTicket, onOtherAgent, options, openId, children }: {
  message: ChatMessage;
  onRetry?: () => void;
  onTicket: () => void;
  onOtherAgent?: (model: string) => void;
  options: ModelOption[];
  openId?: number | null;
  children?: ReactNode;
}) {
  const [choosing, setChoosing] = useState(false);
  const meta = m.meta;
  const agent = meta?.agent ?? "The agent";
  const info = [
    meta?.agent && (meta.model ? `${meta.agent} / ${shownModel(meta.model)}` : meta.agent),
    meta?.ms ? duration(meta.ms) : "",
    meta?.tokens ? `${meta.tokens.toLocaleString("en-US")} tokens` : "",
    meta?.cost ? `$${(meta.cost / 1e6).toFixed(meta.cost < 10_000 ? 4 : 2)}` : "",
  ].filter(Boolean).join(", ");
  const retry = onRetry && <button type="button" className={button} onClick={onRetry}>Try again</button>;
  return (
    <div data-message-id={m.id} className="space-y-2">
      <Steps steps={stepsOf(m)} openId={openId} />
      {m.body && <Markdown text={m.body} />}
      {children}
      {meta?.status === "failed" && (
        <div className="rounded-xl border border-error/40 p-3 space-y-2">
          <p className="text-error">{agent} stopped with an error</p>
          {meta.error && (
            <details className="text-xs text-on-surface-variant">
              <summary className="cursor-pointer">Details</summary>
              <pre className="mt-1 max-h-[240px] overflow-auto font-mono whitespace-pre-wrap [overflow-wrap:anywhere]">{meta.error}</pre>
            </details>
          )}
          {onRetry && (
            <div className="flex flex-wrap gap-2">
              {retry}
              {onOtherAgent && (choosing ? (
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
          {onRetry && <button type="button" className={action} onClick={onRetry}>Try again</button>}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        {info && <span className="text-xs text-outline">{info}</span>}
        <CopyButton text={m.body} />
        {onRetry && (!meta || meta.status === "ok") && <button type="button" className={action} onClick={onRetry}>Try again</button>}
        <button type="button" className={action} onClick={onTicket}>Make a ticket</button>
      </div>
    </div>
  );
}

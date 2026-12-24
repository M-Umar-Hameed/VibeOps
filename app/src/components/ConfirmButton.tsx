import { useEffect, useRef, useState, type ReactNode } from "react";
import { BTN } from "../lib/ui.js";

// Asks in place. Not window.confirm: in the desktop window the dialog plugin replaces it with a function that returns
// a promise, so every question counted as answered with yes.
export function ConfirmButton({ children, question, confirmLabel, onConfirm, className = BTN, disabled }: {
  children: ReactNode; question: string; confirmLabel: string; onConfirm: () => void; className?: string; disabled?: boolean;
}) {
  const [asking, setAsking] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const asked = useRef(false);

  useEffect(() => {
    if (!asking && asked.current) button.current?.focus();
    asked.current = asking;
  }, [asking]);

  if (!asking) {
    return <button ref={button} type="button" className={className} disabled={disabled} onClick={() => setAsking(true)}>{children}</button>;
  }
  return (
    <div role="group" aria-label={question} className="flex flex-wrap items-center gap-2"
      onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); setAsking(false); } }}>
      <span className="text-xs text-on-surface-variant">{question}</span>
      <button type="button" className={`${BTN} !text-error`} onClick={() => { setAsking(false); onConfirm(); }}>{confirmLabel}</button>
      <button type="button" autoFocus className={BTN} onClick={() => setAsking(false)}>Cancel</button>
    </div>
  );
}

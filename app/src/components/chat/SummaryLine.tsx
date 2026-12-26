import { useState } from "react";

export function SummaryLine({ count, body, from }: { count: number; body: string; from?: { title: string; program: string } }) {
  const [open, setOpen] = useState(false);
  const label = from
    ? `From an earlier session: ${from.title}, ${from.program}`
    : `${count} ${count === 1 ? "message" : "messages"} summarised`;
  return (
    <div className="text-xs text-outline">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex items-center gap-1 h-6 hover:text-on-surface transition-colors duration-150"
      >
        <span aria-hidden="true" className={`material-symbols-outlined text-[16px] transition-transform duration-150 ${open ? "rotate-180" : ""}`}>expand_more</span>
        <span>{label}</span>
      </button>
      {open && (
        <div className="mt-1 pl-5 text-on-surface-variant whitespace-pre-wrap [overflow-wrap:anywhere]">
          {body}
        </div>
      )}
    </div>
  );
}

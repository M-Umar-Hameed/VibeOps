import { useEffect, useState } from "react";
import type { Step } from "../../api/chat.js";

export function duration(ms: number) {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
}

export function stepWords(step: Step): string {
  const input = (step.input ?? {}) as Record<string, unknown>;
  const v = (...keys: string[]) => keys.map((k) => input[k]).find((x) => typeof x === "string" && x) as string | undefined;
  const say = (words: string, value: string | undefined) => (value === undefined ? step.name : `${words} ${value}`);
  const name = step.name.replace(/^mcp__.+?__/, "");
  switch (name) {
    case "knowledge_search": return say("Searched knowledge:", v("query"));
    case "ticket_read": return say("Read ticket", v("id"));
    case "Read": return say("Read", v("file_path", "path"));
    case "Grep": return say("Searched files for", v("pattern"));
    case "Glob": return say("Listed files", v("pattern"));
    case "board_tickets": return "Listed board tickets";
    case "run_read": // the name until December 2026
    case "forge_log": return say("Read the last run of ticket", v("ticketId"));
    case "browser_snapshot": return "Looked at the page";
    case "browser_read": return "Read part of the page";
    case "browser_act": return v("targetOrigin") ? say("Acted on page", v("targetOrigin")) : "Acted on a page";
    default: return step.name;
  }
}

function Timer() {
  const [start] = useState(Date.now);
  const [now, setNow] = useState(start);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  return <span className="text-outline">{duration(now - start)}</span>;
}

const show = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v, null, 2));
const monoClass = "max-h-[240px] overflow-auto rounded-lg bg-surface-container-lowest p-3 font-mono text-xs whitespace-pre-wrap [overflow-wrap:anywhere]";

export function Steps({ steps, live, openId }: { steps: Step[]; live?: boolean; openId?: number | null }) {
  const [open, setOpen] = useState(false);
  const [detail, setDetail] = useState<number | null>(null);
  useEffect(() => {
    if (openId != null && steps.some((s) => s.id === openId)) {
      setOpen(true);
      setDetail(openId);
    }
  }, [openId]);
  if (!steps.length) return null;
  const ms = steps.reduce((sum, s) => sum + (s.ms ?? 0), 0);
  const count = `${steps.length} ${steps.length === 1 ? "step" : "steps"}`;
  const summary = `${count}${ms >= 1000 ? `, ${duration(ms)}` : ""}`;
  const current = live ? ([...steps].reverse().find((s) => s.state === "running") ?? steps[steps.length - 1]) : undefined;
  return (
    <div data-testid="tool-trace" className="text-xs">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}
        className="flex items-center gap-1 h-6 text-on-surface-variant hover:text-on-surface">
        <span aria-hidden="true" className="material-symbols-outlined text-[18px] text-outline">{open ? "expand_more" : "chevron_right"}</span>
        {current ? (
          <>
            <span>{stepWords(current)}</span>
            <span>, {count}</span>
          </>
        ) : summary}
      </button>
      {open && (
        <ul>
          {steps.map((s) => (
            <li key={s.id} data-testid="tool-trace-entry">
              <button type="button" aria-expanded={detail === s.id} onClick={() => setDetail(detail === s.id ? null : s.id)}
                className={`flex w-full items-center gap-2 min-h-6 ${s.parent !== undefined ? "pl-10" : "pl-[22px]"} text-left text-on-surface-variant hover:text-on-surface`}>
                <span className="[overflow-wrap:anywhere]">{stepWords(s)}</span>
                {s.summary && <span className="text-outline truncate min-w-0">{s.summary}</span>}
                {s.state === "failed" && <span className="text-error">failed</span>}
                {live && s.state === "running" && <Timer />}
              </button>
              {detail === s.id && (
                <div className={`${s.parent !== undefined ? "ml-10" : "ml-[22px]"} my-1 space-y-1`}>
                  <pre className={monoClass}>{show(s.input)}</pre>
                  {s.result && <pre className={monoClass}>{s.result}</pre>}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

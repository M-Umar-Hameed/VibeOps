import { useEffect, useState } from "react";
import type { Step } from "../../api/chat.js";
import { apiFetchBlob } from "../../api/client.js";

export function duration(ms: number) {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
}

function relativeCopyPath(p: string, copy?: string): string {
  if (!copy) return p;
  const escaped = copy.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`^.*[\\\\/]chat[\\\\/]${escaped}[\\\\/]`);
  if (!re.test(p)) return p;
  return p.replace(re, "").replace(/\\/g, "/");
}

function hostOf(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).hostname || url;
  } catch {
    return url;
  }
}

export function stepWords(step: Step, copy?: string): string {
  const input = (step.input ?? {}) as Record<string, unknown>;
  const v = (...keys: string[]) => keys.map((k) => input[k]).find((x) => typeof x === "string" && x) as string | undefined;
  const say = (words: string, value: string | undefined) => (value === undefined ? step.name : `${words} ${value}`);
  const running = step.state === "running";
  const t = (done: string, active: string) => (running ? active : done);
  const rel = (p: string | undefined) => (p === undefined ? undefined : relativeCopyPath(p, copy));
  const cmd = (s: string | undefined) => (s === undefined ? undefined : s.replace(/\s+/g, " ").trim().slice(0, 80));
  const name = step.name.replace(/^mcp__.+?__/, "");
  switch (name) {
    case "knowledge_search": return say(t("Searched knowledge:", "Searching knowledge:"), v("query"));
    case "ticket_read": return say(t("Read ticket", "Reading ticket"), v("id"));
    case "read_file":
    case "view_file":
    case "Read": return say(t("Read", "Reading"), rel(v("file_path", "path", "AbsolutePath", "Path")));
    case "list_files":
    case "list_dir": return t("Listed files", "Listing files");
    case "search":
    case "grep_search":
    case "Grep": return say(t("Searched files for", "Searching files for"), v("pattern", "Query"));
    case "find_by_name":
    case "Glob": return say(t("Listed files", "Listing files"), v("pattern", "Pattern"));
    case "edit_file":
    case "replace_file_content":
    case "multi_replace_file_content":
    case "Edit": return say(t("Changed", "Changing"), rel(v("file_path", "path", "Path", "TargetFile")));
    case "write_file":
    case "write_to_file":
    case "Write": return say(t("Wrote", "Writing"), rel(v("file_path", "path", "Path", "TargetFile")));
    case "run":
    case "run_command":
    case "command_execution":
    case "Bash":
    case "PowerShell": return say(t("Ran", "Running"), cmd(v("command", "CommandLine")));
    case "file_change": {
      const list = Array.isArray(input.changes) ? input.changes : [];
      const paths = list
        .map((c) => (c && typeof c === "object" && typeof (c as { path?: unknown }).path === "string" ? rel((c as { path: string }).path) : undefined))
        .filter((p): p is string => !!p);
      return paths.length ? `${t("Changed", "Changing")} ${paths.join(", ")}` : step.name;
    }
    case "todo":
    case "TodoWrite": return t("Updated the step list", "Updating the step list");
    case "Task":
    case "helper": {
      const task = v("task", "prompt", "description");
      return task ? `Helper: ${task.slice(0, 60)}` : step.name;
    }
    case "web_search": return say(t("Searched the web for", "Searching the web for"), v("query"));
    case "web_read": return say(t("Read", "Reading"), hostOf(v("url")));
    case "skill_read": return say(t("Read the skill", "Reading the skill"), v("name"));
    case "thinking": return t("Thought", "Thinking");
    case "summary": return t("Summarised older messages", "Summarising older messages");
    case "board_tickets": return "Listed board tickets";
    case "run_read": // the name until December 2026
    case "forge_log": return say(t("Read the last run of ticket", "Reading the last run of ticket"), v("ticketId"));
    case "browser_snapshot": return "Looked at the page";
    case "browser_read": return "Read part of the page";
    case "browser_marks": return "Marked the page";
    case "browser_act": return v("targetOrigin") ? say("Acted on page", v("targetOrigin")) : "Acted on a page";
    default: return step.name;
  }
}

export function stepSummary(step: Step): string {
  const s = step.summary ?? "";
  if (!s) return "";
  const name = step.name.replace(/^mcp__.+?__/, "");
  if (name === "thinking" || name === "summary") return "";
  if (name === "edit_file" || name === "Edit" || name === "write_file" || name === "Write" || name === "write_to_file" || name === "replace_file_content" || name === "multi_replace_file_content") {
    return step.state === "failed" ? s : (s.match(/\+\d+ -\d+$/)?.[0] ?? "");
  }
  if (name === "run" || name === "Bash" || name === "PowerShell" || name === "run_command" || name === "command_execution") {
    return s.match(/exit \d+$/)?.[0] ?? "";
  }
  return s;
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

const MARKS_FILE = /marks-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.png/i;

// The picture of browser_marks: small in the steps, a click makes it large. It comes through the
// authenticated client, a plain <img src> carries no key.
function MarksPicture({ chat, file }: { chat: string; file: string }) {
  const [url, setUrl] = useState<string | null>(null);
  const [large, setLarge] = useState(false);
  useEffect(() => {
    let objectUrl: string | null = null;
    let cancelled = false;
    apiFetchBlob(`/chat/sessions/${chat}/marks/${file}`)
      .then((blob) => { if (!cancelled) { objectUrl = URL.createObjectURL(blob); setUrl(objectUrl); } })
      .catch(() => {});
    return () => { cancelled = true; if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [chat, file]);
  if (!url) return null;
  return (
    <button type="button" aria-label={large ? "Show the picture small" : "Show the picture large"} onClick={() => setLarge(!large)} className="block">
      <img src={url} alt="The page with numbered marks" className={`rounded-lg border border-white/10 ${large ? "w-full" : "max-h-24"}`} />
    </button>
  );
}

const show = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v, null, 2));
const monoClass = "max-h-[240px] overflow-auto rounded-lg bg-surface-container-lowest p-3 font-mono text-xs whitespace-pre-wrap [overflow-wrap:anywhere]";

export type StepsState = { open: boolean; detail: number | null };

export function Steps({ steps, live, openId, copy, initial, onState }: {
  steps: Step[];
  live?: boolean;
  openId?: number | null;
  copy?: string;
  initial?: StepsState;
  onState?: (s: StepsState) => void;
}) {
  const [open, setOpen] = useState(initial?.open ?? false);
  const [detail, setDetail] = useState<number | null>(
    initial?.detail != null && steps.some((s) => s.id === initial.detail) ? initial.detail : null,
  );
  useEffect(() => {
    if (openId != null && steps.some((s) => s.id === openId)) {
      setOpen(true);
      setDetail(openId);
      onState?.({ open: true, detail: openId });
    }
  }, [openId]);
  if (!steps.length) return null;
  const ms = steps.reduce((sum, s) => sum + (s.ms ?? 0), 0);
  const count = `${steps.length} ${steps.length === 1 ? "step" : "steps"}`;
  const summary = `${count}${ms >= 1000 ? `, ${duration(ms)}` : ""}`;
  const current = live ? ([...steps].reverse().find((s) => s.state === "running") ?? steps[steps.length - 1]) : undefined;
  return (
    <div data-testid="tool-trace" className="text-xs">
      <button type="button" aria-expanded={open} onClick={() => { const next = !open; setOpen(next); onState?.({ open: next, detail }); }}
        className="flex items-center gap-1 h-6 text-on-surface-variant hover:text-on-surface">
        <span aria-hidden="true" className="material-symbols-outlined text-[18px] text-outline">{open ? "expand_more" : "chevron_right"}</span>
        {current ? (
          <span>{stepWords(current, copy)}, {count}</span>
        ) : summary}
      </button>
      {open && (
        <ul>
          {steps.map((s) => {
            const extra = stepSummary(s);
            return (
            <li key={s.id} data-testid="tool-trace-entry">
              <button type="button" aria-expanded={detail === s.id} onClick={() => { const next = detail === s.id ? null : s.id; setDetail(next); onState?.({ open, detail: next }); }}
                className={`flex w-full items-center gap-2 min-h-6 ${s.parent !== undefined ? "pl-10" : "pl-[22px]"} text-left text-on-surface-variant hover:text-on-surface`}>
                <span className="[overflow-wrap:anywhere]">{stepWords(s, copy)}</span>
                {extra && <span className="text-outline truncate min-w-0">{extra}</span>}
                {s.state === "failed" && <span className="text-error">failed</span>}
                {live && s.state === "running" && <Timer />}
              </button>
              {detail === s.id && (
                <div className={`${s.parent !== undefined ? "ml-10" : "ml-[22px]"} my-1 space-y-1`}>
                  <pre className={monoClass}>{show(s.input)}</pre>
                  {s.name === "browser_marks" && copy && s.result?.match(MARKS_FILE) && <MarksPicture chat={copy} file={s.result.match(MARKS_FILE)![0]} />}
                  {s.result && <pre className={monoClass}>{s.result}</pre>}
                </div>
              )}
            </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

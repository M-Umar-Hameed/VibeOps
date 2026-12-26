import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "../../lib/api.js";
import { BTN } from "../../lib/ui.js";
import type { FileContent } from "../../api/chat.js";
import { formatBytes, quoteLines } from "./fileFind.js";

const PAGE_LINES = 5000;

function isChangedLine(line: number, ranges: readonly [number, number][]): boolean {
  for (const [start, end] of ranges) {
    if (line >= start && line <= end) return true;
  }
  return false;
}

export function FileViewer({ sessionId, path, line, onAskLines, onBack }: {
  sessionId: string;
  path: string;
  line?: number;
  onAskLines: (quote: string) => void;
  onBack: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const [limit, setLimit] = useState(() => (line && line > PAGE_LINES ? Math.ceil(line / PAGE_LINES) * PAGE_LINES : PAGE_LINES));
  const [anchor, setAnchor] = useState<number | null>(null);
  const [sel, setSel] = useState<[number, number] | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setCopied(false);
    setAnchor(null);
    setSel(null);
    setLimit(line && line > PAGE_LINES ? Math.ceil(line / PAGE_LINES) * PAGE_LINES : PAGE_LINES);
  }, [path]);

  useEffect(() => {
    if (line && line > limit) setLimit(Math.ceil(line / PAGE_LINES) * PAGE_LINES);
  }, [line, limit]);

  const query = useQuery<FileContent>({
    queryKey: ["chat", "copy", sessionId, "content", path],
    queryFn: () => api.get(`/chat/sessions/${sessionId}/files/content?path=${encodeURIComponent(path)}`) as Promise<FileContent>,
  });

  const data = query.data;
  const lines = useMemo(() => {
    if (!data || data.binary) return [];
    const text = data.text.endsWith("\n") ? data.text.slice(0, -1) : data.text;
    return text.length === 0 ? [] : text.split(/\r?\n/);
  }, [data]);

  useEffect(() => {
    if (!line || !data || data.binary || data.path !== path) return;
    const el = scrollRef.current?.querySelector<HTMLElement>(`[data-line="${line}"]`);
    el?.scrollIntoView?.({ block: "center" });
  }, [path, line, data?.path, data?.binary, lines.length]);

  const selectLine = (n: number, shift: boolean) => {
    if (shift && anchor !== null) {
      setSel([Math.min(anchor, n), Math.max(anchor, n)]);
    } else {
      setAnchor(n);
      setSel([n, n]);
    }
  };

  const shown = lines.slice(0, limit);
  const hasMore = lines.length > limit;

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      <div className="shrink-0 flex items-center gap-2 px-3 py-2 border-b border-white/10">
        <button type="button" onClick={onBack} className="text-xs text-on-surface-variant hover:text-on-surface shrink-0">
          Back
        </button>
        <span className="font-mono text-xs text-on-surface truncate flex-1" title={path}>{path}</span>
        <button
          type="button"
          className="text-xs text-on-surface-variant hover:text-on-surface shrink-0"
          onClick={() => {
            void navigator.clipboard?.writeText(path).then(() => setCopied(true), () => {});
          }}
        >
          {copied ? "Copied" : "Copy path"}
        </button>
      </div>
      {query.isError ? (
        <p role="alert" className="p-3 text-error text-xs">{(query.error as Error).message}</p>
      ) : query.isPending ? (
        <p className="p-3 text-xs text-outline">Loading...</p>
      ) : data?.binary ? (
        <p className="p-3 text-xs text-on-surface-variant">Binary file, {formatBytes(data.size)}.</p>
      ) : (
        <>
          {data?.truncated && (
            <p className="shrink-0 px-3 py-1 text-xs text-outline border-b border-white/5">
              File truncated, {formatBytes(data.size)} total.
            </p>
          )}
          <div ref={scrollRef} className="flex-1 min-h-0 overflow-auto font-mono text-xs leading-5">
            {shown.map((text, idx) => {
              const n = idx + 1;
              const changed = data ? isChangedLine(n, data.changedLines) : false;
              const selected = sel !== null && n >= sel[0] && n <= sel[1];
              const isTarget = line === n;
              return (
                <div
                  key={n}
                  data-line={n}
                  data-changed={changed || undefined}
                  className={`flex min-w-max border-l-2 ${changed ? "border-green-400" : "border-transparent"} ${
                    selected || isTarget ? "bg-surface-container-highest" : "hover:bg-surface-container"
                  }`}
                >
                  <button
                    type="button"
                    aria-label={`Line ${n}`}
                    aria-pressed={selected}
                    onClick={(e) => selectLine(n, e.shiftKey)}
                    className="w-12 shrink-0 pr-2 text-right text-outline select-none hover:text-on-surface"
                  >
                    {n}
                  </button>
                  <span className="whitespace-pre pr-3 text-on-surface">{text}</span>
                </div>
              );
            })}
            {hasMore && (
              <div className="p-3">
                <button type="button" className={BTN} onClick={() => setLimit((n) => n + PAGE_LINES)}>
                  Show more
                </button>
              </div>
            )}
          </div>
          {sel && (
            <div className="shrink-0 flex items-center justify-between gap-2 px-3 py-2 border-t border-white/10">
              <span className="font-mono text-xs text-outline">
                {sel[0] === sel[1] ? `Line ${sel[0]}` : `Lines ${sel[0]}-${sel[1]}`}
              </span>
              <button
                type="button"
                className={BTN}
                onClick={() => onAskLines(quoteLines(path, sel[0], sel[1], lines))}
              >
                Ask about these lines
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}

import { useState, useEffect } from "react";
import { api } from "../../lib/api.js";
import type { DiffFile } from "../../lib/diff-parse.js";

type SandboxDiffViewerProps = {
  ticketId?: string;
  diffParsed: DiffFile[];
  selectedActivityFile?: string | null;
  onActivityFileConsumed?: () => void;
  onError: (msg: string) => void;
};

export function SandboxDiffViewer({
  ticketId,
  diffParsed,
  selectedActivityFile,
  onActivityFileConsumed,
  onError,
}: SandboxDiffViewerProps) {
  const [diffMode, setDiffMode] = useState<"changes" | "explain">("changes");
  const [diffExplain, setDiffExplain] = useState<string | null>(null);
  const [explaining, setExplaining] = useState(false);
  const [selectedDiffFile, setSelectedDiffFile] = useState<DiffFile | null>(() => diffParsed[0] || null);

  useEffect(() => {
    setDiffExplain(null);
    setDiffMode("changes");
  }, [ticketId]);

  useEffect(() => {
    setSelectedDiffFile(diffParsed[0] || null);
  }, [diffParsed]);

  useEffect(() => {
    if (selectedActivityFile && diffParsed.length > 0) {
      const match = diffParsed.find(f => f.path === selectedActivityFile);
      if (match) setSelectedDiffFile(match);
      onActivityFileConsumed?.();
    }
  }, [selectedActivityFile, diffParsed, onActivityFileConsumed]);

  const fetchExplain = async (fresh = false) => {
    if (!ticketId) return;
    setExplaining(true);
    onError("");
    try {
      const res = await api.post(`/forge/tickets/${ticketId}/explain-diff${fresh ? "?fresh=true" : ""}`);
      setDiffExplain((res as any).summary);
    } catch (e: any) {
      onError(e.message || "Failed to explain diff");
    } finally {
      setExplaining(false);
    }
  };

  return (
    <div className="flex flex-col border border-white/10 rounded-lg overflow-hidden bg-background/50">
      {ticketId && (
        <div className="flex items-center gap-1 border-b border-white/10 bg-surface-container p-1">
          <button aria-pressed={diffMode === "changes"} onClick={() => setDiffMode("changes")} className={`px-3 py-1.5 text-xs font-semibold rounded ${diffMode === "changes" ? "bg-surface-container-highest text-on-surface" : "text-on-surface-variant hover:text-on-surface hover:bg-white/5"}`}>Changes</button>
          <button aria-pressed={diffMode === "explain"} onClick={() => { setDiffMode("explain"); if (!diffExplain && !explaining) fetchExplain(); }} className={`px-3 py-1.5 text-xs font-semibold rounded ${diffMode === "explain" ? "bg-surface-container-highest text-on-surface" : "text-on-surface-variant hover:text-on-surface hover:bg-white/5"}`}>Explain</button>
        </div>
      )}

      {diffMode === "explain" && (
        <div className="p-4 flex flex-col gap-4">
          <div className="flex items-center justify-between">
            <h4 className="text-[15px] font-semibold text-on-surface">Summary in plain English</h4>
            <button onClick={() => fetchExplain(true)} disabled={explaining} className="px-3 py-1 rounded bg-surface-container hover:bg-white/10 text-xs font-semibold disabled:opacity-50">Regenerate</button>
          </div>
          {explaining && !diffExplain ? (
            <div className="text-sm text-on-surface-variant animate-pulse">Writing the summary</div>
          ) : diffExplain ? (
            <div className="text-sm text-on-surface whitespace-pre-wrap">{diffExplain}</div>
          ) : (
            <div className="text-sm text-error">Failed to load summary.</div>
          )}
        </div>
      )}

      {diffMode === "changes" && (
        <div className="flex flex-col md:flex-row max-h-[600px] overflow-hidden">
          {diffParsed.length > 1 && (
          <div className="w-full md:w-64 border-r border-white/10 overflow-y-auto bg-surface-container-lowest">
            {diffParsed.map(f => (
              <button
                key={f.path}
                onClick={() => setSelectedDiffFile(f)}
                className={`w-full text-left p-2 text-xs font-mono border-b border-white/5 truncate flex items-center justify-between ${selectedDiffFile?.path === f.path ? "bg-surface-container-highest text-on-surface" : "text-on-surface hover:bg-white/5"}`}
              >
                <span className="truncate" title={f.path}>{f.path.split("/").pop()}</span>
                <span className="flex-shrink-0 flex gap-1 ml-2">
                  {f.additions > 0 && <span className="text-green-400">+{f.additions}</span>}
                  {f.deletions > 0 && <span className="text-red-400">-{f.deletions}</span>}
                </span>
              </button>
            ))}
          </div>
          )}
          <div className="flex-1 overflow-y-auto bg-background p-2 font-mono text-code-sm">
            {selectedDiffFile ? (
              <div className="space-y-4">
                <div className="text-xs text-on-surface-variant pb-2 border-b border-white/10">{selectedDiffFile.path}</div>
                {selectedDiffFile.binary ? (
                  <div className="text-on-surface-variant text-center p-8">Binary file differs</div>
                ) : selectedDiffFile.hunks.length === 0 ? (
                  <div className="text-on-surface-variant text-center p-8">No line changed (new empty file, new name or new rights)</div>
                ) : (
                  selectedDiffFile.hunks.map((h, i) => (
                    <div key={i} className="mb-4">
                      <div className="px-2 py-1 text-outline bg-surface-container select-none">{h.header}</div>
                      <div className="overflow-x-auto bg-surface-container-lowest border border-white/5">
                        <div className="w-max min-w-full">
                          {h.rows.map((r, j) => (
                            <div key={j} className={`flex ${r.type === "add" ? "bg-green-500/10 text-green-300" : r.type === "del" ? "bg-red-500/10 text-red-300" : "text-on-surface hover:bg-white/5"}`}>
                              <span className="w-10 shrink-0 pr-2 text-right select-none text-outline">{r.left ?? ""}</span>
                              <span className="w-10 shrink-0 pr-2 text-right select-none text-outline">{r.right ?? ""}</span>
                              <span className="w-4 shrink-0 select-none">{r.type === "add" ? "+" : r.type === "del" ? "-" : ""}</span>
                              <span className="whitespace-pre">{r.text}</span>
                            </div>
                          ))}
                        </div>
                      </div>
                    </div>
                  ))
                )}
              </div>
            ) : (
              <div className="flex h-full items-center justify-center text-on-surface-variant ">Select a file to view</div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

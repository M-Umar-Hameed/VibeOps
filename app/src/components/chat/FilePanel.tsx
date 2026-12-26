import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "../../lib/api.js";
import { FIELD } from "../../lib/ui.js";
import type { FileSearch, FileTree } from "../../api/chat.js";
import { buildTree, rankFiles, type TreeNode } from "./fileFind.js";
import { FileViewer } from "./FileViewer.js";
import { ChangesView } from "./ChangesView.js";

export type PanelState = { open: boolean; wide: boolean };
const panelStates = new Map<string, PanelState>();
export const getPanelState = (sid: string): PanelState => panelStates.get(sid) ?? { open: false, wide: false };
export const setPanelState = (sid: string, next: PanelState): void => { panelStates.set(sid, next); };
export const resetFilePanelState = (): void => { panelStates.clear(); };

function ancestorDirs(path: string): string[] {
  const parts = path.split("/");
  const dirs: string[] = [];
  for (let i = 1; i < parts.length; i++) dirs.push(parts.slice(0, i).join("/"));
  return dirs;
}

function StatusMark({ status }: { status?: "A" | "M" | "D" }) {
  if (!status || status === "D") return null;
  return (
    <span className={`ml-auto pl-2 shrink-0 font-mono text-xs ${status === "A" ? "text-green-400" : "text-on-surface-variant"}`}>
      {status}
    </span>
  );
}

function TreeRows({ nodes, depth, expanded, changed, activePath, onToggleDir, onSelectFile }: {
  nodes: readonly TreeNode[];
  depth: number;
  expanded: ReadonlySet<string>;
  changed: ReadonlyMap<string, "A" | "M" | "D">;
  activePath: string | null;
  onToggleDir: (path: string) => void;
  onSelectFile: (path: string) => void;
}) {
  return (
    <>
      {nodes.map((node) => {
        if (node.kind === "dir") {
          const isOpen = expanded.has(node.path);
          return (
            <div key={node.path}>
              <button
                type="button"
                data-row
                aria-expanded={isOpen}
                onClick={() => onToggleDir(node.path)}
                className="w-full h-8 flex items-center gap-1 pr-2 rounded-lg text-left text-sm text-on-surface-variant hover:bg-surface-container hover:text-on-surface"
              >
                <span className="inline-block shrink-0" aria-hidden="true">{"\u00a0".repeat(depth * 2)}</span>
                <span aria-hidden="true" className={`material-symbols-outlined text-[16px] text-outline transition-transform ${isOpen ? "rotate-180" : "-rotate-90"}`}>
                  expand_more
                </span>
                <span className="truncate">{node.name}</span>
              </button>
              {isOpen && (
                <TreeRows
                  nodes={node.children}
                  depth={depth + 1}
                  expanded={expanded}
                  changed={changed}
                  activePath={activePath}
                  onToggleDir={onToggleDir}
                  onSelectFile={onSelectFile}
                />
              )}
            </div>
          );
        }
        const status = changed.get(node.path);
        const active = node.path === activePath;
        return (
          <button
            key={node.path}
            type="button"
            data-row
            aria-current={active || undefined}
            onClick={() => onSelectFile(node.path)}
            className={`w-full h-8 flex items-center pr-2 rounded-lg text-left text-sm font-mono ${
              active ? "bg-surface-container-highest text-on-surface" : "text-on-surface hover:bg-surface-container"
            }`}
          >
            <span className="inline-block shrink-0" aria-hidden="true">{"\u00a0".repeat(depth * 2 + 2)}</span>
            <span className="truncate">{node.name}</span>
            <StatusMark status={status} />
          </button>
        );
      })}
    </>
  );
}

export function FilePanel({
  sessionId,
  hasProject,
  pending,
  wide,
  onToggleWide,
  onClose,
  view,
  onViewChange,
  preview,
  graph,
  openFile,
  onOpenFile,
  tree,
  treePending,
  treeError,
  searchRef,
  onAskLines,
}: {
  sessionId: string;
  hasProject: boolean;
  pending: boolean;
  wide: boolean;
  onToggleWide: () => void;
  onClose: () => void;
  view: "files" | "changes" | "preview" | "graph";
  onViewChange: (view: "files" | "changes" | "preview" | "graph") => void;
  preview?: (resizing: boolean) => ReactNode;
  graph?: ReactNode;
  openFile: { path: string; line?: number } | null;
  onOpenFile: (file: { path: string; line?: number } | null) => void;
  tree?: FileTree;
  treePending: boolean;
  treeError: Error | null;
  searchRef: React.RefObject<HTMLInputElement | null>;
  onAskLines: (quote: string) => void;
}) {
  const [query, setQuery] = useState("");
  const [searchQ, setSearchQ] = useState("");
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [lastPath, setLastPath] = useState<string | null>(null);
  const [width, setWidth] = useState<number | null>(null);
  const [resizing, setResizing] = useState(false);
  const listRef = useRef<HTMLElement>(null);
  const asideRef = useRef<HTMLElement>(null);
  const dragRef = useRef<{ startX: number; startW: number } | null>(null);

  const clampWidth = (w: number) => {
    const max = Math.max(320, Math.floor(window.innerWidth * 0.8));
    return Math.min(max, Math.max(320, Math.round(w)));
  };

  const currentWidth = () =>
    width ?? asideRef.current?.getBoundingClientRect().width ?? (wide ? window.innerWidth / 2 : 420);

  const onHandlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    dragRef.current = { startX: e.clientX, startW: currentWidth() };
    e.currentTarget.setPointerCapture?.(e.pointerId);
    setResizing(true);
  };

  const onHandlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return;
    setWidth(clampWidth(dragRef.current.startW + (dragRef.current.startX - e.clientX)));
  };

  const endResize = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return;
    dragRef.current = null;
    setResizing(false);
    if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  };

  const onHandleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    setWidth(clampWidth(currentWidth() + (e.key === "ArrowLeft" ? 24 : -24)));
  };

  const trimmed = query.trim();
  useEffect(() => {
    if (trimmed.length < 3) {
      setSearchQ("");
      return;
    }
    const t = setTimeout(() => setSearchQ(trimmed), 300);
    return () => clearTimeout(t);
  }, [trimmed]);

  useEffect(() => {
    setQuery("");
    setSearchQ("");
    setExpanded(new Set());
    setLastPath(null);
  }, [sessionId]);

  useEffect(() => {
    if (!openFile) return;
    setLastPath(openFile.path);
    const dirs = ancestorDirs(openFile.path);
    if (dirs.length) {
      setExpanded((prev) => {
        if (dirs.every((d) => prev.has(d))) return prev;
        const next = new Set(prev);
        for (const d of dirs) next.add(d);
        return next;
      });
    }
  }, [openFile?.path]);

  const files = tree?.files ?? [];
  const changedMap = useMemo(() => {
    const m = new Map<string, "A" | "M" | "D">();
    for (const c of tree?.changed ?? []) m.set(c.path, c.status);
    return m;
  }, [tree?.changed]);

  const nodes = useMemo(() => buildTree(files), [files]);
  const nameHits = useMemo(() => (trimmed ? rankFiles(files, trimmed, 50) : []), [files, trimmed]);

  const searchQuery = useQuery<FileSearch>({
    queryKey: ["chat", "copy", sessionId, "search", searchQ],
    queryFn: () => api.get(`/chat/sessions/${sessionId}/files/search?q=${encodeURIComponent(searchQ)}`) as Promise<FileSearch>,
    enabled: view === "files" && searchQ.length >= 3,
  });

  const toggleDir = (dir: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(dir)) next.delete(dir);
      else next.add(dir);
      return next;
    });
  };

  const move = (e: React.KeyboardEvent) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const rows = Array.from(listRef.current?.querySelectorAll<HTMLButtonElement>("[data-row]") ?? []);
    const at = rows.indexOf(document.activeElement as HTMLButtonElement);
    const next = rows[at < 0 ? 0 : at + (e.key === "ArrowDown" ? 1 : -1)];
    if (next) {
      e.preventDefault();
      next.focus();
    }
  };

  const tabClass = (active: boolean) =>
    `h-8 px-3 rounded-lg text-sm transition-colors duration-150 ${
      active ? "bg-surface-container-highest text-on-surface font-medium" : "text-on-surface-variant hover:text-on-surface hover:bg-surface-container"
    }`;

  return (
    <aside
      ref={asideRef}
      aria-label="File panel"
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          onClose();
        }
      }}
      style={width !== null ? { width } : undefined}
      className={`${width === null ? (wide ? "w-1/2" : "w-[420px]") : ""} max-w-full shrink-0 flex flex-col border-l border-white/10 bg-background max-[1099px]:absolute max-[1099px]:inset-y-0 max-[1099px]:right-0 max-[1099px]:z-30 min-[1100px]:relative`}
    >
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize panel"
        tabIndex={0}
        onPointerDown={onHandlePointerDown}
        onPointerMove={onHandlePointerMove}
        onPointerUp={endResize}
        onPointerCancel={endResize}
        onKeyDown={onHandleKeyDown}
        className="absolute inset-y-0 left-0 w-1.5 -translate-x-1/2 cursor-col-resize z-10 hover:bg-white/10 focus-visible:outline-none focus-visible:bg-primary-fixed-dim/50"
      />
      <div className="h-14 shrink-0 flex items-center gap-1 px-3 border-b border-white/10">
        {hasProject && (
          <>
            <button type="button" aria-pressed={view === "files"} onClick={() => onViewChange("files")} className={tabClass(view === "files")}>
              Files
            </button>
            <button type="button" aria-pressed={view === "changes"} onClick={() => onViewChange("changes")} className={tabClass(view === "changes")}>
              Changes
            </button>
          </>
        )}
        {preview && (
          <button type="button" aria-pressed={view === "preview"} onClick={() => onViewChange("preview")} className={tabClass(view === "preview")}>
            Preview
          </button>
        )}
        {graph && (
          <button type="button" aria-pressed={view === "graph"} onClick={() => onViewChange("graph")} className={tabClass(view === "graph")}>
            Graph
          </button>
        )}
        <div className="flex-1" />
        <button type="button" aria-label={wide ? "Narrow panel" : "Half width"} onClick={() => { setWidth(null); onToggleWide(); }} className="h-8 px-2 rounded-lg text-xs text-on-surface-variant hover:text-on-surface hover:bg-surface-container">
          {wide ? "Narrow" : "Half"}
        </button>
        <button type="button" aria-label="Close files" onClick={onClose} className="h-8 w-8 flex items-center justify-center rounded-lg text-outline hover:text-on-surface hover:bg-surface-container">
          <span aria-hidden="true" className="material-symbols-outlined text-[18px]">close</span>
        </button>
      </div>

      {view === "graph" && graph ? (
        graph
      ) : view === "preview" && preview ? (
        preview(resizing)
      ) : view === "changes" ? (
        <ChangesView sessionId={sessionId} pending={pending} />
      ) : (
        <div className="flex-1 min-h-0 flex flex-col">
          <div className="shrink-0 p-3 border-b border-white/10">
            <input
              ref={searchRef}
              type="search"
              aria-label="Find a file or text"
              placeholder="Find a file or text"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                if (openFile && e.target.value.trim()) onOpenFile(null);
              }}
              onKeyDown={(e) => {
                if (e.key === "ArrowDown" && !openFile) {
                  const first = listRef.current?.querySelector<HTMLButtonElement>("[data-row]");
                  if (first) {
                    e.preventDefault();
                    first.focus();
                  }
                }
              }}
              className={`${FIELD} w-full`}
            />
          </div>

          {openFile ? (
            <FileViewer
              sessionId={sessionId}
              path={openFile.path}
              line={openFile.line}
              onAskLines={onAskLines}
              onBack={() => onOpenFile(null)}
            />
          ) : (
            <nav ref={listRef} aria-label="Files list" onKeyDown={move} className="flex-1 min-h-0 overflow-y-auto px-2 py-2 space-y-1">
              {treePending && !tree && <p className="px-2 text-xs text-outline">Loading...</p>}
              {treeError && !tree && <p role="alert" className="px-2 text-xs text-error">{treeError.message}</p>}
              {!trimmed ? (
                <>
                  <TreeRows
                    nodes={nodes}
                    depth={0}
                    expanded={expanded}
                    changed={changedMap}
                    activePath={lastPath}
                    onToggleDir={toggleDir}
                    onSelectFile={(path) => onOpenFile({ path })}
                  />
                  {tree?.more && <p className="px-2 pt-2 text-xs text-outline">More files are not shown</p>}
                </>
              ) : (
                <>
                  {nameHits.map((path) => (
                    <button
                      key={`f:${path}`}
                      type="button"
                      data-row
                      onClick={() => onOpenFile({ path })}
                      className="w-full h-8 flex items-center px-2 rounded-lg text-left text-xs font-mono text-on-surface hover:bg-surface-container"
                    >
                      <span className="truncate">{path}</span>
                      <StatusMark status={changedMap.get(path)} />
                    </button>
                  ))}
                  {trimmed.length >= 3 && (
                    <>
                      {searchQuery.isError && (
                        <p role="alert" className="px-2 pt-2 text-xs text-error">{(searchQuery.error as Error).message}</p>
                      )}
                      {searchQuery.data?.hits.map((hit, i) => (
                        <button
                          key={`h:${hit.path}:${hit.line}:${i}`}
                          type="button"
                          data-row
                          onClick={() => onOpenFile({ path: hit.path, line: hit.line })}
                          className="w-full py-1.5 px-2 rounded-lg text-left hover:bg-surface-container"
                        >
                          <span className="block font-mono text-xs text-on-surface truncate">{hit.path}:{hit.line}</span>
                          <span className="block font-mono text-xs text-on-surface-variant truncate">{hit.text}</span>
                        </button>
                      ))}
                      {searchQuery.data?.more && <p className="px-2 pt-2 text-xs text-outline">More hits are not shown</p>}
                    </>
                  )}
                  {!nameHits.length && (trimmed.length < 3 || (searchQuery.data && !searchQuery.data.hits.length)) && (
                    <p className="px-2 text-xs text-outline">No match</p>
                  )}
                </>
              )}
            </nav>
          )}
        </div>
      )}
    </aside>
  );
}

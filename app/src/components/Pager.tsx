import { useState, type ReactNode } from "react";

export const PAGE_SIZE = 50;

// Pages an already-filtered list; resetKey returns to the first page when the filter changes,
// and a changed (or newly present) selectedId opens the page that holds it.
export function usePaged<T>(items: T[], resetKey: string = "", selectedId: string | null = null): { rows: T[]; pager: ReactNode } {
  const idx = selectedId ? items.findIndex((i) => (i as { id?: string }).id === selectedId) : -1;
  const [page, setPage] = useState(idx >= 0 ? Math.floor(idx / PAGE_SIZE) : 0);
  const [seen, setSeen] = useState({ resetKey, selectedId, found: idx >= 0 });
  if (seen.resetKey !== resetKey || seen.selectedId !== selectedId || seen.found !== (idx >= 0)) {
    setSeen({ resetKey, selectedId, found: idx >= 0 });
    setPage(idx >= 0 && (seen.selectedId !== selectedId || !seen.found) ? Math.floor(idx / PAGE_SIZE) : 0);
  }
  const pages = Math.max(1, Math.ceil(items.length / PAGE_SIZE));
  const p = Math.min(page, pages - 1);
  const start = p * PAGE_SIZE;
  const rows = items.slice(start, start + PAGE_SIZE);
  const btn = "px-2 py-1 rounded border border-white/10 hover:border-white/20 text-on-surface-variant hover:text-on-surface disabled:opacity-50 disabled:cursor-not-allowed";
  const pager = items.length > PAGE_SIZE && (
    <div className="flex items-center justify-between gap-2 py-2 text-xs text-on-surface-variant">
      <span className="font-code-sm">{`${start + 1}-${start + rows.length} of ${items.length}`}</span>
      <div className="flex gap-2">
        <button type="button" className={btn} disabled={p === 0} title={p === 0 ? "First page" : undefined} onClick={() => setPage(p - 1)}>Prev</button>
        <button type="button" className={btn} disabled={p >= pages - 1} title={p >= pages - 1 ? "Last page" : undefined} onClick={() => setPage(p + 1)}>Next</button>
      </div>
    </div>
  );
  return { rows, pager };
}

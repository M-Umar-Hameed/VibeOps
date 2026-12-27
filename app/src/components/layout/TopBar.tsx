import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { tickets } from "../../api/tickets.js";
import { FIELD } from "../../lib/ui.js";
import { StatusBadge } from "../StatusBadge.js";
import { useProject } from "../../context/project.js";

export function TopBar() {
  const searchInputRef = useRef<HTMLInputElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  
  const [q, setQ] = useState("");
  const [debouncedQ, setDebouncedQ] = useState("");
  const [isOpen, setIsOpen] = useState(false);
  const navigate = useNavigate();
  const { projects, activeProjectId } = useProject();
  const activeProject = projects.find(p => p.id === activeProjectId);

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQ(q), 300);
    return () => clearTimeout(timer);
  }, [q]);

  const searchQ = useQuery({
    queryKey: ["tickets", "search", debouncedQ],
    queryFn: () => tickets.search(debouncedQ),
    enabled: debouncedQ.length > 0,
  });

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        searchInputRef.current?.focus();
      }
      if (e.key === 'Escape') {
        const field = searchInputRef.current;
        // A result had the focus: it goes back to the field (whose onFocus opens, so close after).
        if (containerRef.current?.contains(document.activeElement) && document.activeElement !== field) field?.focus();
        else field?.blur();
        setIsOpen(false);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);

  useEffect(() => {
    const handleMouseUp = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setIsOpen(false);
      }
    };
    document.addEventListener("mouseup", handleMouseUp);
    return () => document.removeEventListener("mouseup", handleMouseUp);
  }, []);

  const handleTicketClick = (id: string) => {
    setIsOpen(false);
    setQ("");
    navigate({ to: "/tickets/$id", params: { id } });
  };

  const handleKeys = (e: React.KeyboardEvent) => {
    const results = Array.from(containerRef.current?.querySelectorAll<HTMLButtonElement>("li button") ?? []);
    if (!results.length) return;
    const i = results.indexOf(e.target as HTMLButtonElement);
    if (e.key === "ArrowDown") {
      e.preventDefault();
      results[Math.min(i + 1, results.length - 1)].focus();
    } else if (e.key === "ArrowUp" && i >= 0) {
      e.preventDefault();
      (i === 0 ? searchInputRef.current : results[i - 1])?.focus();
    } else if (e.key === "Enter" && e.target === searchInputRef.current && q === debouncedQ) {
      // Not while the results are still those of an older text.
      e.preventDefault();
      results[0].click();
    }
  };

  return (
    <header className="h-[52px] shrink-0 flex items-center px-4 md:px-margin-desktop border-b border-white/10 z-40 relative">
      <div className="flex items-center gap-3 relative" ref={containerRef} onKeyDown={handleKeys}>
        <div className="relative hidden sm:block w-80">
          <span className="material-symbols-outlined text-outline text-[18px] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none">search</span>
          <input
            ref={searchInputRef}
            className={`${FIELD} w-full pl-9 pr-16`}
            aria-label="Search tickets" placeholder="Search tickets"
            type="text"
            value={q}
            onChange={(e) => {
              setQ(e.target.value);
              setIsOpen(true);
            }}
            onFocus={() => {
              if (q) setIsOpen(true);
            }}
          />
          <kbd className="absolute right-2 top-1/2 -translate-y-1/2 pointer-events-none text-xs text-outline px-1.5 border border-white/10 rounded font-code-sm">Ctrl K</kbd>
        </div>
        {activeProject && (
          <div className="hidden sm:flex items-center gap-1.5 text-on-surface-variant text-xs">
            <span className="material-symbols-outlined text-[18px]">folder</span>
            <span className="truncate max-w-[150px]">{activeProject.name}</span>
          </div>
        )}

        {isOpen && q && (
          <div className="absolute top-full left-0 mt-2 w-[400px] bg-surface-container-high border border-white/10 rounded-xl shadow-2xl overflow-hidden z-50 flex flex-col p-1">
            {searchQ.isSuccess && searchQ.data?.truncated && (
              <div className="px-3 py-1.5 text-xs text-on-surface-variant">Showing the first 200</div>
            )}
            <div className="max-h-[300px] overflow-y-auto">
              {searchQ.isLoading && <div className="p-4 text-center text-outline text-sm">Searching</div>}
              {searchQ.isError && <div className="p-4 text-center text-error text-sm">Failed to search</div>}
              {searchQ.isSuccess && searchQ.data?.tickets.length === 0 && <div className="p-4 text-center text-outline text-sm">No tickets found</div>}
              {searchQ.isSuccess && searchQ.data?.tickets.length > 0 && (
                <ul className="flex flex-col gap-0.5">
                  {searchQ.data.tickets.map(t => (
                    <li key={t.id}>
                      <button
                        type="button"
                        className="w-full text-left h-11 px-3 rounded-lg hover:bg-white/5 focus:bg-white/5 transition-colors duration-150 cursor-pointer flex items-center gap-3"
                        onClick={() => handleTicketClick(t.id)}
                      >
                        <span className="flex-1 min-w-0 text-sm text-on-surface truncate">{t.title}</span>
                        <StatusBadge status={t.status} />
                        <span className="font-code-sm text-code-sm text-outline">{t.id.substring(0, 8)}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        )}
      </div>
    </header>
  );
}

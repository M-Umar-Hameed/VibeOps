import { Fragment, useEffect, useRef, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { knowledge } from "../api/knowledge.js";
import { notes } from "../api/notes.js";
import { apiFetch } from "../api/client.js";
import { NotesPanel } from "../components/NotesPanel.js";
import { useProject } from "../context/project.js";
import { usePaged } from "../components/Pager.js";
import { useJobs, isActive, JobProgress } from "../components/JobProgress.js";
import type { Hit } from "../api/types.js";

function formatSummary(summary: any) {
  if (!summary || typeof summary !== "object") return "";
  return Object.entries(summary).map(([source, r]: any) => `${source} ${r?.indexed ?? 0}`).join(" · ");
}

const SOURCE_LABEL: Record<string, string> = { vault: "READ_ONLY_VAULT_NODE", repo: "REPO_DOC", chat: "CHAT", session: "SESSION" };

export function splitUntrusted(text: string): { labels: string[]; body: string } {
  const labels: string[] = [];
  const body = text
    .replace(/<UNTRUSTED label="([^"]*)">\n?/g, (_m, l) => { if (!labels.includes(l)) labels.push(l); return ""; })
    .replace(/\n?<\/UNTRUSTED>/g, "");
  return { labels, body };
}

function parseDate(iso?: string): Date | null {
  if (!iso) return null;
  const d = new Date(iso);
  return isNaN(d.getTime()) ? null : d;
}

export function hitTitle(h: Pick<Hit, "sourceKind" | "sourceRef" | "content" | "createdAt">): string {
  if (h.sourceKind === "vault" || h.sourceKind === "repo") return h.sourceRef.replace(/^[0-9a-f-]{36}:/, "");
  if (h.sourceKind === "note") {
    const line = h.content.split("\n").map((l) => l.trim()).find((l) => l.length > 0) ?? "";
    const plain = line.replace(/^(?:[#>*+-]+|\d+\.)\s*/, "").replace(/[`*_[\]]/g, "").trim().slice(0, 80);
    return plain || "Untitled note";
  }
  if (h.sourceKind === "session" || h.sourceKind === "chat") {
    const label = h.sourceKind === "session" ? "Session" : "Chat";
    const d = parseDate(h.createdAt);
    return d ? `${label} · ${d.toLocaleDateString()}` : label;
  }
  return h.sourceRef;
}

export function formatAge(iso?: string): string {
  const d = parseDate(iso);
  if (!d) return "";
  const days = Math.floor((Date.now() - d.getTime()) / 86400000);
  if (days <= 0) return "today";
  if (days < 30) return `${days}d ago`;
  return d.toLocaleDateString();
}

export function scorePct(score: number): string {
  return `${Math.round(Math.min(Math.max(score, 0), 1) * 100)}%`;
}

type KnowledgeUsage = {
  bySource: { kind: string; documents: number; chunks: number; newest: string | null }[];
  byCaller: { caller: string; scope: string; queries: number; hits: number }[];
  byKind: { kind: string; hits: number }[];
  zeroHitSearches?: number;
  totalSearches?: number;
};

const INDEX_KINDS = ["repo", "note", "vault", "session", "chat"] as const;

type SourceRow = { kind: string; ref: string; title: string | null; chunks: number; indexedAt: string };
type SimilarRow = { kind: string; ref: string; title: string | null; score: number; indexedAt: string };
export type SearchHit = { kind: string; ref: string; score: number; exact?: boolean; title?: string };
export const matchText = (h: { score: number; exact?: boolean }) => (h.exact ? "exact words" : scorePct(h.score));
export type SearchRow = { id: string; createdAt: string; caller: string; projectName: string | null; hitCount: number; topScore: number | null; hits: SearchHit[] | null };

export const sourceName = (kind: string, ref: string, title: string | null, createdAt: string) => {
  const name = hitTitle({ sourceKind: kind, sourceRef: ref, content: title ?? "", createdAt });
  // Sessions and chats of one day share a title; the first 8 characters behind the fixed start of the ref differ.
  const id = ref.replace(/^([0-9a-f-]{36}:|rollout-[\dT-]{19}-|claude-mem#|(brain|conversations)\/)/, "").slice(0, 8);
  return kind === "session" || kind === "chat" ? `${name} \u00b7 ${id}` : name;
};

// The most rows /knowledge/sources returns.
const SOURCE_LIST_MAX = 5000;

function RecentSearches({ projectId, onOpen }: { projectId: string | null; onOpen: (h: SearchHit) => void }) {
  const [noHits, setNoHits] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const searches = useQuery({
    queryKey: ["knowledge", "searches", noHits, projectId],
    queryFn: () => apiFetch("/knowledge/searches", noHits || projectId
      ? { query: { ...(noHits ? { noHits: "1" } : {}), ...(projectId ? { project: projectId } : {}) } }
      : undefined) as Promise<SearchRow[]>,
  });

  return (
    <div className="space-y-3">
      <h3 id="recent-searches" className="font-code-label text-sm uppercase tracking-widest text-on-surface-variant">Recent searches</h3>
      <p className="text-xs text-on-surface-variant/70">{projectId ? "Only searches of the selected project." : "Searches from all projects."}</p>
      <label className="flex items-center gap-2 text-sm text-on-surface-variant cursor-pointer">
        <input type="checkbox" checked={noHits} onChange={(e) => setNoHits(e.target.checked)} />
        No result only
      </label>
      {searches.isPending && <div role="status" className="text-center text-on-surface-variant font-code-sm uppercase tracking-widest">Loading searches...</div>}
      {searches.isError && <div className="text-error text-xs">{searches.error.message}</div>}
      {searches.data?.length === 0 && <p className="italic text-on-surface-variant/70">No searches yet</p>}
      {!!searches.data?.length && (
        <table aria-labelledby="recent-searches" className="w-full table-fixed text-left">
          <thead>
            <tr className="font-code-label text-[11px] uppercase tracking-widest text-on-surface-variant border-b border-white/10">
              <th className="py-2 font-normal">Time</th>
              <th className="py-2 font-normal">Caller</th>
              <th className="py-2 font-normal">Project</th>
              <th className="py-2 font-normal w-14 text-right">Hits</th>
              <th className="py-2 font-normal w-24 text-right">Best score</th>
            </tr>
          </thead>
          <tbody className="font-code-sm text-on-surface">
            {searches.data.map((r) => (
              <Fragment key={r.id}>
                <tr className="border-b border-white/5">
                  <td className="py-1 pr-2">
                    <button
                      type="button"
                      aria-expanded={openId === r.id}
                      className="text-left text-primary rounded px-1 py-1 hover:bg-white/5 cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary-fixed-dim"
                      onClick={() => setOpenId(openId === r.id ? null : r.id)}
                    >{new Date(r.createdAt).toLocaleString()}</button>
                  </td>
                  <td className="py-1 pr-2 truncate" title={r.caller}>{r.caller}</td>
                  <td className="py-1 pr-2 truncate">{r.projectName ?? "All projects"}</td>
                  <td className="py-1 text-right tabular-nums">{r.hitCount}</td>
                  <td className="py-1 text-right tabular-nums">{r.topScore === null ? "-" : scorePct(r.topScore)}</td>
                </tr>
                {openId === r.id && (
                  <tr className="border-b border-white/5">
                    <td colSpan={5} className="py-2 pl-4">
                      {!r.hits ? <p className="italic text-on-surface-variant/70">Not recorded</p>
                        : r.hits.length === 0 ? <p className="italic text-on-surface-variant/70">None</p>
                        : r.hits.map((h, i) => (
                          <button
                            key={i}
                            type="button"
                            title={h.ref}
                            className="flex w-full items-center gap-3 text-left px-1 py-1 rounded hover:bg-white/5 cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary-fixed-dim"
                            onClick={() => onOpen(h)}
                          >
                            <span className="w-16 font-code-label text-[11px] uppercase tracking-widest text-on-surface-variant">{h.kind}</span>
                            <span className="flex-1 min-w-0 truncate text-primary">{sourceName(h.kind, h.ref, h.title ?? null, "")}</span>
                            <span className="text-[11px] text-on-surface-variant/70">{matchText(h)}</span>
                          </button>
                        ))}
                    </td>
                  </tr>
                )}
              </Fragment>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

export function KnowledgeScreen() {
  const nav = useNavigate();
  const qc = useQueryClient();
  const { activeProjectId } = useProject();
  const [q, setQ] = useState("");
  const [submitted, setSubmitted] = useState("");
  const [activeSource, setActiveSource] = useState<{kind: string, ref: string, citation: string} | null>(null);
  const [tab, setTab] = useState<"Search" | "Sessions" | "Index">("Search");
  const [sessionFilter, setSessionFilter] = useState("");
  const [sourceFilter, setSourceFilter] = useState("");
  const [kindFilter, setKindFilter] = useState("");
  const panelRef = useRef<HTMLDivElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (activeSource) {
      const el = document.activeElement as HTMLElement | null;
      if (el && el !== document.body && !panelRef.current?.contains(el)) openerRef.current = el;
      headingRef.current?.focus();
    } else {
      if (openerRef.current?.isConnected) openerRef.current.focus();
      openerRef.current = null;
    }
  }, [activeSource]);

  const sq = useQuery({ queryKey: ["knowledge", "search", submitted, activeProjectId], queryFn: () => knowledge.search(submitted, undefined, activeProjectId), enabled: !!submitted });
  const sessionsQuery = useQuery({ queryKey: ["sessions", activeProjectId], queryFn: () => apiFetch("/knowledge/sessions", activeProjectId ? { query: { project: activeProjectId } } : undefined) as Promise<{ref: string, chunkCount: number, created_at: string, excerpt: string}[]>, enabled: tab === "Sessions" });
  const sourcesQuery = useQuery({ queryKey: ["knowledge", "sources", activeProjectId], queryFn: () => apiFetch("/knowledge/sources", activeProjectId ? { query: { project: activeProjectId } } : undefined) as Promise<SourceRow[]>, enabled: tab === "Index" });
  const usageQuery = useQuery({ queryKey: ["knowledge", "usage"], queryFn: () => apiFetch("/system/knowledge-usage") as Promise<KnowledgeUsage>, enabled: tab === "Index" });
  const indexRows = INDEX_KINDS.map((kind) => usageQuery.data?.bySource.find((s) => s.kind === kind) ?? { kind, documents: 0, chunks: 0, newest: null });
  const indexEmpty = !!usageQuery.data && usageQuery.data.bySource.length === 0 && usageQuery.data.byCaller.length === 0;
  
  const sourceQuery = useQuery({
    queryKey: ["source", activeSource?.kind, activeSource?.ref],
    queryFn: () => knowledge.getSource(activeSource!.kind, activeSource!.ref),
    enabled: !!activeSource
  });
  const similarQuery = useQuery({
    queryKey: ["knowledge", "similar", activeSource?.kind, activeSource?.ref, activeProjectId],
    queryFn: () => apiFetch("/knowledge/similar", { query: { kind: activeSource!.kind, ref: activeSource!.ref, ...(activeProjectId ? { project: activeProjectId } : {}) } }) as Promise<SimilarRow[]>,
    enabled: !!activeSource
  });

  const [body, setBody] = useState("");
  const [scope, setScope] = useState("global");
  const [refId, setRefId] = useState("");
  const [saved, setSaved] = useState(false);
  const [terminalOpen, setTerminalOpen] = useState(false);

  const save = useMutation({
    mutationFn: () => notes.save({ body, scope, refId: scope === "global" ? undefined : refId }),
    onSuccess: () => { setSaved(true); setBody(""); setTimeout(() => setSaved(false), 3000); qc.invalidateQueries({ queryKey: ["notes"] }); qc.invalidateQueries({ queryKey: ["knowledge", "sources"] }); },
  });
  const saveError = save.error ? (save.error instanceof Error ? save.error.message : "Failed to save note") : null;

  const [syncResult, setSyncResult] = useState<string | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);

  const filteredSessions = (sessionsQuery.data ?? []).filter((s) => s.ref.includes(sessionFilter));
  const pagedSessions = usePaged(filteredSessions, sessionFilter);

  const needle = sourceFilter.toLowerCase();
  const filteredSources = (sourcesQuery.data ?? []).filter((s) =>
    (!kindFilter || s.kind === kindFilter) && `${sourceName(s.kind, s.ref, s.title, s.indexedAt)}\n${s.title ?? ""}\n${s.ref}`.toLowerCase().includes(needle));
  const pagedSources = usePaged(filteredSources, `${kindFilter}\n${sourceFilter}`);

  const sessionJobs = useJobs({ kind: "sessions" });
  const latest = sessionJobs[0];
  const runningJob = latest && isActive(latest) ? latest : null;

  const sync = useMutation({
    mutationFn: () =>
      apiFetch("/ingest/sessions", { method: "POST", body: {} }) as Promise<Record<string, { indexed: number; skipped: number; failed: number }>>,
    onSuccess: (summary) => {
      setSyncError(null);
      setSyncResult(formatSummary(summary));
      // The source and session lists are what the user is looking at to judge
      // whether sync did anything - stale caches read as "nothing happened".
      qc.invalidateQueries({ queryKey: ["knowledge", "sources"] });
      qc.invalidateQueries({ queryKey: ["sessions"] });
      qc.invalidateQueries({ queryKey: ["jobs"] });
    },
    onError: (e: any) => {
      setSyncError(e instanceof Error ? e.message : String(e));
    },
  });

  const openHit = (h: Pick<Hit, "sourceKind" | "sourceRef" | "citation">) => {
    if (h.sourceKind === "ticket") {
      nav({ to: "/tickets/$id", params: { id: h.sourceRef } });
    } else {
      setActiveSource({ kind: h.sourceKind, ref: h.sourceRef, citation: h.citation });
    }
  };

  return (
    <div className="relative min-h-[calc(100vh-64px)] flex flex-col">
      {/* Command Center Search */}
      <section className="flex-1 flex flex-col items-center pt-16 px-gutter max-w-5xl mx-auto w-full">
        <div className="w-full max-w-3xl space-y-6">
          <div className="text-center space-y-2 mb-8">
            <h2 className="font-headline-lg text-headline-lg text-on-surface">Knowledge</h2>
            <div className="flex justify-center gap-8 mt-4 border-b border-white/10 w-full max-w-sm mx-auto">
              <button 
                className={`font-code-label text-sm uppercase tracking-widest pb-2 border-b-2 transition-colors cursor-pointer ${tab === "Search" ? "border-primary text-primary" : "border-transparent text-on-surface-variant hover:text-on-surface"}`}
                onClick={() => setTab("Search")}
              >Search</button>
              <button 
                className={`font-code-label text-sm uppercase tracking-widest pb-2 border-b-2 transition-colors cursor-pointer ${tab === "Sessions" ? "border-primary text-primary" : "border-transparent text-on-surface-variant hover:text-on-surface"}`}
                onClick={() => setTab("Sessions")}
              >Sessions</button>
              <button
                className={`font-code-label text-sm uppercase tracking-widest pb-2 border-b-2 transition-colors cursor-pointer ${tab === "Index" ? "border-primary text-primary" : "border-transparent text-on-surface-variant hover:text-on-surface"}`}
                onClick={() => setTab("Index")}
              >Index</button>
            </div>
            <div className="flex flex-col items-center justify-center gap-3 pt-4">
              <div className="flex items-center justify-center gap-3">
                <button
                  type="button"
                  className="flex items-center gap-2 px-3 py-1.5 bg-surface-container-lowest border border-white/10 rounded font-code-label text-[11px] uppercase tracking-widest text-on-surface-variant hover:text-primary hover:border-primary/30 transition-colors cursor-pointer disabled:opacity-50"
                  disabled={sync.isPending || !!runningJob}
                  title={runningJob ? (runningJob.trigger === "auto" ? "Auto-sync sweep running" : "Sync already running") : undefined}
                  onClick={() => sync.mutate()}
                >
                  {(sync.isPending || !!runningJob) && <span className="material-symbols-outlined animate-spin text-sm">sync</span>}
                  Sync sessions
                </button>
                {syncError && <span className="text-error text-xs font-code-sm">{syncError}</span>}
              </div>
              {runningJob ? (
                <div className="w-full max-w-sm">
                  <JobProgress job={runningJob} />
                </div>
              ) : syncResult ? (
                <span className="font-code-sm text-[11px] text-on-surface-variant/70">{syncResult}</span>
              ) : latest?.state === "done" && latest.result ? (
                <span className="font-code-sm text-[11px] text-on-surface-variant/70">{formatSummary(latest.result)}</span>
              ) : latest?.state === "failed" ? (
                <div className="w-full max-w-sm">
                  <JobProgress job={latest} />
                </div>
              ) : null}
            </div>
          </div>
          
          {tab === "Search" ? (
            <>
              {/* Large Search Bar */}
              <div className="relative group w-full">
                <div className="absolute -inset-1 bg-gradient-to-r from-primary-fixed-dim to-secondary rounded-lg blur opacity-20 group-focus-within:opacity-40 transition duration-500"></div>
                <div className="relative flex items-center bg-surface-container-lowest border border-white/10 glow-border-primary px-4 md:px-6 py-3 md:py-5 rounded">
                  <span className="material-symbols-outlined text-primary-fixed-dim text-2xl md:text-3xl mr-2 md:mr-4">manage_search</span>
                  <input 
                    className="bg-transparent border-none text-headline-sm md:text-headline-md font-headline-sm md:font-headline-md w-full focus:ring-0 placeholder:text-outline/40 text-on-surface outline-none focus-visible:ring-1 focus-visible:ring-primary-fixed-dim" 
                    aria-label="Search knowledge" placeholder="Search knowledge"
                    type="text"
                    value={q}
                    onChange={(e) => setQ(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") setSubmitted(q);
                    }}
                  />
                  <button 
                    className="bg-primary-fixed-dim text-on-primary font-code-label px-3 md:px-4 py-2 rounded-sm uppercase tracking-widest hover:brightness-110 active:scale-95 transition-all cursor-pointer shadow-[0_0_15px_rgba(0,219,233,0.3)] ml-2 md:ml-4 text-xs md:text-sm"
                    aria-label="Run search"
                    onClick={() => setSubmitted(q)}
                  >
                    Search
                  </button>
                </div>
              </div>

              {sq.isLoading && <div role="status" className="text-center mt-12 text-primary-fixed-dim neon-pulse font-code-sm uppercase tracking-widest">Searching...</div>}
              {sq.isError && <div className="text-center mt-12 text-error text-xs">{sq.error.message}</div>}

              {/* Rich Knowledge Cards Grid */}
              {sq.data && sq.data.length > 0 && (
                <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-2 gap-6 mt-12 w-full">
                  {sq.data.map((h, i) => {
                    const age = formatAge(h.createdAt);
                    return (
                    <button
                      key={i}
                      type="button"
                      aria-label={hitTitle(h)}
                      title={h.citation}
                      className="glass-card group relative flex flex-col w-full text-left p-6 hover:shadow-[0_0_20px_rgba(0,219,233,0.1)] transition-all duration-300 overflow-hidden cursor-pointer rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-fixed-dim"
                      onClick={() => openHit(h)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") { e.preventDefault(); openHit(h); }
                      }}
                    >
                      <span className="absolute top-0 right-0 p-2 opacity-30 group-hover:opacity-100 transition-opacity">
                        <span aria-hidden="true" className="material-symbols-outlined text-primary-fixed-dim text-sm">open_in_new</span>
                      </span>
                      <span className="block font-headline-md text-headline-md text-primary mb-3 leading-tight">{hitTitle(h)}</span>
                      <span className="block text-on-surface-variant text-sm line-clamp-4 mb-4 leading-relaxed font-body-md whitespace-pre-wrap">
                        {h.content}
                      </span>
                      <span className="mt-auto pt-4 border-t border-white/5 flex justify-between items-center gap-3 text-outline">
                        <span className="font-code-label text-[11px] uppercase tracking-widest text-primary-fixed-dim/70">{h.sourceKind}</span>
                        <span className="font-code-sm text-[11px] text-on-surface-variant/70">
                          {age && <>{age} · </>}{matchText(h)}
                        </span>
                      </span>
                    </button>
                    );
                  })}
                </div>
              )}
              {sq.data && sq.data.length === 0 && (
                <p className="text-center mt-12 font-code-sm italic text-on-surface-variant/70">No results for "{submitted}" in this project. Add markdown or PDF files to the project vault, or write a note, then search again.</p>
              )}
              {!sq.data && !sq.isLoading && !sq.isError && (
                <div className="text-center mt-24 flex flex-col items-center">
                  <span className="material-symbols-outlined text-6xl text-on-surface-variant/30 mb-6">analytics</span>
                  <div className="text-on-surface-variant max-w-md">
                    <p className="mb-6 text-lg">Knowledge holds your documents, notes, decisions and session summaries. It does not hold source code.</p>
                    <button onClick={() => setTerminalOpen(true)} className="bg-primary text-on-primary px-6 py-2 rounded font-bold uppercase tracking-widest cursor-pointer hover:brightness-110">Write a note</button>
                  </div>
                </div>
              )}
            </>
          ) : tab === "Index" ? (
            <div className="w-full space-y-8 mt-12">
              <div className="space-y-3">
                <h3 className="font-code-label text-sm uppercase tracking-widest text-on-surface-variant">Sources</h3>
                <p className="text-xs text-on-surface-variant/70">Global notes and the shared vault appear in every project. Sessions belong to one project; sessions that are not tied to a project show only when no project is selected.</p>
                <div className="flex gap-2">
                  <input
                    className="flex-1 min-w-0 bg-surface-container-lowest border border-white/10 rounded px-3 py-2 text-sm text-on-surface placeholder:text-outline/40 outline-none focus-visible:ring-1 focus-visible:ring-primary-fixed-dim"
                    aria-label="Filter sources" placeholder="Filter by title or ref..."
                    value={sourceFilter}
                    onChange={(e) => setSourceFilter(e.target.value)}
                  />
                  <select
                    aria-label="Kind"
                    value={kindFilter}
                    onChange={(e) => setKindFilter(e.target.value)}
                    className="bg-surface-container-lowest border border-white/10 rounded px-2 py-2 text-sm text-on-surface-variant outline-none focus-visible:ring-1 focus-visible:ring-primary-fixed-dim cursor-pointer"
                  >
                    <option value="">All kinds</option>
                    {INDEX_KINDS.map((kind) => <option key={kind} value={kind}>{kind}</option>)}
                  </select>
                </div>
                {sourcesQuery.isPending && <div role="status" className="text-center text-on-surface-variant font-code-sm uppercase tracking-widest">Loading sources...</div>}
                {sourcesQuery.isError && <div className="text-error text-xs">{sourcesQuery.error.message}</div>}
                {sourcesQuery.data?.length === 0 && <p className="italic text-on-surface-variant/70">No sources yet</p>}
                {!!sourcesQuery.data?.length && filteredSources.length === 0 && <p className="italic text-on-surface-variant/70">No match</p>}
                {filteredSources.length > 0 && (
                  <table className="w-full table-fixed text-left">
                    <thead>
                      <tr className="font-code-label text-[11px] uppercase tracking-widest text-on-surface-variant border-b border-white/10">
                        <th className="py-2 font-normal">Source</th>
                        <th className="py-2 font-normal w-20">Kind</th>
                        <th className="py-2 font-normal w-20 text-right">Chunks</th>
                        <th className="py-2 font-normal w-24 text-right">Indexed</th>
                      </tr>
                    </thead>
                    <tbody className="font-code-sm text-on-surface">
                      {pagedSources.rows.map((r) => {
                        return (
                          <tr key={`${r.kind}:${r.ref}`} className="border-b border-white/5">
                            <td className="py-1 pr-2">
                              <button
                                type="button"
                                title={r.ref}
                                className="block w-full truncate text-left text-primary rounded px-1 py-1 hover:bg-white/5 cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary-fixed-dim"
                                onClick={() => setActiveSource({ kind: r.kind, ref: r.ref, citation: r.ref })}
                              >{sourceName(r.kind, r.ref, r.title, r.indexedAt)}</button>
                            </td>
                            <td className="py-1">{r.kind}</td>
                            <td className="py-1 text-right tabular-nums">{r.chunks}</td>
                            <td className="py-1 text-right">{formatAge(r.indexedAt)}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                )}
                {(sourcesQuery.data?.length ?? 0) >= SOURCE_LIST_MAX && <p className="italic text-xs text-on-surface-variant/70">Newest {SOURCE_LIST_MAX} sources</p>}
                {pagedSources.pager}
              </div>
              <p className="font-code-sm text-[11px] text-on-surface-variant/60 uppercase tracking-widest text-center">The index covers all projects. Search counts are not split by project.</p>
              {usageQuery.isPending && <div className="text-center text-on-surface-variant font-code-sm uppercase tracking-widest">Loading index...</div>}
              {usageQuery.isError && <div className="text-error text-xs">{usageQuery.error.message}</div>}
              {indexEmpty && <div className="text-center text-on-surface-variant italic">Nothing indexed yet</div>}
              {usageQuery.data && !indexEmpty && (
                <>
                  <div className="space-y-3">
                    <h3 className="font-code-label text-sm uppercase tracking-widest text-on-surface-variant">Indexed</h3>
                    <table className="w-full text-left">
                      <thead>
                        <tr className="font-code-label text-[11px] uppercase tracking-widest text-on-surface-variant border-b border-white/10">
                          <th className="py-2 font-normal">Kind</th>
                          <th className="py-2 font-normal text-right">Documents</th>
                          <th className="py-2 font-normal text-right">Chunks</th>
                          <th className="py-2 font-normal text-right">Newest</th>
                        </tr>
                      </thead>
                      <tbody className="font-code-sm text-on-surface">
                        {indexRows.map((r) => (
                          <tr key={r.kind} className="border-b border-white/5">
                            <td className="py-2">{r.kind}</td>
                            <td className="py-2 text-right tabular-nums">{r.documents}</td>
                            <td className="py-2 text-right tabular-nums">{r.chunks}</td>
                            <td className="py-2 text-right">{r.newest ? new Date(r.newest).toLocaleString() : "-"}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <div className="space-y-3">
                    <h3 className="font-code-label text-sm uppercase tracking-widest text-on-surface-variant">Searches by caller</h3>
                    {typeof usageQuery.data.zeroHitSearches === "number" && (
                      <p className="font-code-sm text-on-surface">{`Searches with no hits: ${usageQuery.data.zeroHitSearches} of ${usageQuery.data.totalSearches ?? 0}`}</p>
                    )}
                    <table className="w-full text-left">
                      <thead>
                        <tr className="font-code-label text-[11px] uppercase tracking-widest text-on-surface-variant border-b border-white/10">
                          <th className="py-2 font-normal">Caller</th>
                          <th className="py-2 font-normal">Scope</th>
                          <th className="py-2 font-normal text-right">Queries</th>
                          <th className="py-2 font-normal text-right">Hits</th>
                        </tr>
                      </thead>
                      <tbody className="font-code-sm text-on-surface">
                        {usageQuery.data.byCaller.map((r) => (
                          <tr key={`${r.caller}-${r.scope}`} className="border-b border-white/5">
                            <td className="py-2">{r.caller}</td>
                            <td className="py-2">{r.scope}</td>
                            <td className="py-2 text-right tabular-nums">{r.queries}</td>
                            <td className="py-2 text-right tabular-nums">{r.hits}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <RecentSearches projectId={activeProjectId} onOpen={(h) => openHit({ sourceKind: h.kind, sourceRef: h.ref, citation: h.ref })} />
                  <div className="space-y-3">
                    <h3 className="font-code-label text-sm uppercase tracking-widest text-on-surface-variant">Hits by source kind</h3>
                    <table className="w-full text-left">
                      <thead>
                        <tr className="font-code-label text-[11px] uppercase tracking-widest text-on-surface-variant border-b border-white/10">
                          <th className="py-2 font-normal">Kind</th>
                          <th className="py-2 font-normal text-right">Hits</th>
                        </tr>
                      </thead>
                      <tbody className="font-code-sm text-on-surface">
                        {usageQuery.data.byKind.map((r) => (
                          <tr key={r.kind} className="border-b border-white/5">
                            <td className="py-2">{r.kind}</td>
                            <td className="py-2 text-right tabular-nums">{r.hits}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </>
              )}
            </div>
          ) : (
            <div className="w-full space-y-6 mt-12">
              <div className="relative flex items-center bg-surface-container-lowest border border-white/10 px-4 py-3 rounded">
                <span className="material-symbols-outlined text-outline text-xl mr-3">filter_list</span>
                <input
                  className="bg-transparent border-none text-body-lg w-full focus:ring-0 placeholder:text-outline/40 text-on-surface outline-none focus-visible:ring-1 focus-visible:ring-primary-fixed-dim"
                  aria-label="Filter sessions" placeholder="Filter by session ref..."
                  value={sessionFilter}
                  onChange={(e) => setSessionFilter(e.target.value)}
                />
              </div>
              
              {sessionsQuery.isPending && <div className="text-center mt-8 text-primary-fixed-dim neon-pulse font-code-sm uppercase tracking-widest">Loading sessions...</div>}
              {sessionsQuery.isError && <div className="text-error bg-error/10 p-4 rounded text-center">Error loading sessions</div>}
              
              {sessionsQuery.data && (
                <div className="flex flex-col gap-4 mt-8">
                  {pagedSessions.rows.map((s, i) => (
                    <button
                      key={i}
                      type="button"
                      className="glass-card w-full text-left p-4 hover:bg-white/5 transition-colors cursor-pointer rounded flex flex-col gap-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-fixed-dim"
                      onClick={() => setActiveSource({ kind: "session", ref: s.ref, citation: s.ref })}
                    >
                      <span className="flex justify-between items-center">
                        <span className="font-code-sm text-primary max-w-[60%] truncate" title={s.ref}>
                          {s.ref.length > 40 ? s.ref.slice(0, 20) + "..." + s.ref.slice(-20) : s.ref}
                        </span>
                        <span className="flex items-center gap-3">
                          <span className="text-[11px] uppercase font-code-sm text-on-surface-variant/70">{new Date(s.created_at).toLocaleString()}</span>
                          <span className="bg-surface-container-highest text-on-surface text-[11px] px-2 py-0.5 rounded-full font-code-label">
                            {s.chunkCount} {s.chunkCount === 1 ? "chunk" : "chunks"}
                          </span>
                        </span>
                      </span>
                      <span className="block text-sm text-on-surface-variant/60 truncate" title={s.excerpt}>{s.excerpt}</span>
                    </button>
                  ))}
                  {filteredSessions.length === 0 && (
                    <div className="text-center mt-8 text-on-surface-variant font-code-sm uppercase tracking-widest opacity-50">No sessions match filter</div>
                  )}
                  {pagedSessions.pager}
                </div>
              )}
            </div>
          )}
        </div>

        <div className="w-full max-w-3xl mt-16">
          <NotesPanel />
        </div>
      </section>

      {/* Terminal AI Side Panel for Creating Notes */}
      <div 
        inert={!terminalOpen}
        className={`fixed right-4 md:right-6 bottom-20 md:bottom-24 w-[calc(100vw-32px)] md:w-[380px] glass-card flex flex-col border border-white/10 shadow-2xl z-50 rounded-lg overflow-hidden transition-transform duration-500 ease-in-out ${terminalOpen ? 'translate-x-0' : 'translate-x-[calc(100vw+32px)] md:translate-x-[420px]'}`}
      >
        <div className="p-4 bg-surface-container-high flex items-center justify-between border-b border-white/10">
          <div className="flex items-center gap-2">
            <span className="w-2 h-2 rounded-full bg-secondary"></span>
            <span className="font-code-label text-code-label text-on-surface uppercase tracking-widest">Save Knowledge Node</span>
          </div>
          <button className="text-outline hover:text-on-surface cursor-pointer" aria-label="Close" onClick={() => setTerminalOpen(false)}>
            <span className="material-symbols-outlined">close</span>
          </button>
        </div>
        
        <div className="p-4 space-y-4 font-code-sm">
          {saved && (
            <div className="bg-primary-fixed-dim/20 text-primary-fixed-dim border border-primary-fixed-dim p-2 rounded text-center">Node synchronized to Vault</div>
          )}
          {saveError && (
            <div className="bg-error-container/20 border border-error p-2 rounded text-error text-center">{saveError}</div>
          )}
          <div className="space-y-1">
            <label className="text-on-surface-variant uppercase text-[11px]">Scope</label>
            <div className="relative">
              <select 
                className="w-full bg-surface-container-lowest border border-white/5 px-3 py-2 pr-8 rounded text-on-surface appearance-none outline-none focus-visible:ring-1 focus-visible:ring-primary-fixed-dim cursor-pointer"
                aria-label="Scope" value={scope} 
                onChange={(e) => setScope(e.target.value)}
              >
                <option className="bg-surface" value="global">Global Space</option>
                <option className="bg-surface" value="project">Project Local</option>
                <option className="bg-surface" value="ticket">Ticket Context</option>
              </select>
              <span className="absolute right-3 top-1/2 -translate-y-1/2 material-symbols-outlined text-sm opacity-50 pointer-events-none">expand_more</span>
            </div>
          </div>
          
          {scope !== "global" && (
            <div className="space-y-1">
              <label className="text-on-surface-variant uppercase text-[11px]">Reference ID</label>
              <input 
                className="w-full bg-surface-container-lowest border border-white/5 px-3 py-2 rounded text-on-surface outline-none focus-visible:ring-1 focus-visible:ring-primary-fixed-dim"
                value={refId} 
                onChange={(e) => setRefId(e.target.value)} 
                placeholder={`Enter ${scope} ID`} 
              />
            </div>
          )}
          
          <div className="space-y-1">
            <label className="text-on-surface-variant uppercase text-[11px]">Node Content</label>
            <textarea 
              className="w-full bg-surface-container-lowest border border-white/5 px-3 py-2 rounded text-on-surface outline-none focus-visible:ring-1 focus-visible:ring-primary-fixed-dim min-h-[100px] resize-y"
              value={body} 
              onChange={(e) => setBody(e.target.value)} 
              aria-label="Note text" placeholder="Enter markdown note..." 
            />
          </div>
          
          <button 
            className="w-full bg-secondary/20 hover:bg-secondary/40 text-secondary border border-secondary/50 py-2 rounded font-code-label uppercase tracking-widest transition-colors cursor-pointer disabled:opacity-50"
            disabled={!body || save.isPending} 
            onClick={() => save.mutate()}
          >
            {save.isPending ? "Syncing..." : "Write to Vault"}
          </button>
        </div>
      </div>

      {/* Terminal Toggle FAB */}
      <button 
        className="fixed right-4 bottom-4 md:right-6 md:bottom-8 w-12 h-12 md:w-14 md:h-14 flex items-center justify-center bg-secondary text-on-secondary rounded-full shadow-[0_0_20px_rgba(207,92,255,0.4)] hover:scale-105 active:scale-95 transition-all z-40 cursor-pointer" 
        onClick={() => setTerminalOpen(!terminalOpen)}
        title="Save Note"
      >
        <span className="material-symbols-outlined text-2xl md:text-3xl">edit_note</span>
      </button>
      {/* Markdown Viewer Panel */}
      <div 
        ref={panelRef}
        inert={!activeSource}
        className={`fixed inset-0 z-50 transition-all duration-300 flex justify-end ${activeSource ? 'opacity-100 pointer-events-auto' : 'opacity-0 pointer-events-none'}`}
      >
        <div className={`absolute inset-0 bg-background/80 backdrop-blur-sm transition-opacity duration-300 ${activeSource ? 'opacity-100' : 'opacity-0'}`} onClick={() => setActiveSource(null)} />
        
        <div className={`relative w-full max-w-3xl bg-surface-container border-l border-white/10 h-full shadow-2xl transform transition-transform duration-300 flex flex-col ${activeSource ? 'translate-x-0' : 'translate-x-full'}`}>
          <div className="flex items-center justify-between p-6 border-b border-white/10">
            <div>
              <h2 ref={headingRef} tabIndex={-1} className="font-headline-md text-headline-md font-bold text-primary">{activeSource?.citation}</h2>
              <p className="font-code-sm text-xs text-on-surface-variant uppercase mt-1">
                {activeSource ? (SOURCE_LABEL[activeSource.kind] ?? 'DATABASE_NOTE') : ''}
              </p>
            </div>
            <button className="p-2 text-on-surface-variant hover:text-on-surface hover:bg-white/5 rounded-full transition-colors cursor-pointer" aria-label="Close" onClick={() => setActiveSource(null)}>
              <span className="material-symbols-outlined">close</span>
            </button>
          </div>
          
          <div key={`${activeSource?.kind}:${activeSource?.ref}`} className="flex-1 overflow-y-auto p-8 custom-scrollbar">
            {sourceQuery.isPending && activeSource ? (
              <div className="flex flex-col items-center justify-center h-40 opacity-50">
                <span className="material-symbols-outlined animate-spin text-3xl text-primary-fixed-dim mb-4">sync</span>
                <p className="font-code-label text-code-label uppercase tracking-widest text-primary-fixed-dim">Fetching Node Source...</p>
              </div>
            ) : sourceQuery.isError ? (
              <div className="text-error bg-error/10 p-4 rounded font-code-sm border border-error/20 whitespace-pre-wrap">
                Failed to load source node.
                {sourceQuery.error && ` Error: ${(sourceQuery.error as Error).message}`}
              </div>
            ) : sourceQuery.data?.text ? (() => {
              const { labels, body } = splitUntrusted(sourceQuery.data.text);
              return (
                <>
                  {labels.map((label, i) => (
                    <span key={i} className="inline-block font-code-label text-[11px] uppercase tracking-widest px-2 py-0.5 rounded border border-white/10 bg-surface-container-lowest text-on-surface-variant mb-2 mr-2">
                      untrusted: {label}
                    </span>
                  ))}
                  <pre className="font-code-body text-code-body text-on-surface whitespace-pre-wrap font-mono">
                    {body}
                  </pre>
                </>
              );
            })() : null}
            {activeSource && (
              <div className="mt-8 pt-6 border-t border-white/10 space-y-2">
                <h3 className="font-code-label text-code-label uppercase tracking-widest text-on-surface-variant">Similar documents</h3>
                {similarQuery.isPending && <p role="status" className="text-sm text-on-surface-variant/70">Loading...</p>}
                {similarQuery.isError && <div className="text-error text-xs">{similarQuery.error.message}</div>}
                {similarQuery.data?.length === 0 && <p className="italic text-sm text-on-surface-variant/70">None</p>}
                {similarQuery.data?.map((r) => (
                  <button
                    key={`${r.kind}:${r.ref}`}
                    type="button"
                    title={r.ref}
                    className="flex w-full items-center gap-3 text-left p-3 rounded border border-white/5 hover:border-white/20 cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary-fixed-dim"
                    onClick={() => setActiveSource({ kind: r.kind, ref: r.ref, citation: r.ref })}
                  >
                    <span className="flex-1 min-w-0 truncate text-sm text-primary">{sourceName(r.kind, r.ref, r.title, r.indexedAt)}</span>
                    <span className="font-code-label text-[11px] uppercase tracking-widest text-on-surface-variant">{r.kind}</span>
                    <span className="font-code-sm text-[11px] text-on-surface-variant/70">{scorePct(r.score)}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

    </div>
  );
}

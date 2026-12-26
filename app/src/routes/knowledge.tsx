import { BTN, BTN_MAIN, FIELD } from "../lib/ui.js";
import { Fragment, useEffect, useRef, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { knowledge, type MapKind } from "../api/knowledge.js";
import { BrainMap } from "../components/knowledge/BrainMap.js";
import { go } from "../components/Markdown.js";
import { notes } from "../api/notes.js";
import { apiFetch } from "../api/client.js";
import { NotesPanel } from "../components/NotesPanel.js";
import { useProject } from "../context/project.js";
import { usePanelFocus } from "../lib/panel-focus.js";
import { system } from "../api/system.js";
import { usePaged } from "../components/Pager.js";
import { useJobs, isActive, JobProgress } from "../components/JobProgress.js";
import type { Hit } from "../api/types.js";

function formatSummary(summary: any) {
  if (!summary || typeof summary !== "object") return "";
  const fresh = Object.entries(summary).filter(([, r]: any) => r?.indexed || r?.failed)
    .map(([source, r]: any) => `${source} ${r.indexed}${r.failed ? ` (${r.failed} failed)` : ""}`);
  return fresh.length ? `New since the last sync: ${fresh.join(", ")}` : "Nothing new since the last sync";
}

const SOURCE_LABEL: Record<string, string> = { vault: "Vault, read only", repo: "Repo doc", chat: "Chat", session: "Session" };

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
    return d ? `${label}, ${d.toLocaleDateString()}` : label;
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
  if (kind === "chat" && title) return title;
  if (kind === "session" && title) {
    const d = parseDate(createdAt);
    return d ? `${title}, ${d.toLocaleDateString()}` : title;
  }
  const name = hitTitle({ sourceKind: kind, sourceRef: ref, content: title ?? "", createdAt });
  // Sessions and chats of one day share a title; the first 8 characters behind the fixed start of the ref differ.
  const id = ref.replace(/^([0-9a-f-]{36}:|rollout-[\dT-]{19}-|claude-mem#|(brain|conversations)\/)/, "").slice(0, 8);
  return kind === "session" || kind === "chat" ? `${name}, ${id}` : name;
};

// The most rows /knowledge/sources returns.
const SOURCE_LIST_MAX = 5000;

const MAP_KINDS: MapKind[] = ["decision", "rule", "note", "handoff", "session", "repo", "vault", "ticket", "chat"];
function readAddress(): { brain: string | null; entry: { kind: MapKind; ref: string } | null } {
  const q = new URLSearchParams(window.location.search);
  const e = q.get("entry") ?? "";
  const kind = e.slice(0, e.indexOf(":")) as MapKind;
  return { brain: q.get("brain"), entry: MAP_KINDS.includes(kind) ? { kind, ref: e.slice(e.indexOf(":") + 1) } : null };
}
function writeAddress(brain: string | null, entry: { kind: MapKind; ref: string } | null) {
  const u = new URL(window.location.href);
  if (brain) u.searchParams.set("brain", brain); else u.searchParams.delete("brain");
  if (entry) u.searchParams.set("entry", `${entry.kind}:${entry.ref}`); else u.searchParams.delete("entry");
  if (u.href !== window.location.href) window.history.replaceState(window.history.state, "", u);
}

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
      <h3 id="recent-searches" className="text-[15px] font-semibold text-on-surface">Recent searches</h3>
      <p className="text-xs text-on-surface-variant/70">{projectId ? "Only searches of the selected project." : "Searches from all projects."}</p>
      <label className="flex items-center gap-2 text-sm text-on-surface-variant cursor-pointer">
        <input type="checkbox" checked={noHits} onChange={(e) => setNoHits(e.target.checked)} />
        No result only
      </label>
      {searches.isPending && <div role="status" className="text-center text-on-surface-variant text-sm">Loading searches</div>}
      {searches.isError && <div className="text-error text-xs">{searches.error.message}</div>}
      {searches.data?.length === 0 && <p className="text-on-surface-variant/70">No searches yet</p>}
      {!!searches.data?.length && (
        <table aria-labelledby="recent-searches" className="w-full table-fixed text-left">
          <thead>
            <tr className="text-xs text-on-surface-variant border-b border-white/10">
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
                  <td className="py-1 pr-2 truncate font-body-md">{r.projectName ?? "All projects"}</td>
                  <td className="py-1 text-right tabular-nums">{r.hitCount}</td>
                  <td className="py-1 text-right tabular-nums">{r.topScore === null ? "-" : scorePct(r.topScore)}</td>
                </tr>
                {openId === r.id && (
                  <tr className="border-b border-white/5">
                    <td colSpan={5} className="py-2 pl-4">
                      {!r.hits ? <p className="text-on-surface-variant/70">Not recorded</p>
                        : r.hits.length === 0 ? <p className="text-on-surface-variant/70">None</p>
                        : r.hits.map((h, i) => (
                          <button
                            key={i}
                            type="button"
                            title={h.ref}
                            className="flex w-full items-center gap-3 text-left px-1 py-1 rounded hover:bg-white/5 cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary-fixed-dim"
                            onClick={() => onOpen(h)}
                          >
                            <span className="w-16 font-code-label text-xs text-on-surface-variant">{h.kind}</span>
                            <span className="flex-1 min-w-0 truncate font-body-md text-primary">{sourceName(h.kind, h.ref, h.title ?? null, "")}</span>
                            <span className="text-xs text-on-surface-variant/70">{matchText(h)}</span>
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
  // The address keeps the place on the map: ?brain=<id>&entry=<kind>:<ref>
  const [fromAddress] = useState(readAddress);
  const [mapEntry, setMapEntry] = useState<{ kind: MapKind; ref: string } | null>(fromAddress.entry);
  const [tab, setTab] = useState<"Search" | "Map" | "Sessions" | "Index">(fromAddress.brain || fromAddress.entry ? "Map" : "Search");
  useEffect(() => { if (tab !== "Map") { writeAddress(null, null); setMapEntry(null); } }, [tab]);
  const [sessionFilter, setSessionFilter] = useState("");
  const [sourceFilter, setSourceFilter] = useState("");
  const [kindFilter, setKindFilter] = useState("");
  const headingRef = useRef<HTMLHeadingElement>(null);
  const panelRef = usePanelFocus(!!activeSource, () => setActiveSource(null));
  // Another source opened from inside the panel.
  useEffect(() => { if (activeSource) headingRef.current?.focus(); }, [activeSource]);

  const sq = useQuery({ queryKey: ["knowledge", "search", submitted, activeProjectId], queryFn: () => knowledge.search(submitted, undefined, activeProjectId), enabled: !!submitted, structuralSharing: false });
  const statusQ = useQuery({ queryKey: ["systemStatus"], queryFn: system.getStatus, enabled: sq.data?.length === 0 });
  const sessionsQuery = useQuery({ queryKey: ["sessions", activeProjectId], queryFn: () => apiFetch("/knowledge/sessions", activeProjectId ? { query: { project: activeProjectId } } : undefined) as Promise<{ref: string, title?: string | null, chunkCount: number, created_at: string, excerpt: string}[]>, enabled: tab === "Sessions" });
  const sourcesQuery = useQuery({ queryKey: ["knowledge", "sources", activeProjectId], queryFn: () => apiFetch("/knowledge/sources", activeProjectId ? { query: { project: activeProjectId } } : undefined) as Promise<SourceRow[]>, enabled: tab === "Index" });
  const mapQuery = useQuery({ queryKey: ["knowledge", "map"], queryFn: knowledge.map, enabled: tab === "Map" });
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
  const notePanelRef = usePanelFocus(terminalOpen, () => setTerminalOpen(false));

  const save = useMutation({
    mutationFn: () => notes.save({ body, scope, refId: scope === "global" ? undefined : refId }),
    onSuccess: () => { setSaved(true); setBody(""); setTimeout(() => setSaved(false), 3000); qc.invalidateQueries({ queryKey: ["notes"] }); qc.invalidateQueries({ queryKey: ["knowledge", "sources"] }); },
  });
  const saveError = save.error ? (save.error instanceof Error ? save.error.message : "Failed to save note") : null;

  const [syncResult, setSyncResult] = useState<string | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);

  const filteredSessions = (sessionsQuery.data ?? []).filter((s) => s.ref.includes(sessionFilter) || (s.title ?? "").toLowerCase().includes(sessionFilter.toLowerCase()));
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

  // The panel is headed by the name of the row that was clicked, for sessions and chats.
  const openSource = (kind: string, ref: string, name: string, citation = ref) =>
    setActiveSource({ kind, ref, citation: kind === "session" || kind === "chat" ? name : citation });

  // The notes, decisions, rules and handoffs of the map are all notes in the index.
  const sourceKindOf = (kind: MapKind) => (kind === "decision" || kind === "rule" || kind === "handoff" ? "note" : kind);
  const mapName = (kind: MapKind, ref: string, title: string | null, date: string) =>
    kind === "ticket" ? title ?? ref : sourceName(sourceKindOf(kind), ref, title, date);
  // A search of the past opens the same panel as a click on the map.
  const openOnMap = (kind: string, ref: string) => { setMapEntry({ kind: kind as MapKind, ref }); setTab("Map"); };

  const openHit = (h: Pick<Hit, "sourceKind" | "sourceRef" | "citation">, name: string) => {
    if (h.sourceKind === "ticket") {
      nav({ to: "/tickets/$id", params: { id: h.sourceRef } });
    } else {
      openSource(h.sourceKind, h.sourceRef, name, h.citation);
    }
  };

  return (
    <div className="flex flex-col pb-8">
      <section className={tab === "Map" ? "w-full" : "w-full max-w-4xl"}>
        <div className="space-y-4">
          <div className="flex items-center gap-2">
            <h2 className="text-[20px] font-semibold text-on-surface mr-auto">Knowledge</h2>
            <button
              type="button"
              className={BTN}
              disabled={sync.isPending || !!runningJob}
              title={runningJob ? (runningJob.trigger === "auto" ? "Auto-sync sweep running" : "Sync already running") : undefined}
              onClick={() => sync.mutate()}
            >
              {(sync.isPending || !!runningJob) && <span className="material-symbols-outlined animate-spin text-[18px]">sync</span>}
              Sync sessions
            </button>
            <button type="button" className={BTN} aria-expanded={terminalOpen} onClick={() => setTerminalOpen(!terminalOpen)}>Write a note</button>
          </div>
          {syncError && <div className="text-error text-xs text-right">{syncError}</div>}
          {runningJob ? (
            <div className="w-full max-w-sm ml-auto"><JobProgress job={runningJob} /></div>
          ) : syncResult ? (
            <div className="text-xs text-outline text-right">{syncResult}</div>
          ) : latest?.state === "done" && latest.result ? (
            <div className="text-xs text-outline text-right">{formatSummary(latest.result)}</div>
          ) : latest?.state === "failed" ? (
            <div className="w-full max-w-sm ml-auto"><JobProgress job={latest} /></div>
          ) : null}
          <div className="border-b border-white/10">
            <div className="flex gap-6">
              {(["Search", "Map", "Sessions", "Index"] as const).map((name) => (
                <button
                  key={name}
                  type="button"
                  className={`text-sm h-9 border-b-2 -mb-px transition-colors duration-150 cursor-pointer ${tab === name ? "border-on-surface text-on-surface" : "border-transparent text-on-surface-variant hover:text-on-surface"}`}
                  onClick={() => setTab(name)}
                >{name}</button>
              ))}
            </div>
          </div>
          
          {tab === "Search" ? (
            <>
              <div className="flex items-center gap-2">
                <div className="relative flex-1">
                  <span className="material-symbols-outlined text-outline text-[18px] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none">search</span>
                  <input
                    className={`${FIELD} w-full pl-9`}
                    aria-label="Search knowledge" placeholder="Search knowledge"
                    type="text"
                    value={q}
                    onChange={(e) => setQ(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") setSubmitted(q);
                    }}
                  />
                </div>
                <button type="button" className={BTN_MAIN} aria-label="Run search" onClick={() => setSubmitted(q)}>Search</button>
              </div>

              {sq.isLoading && <div role="status" className="text-sm text-outline">Searching</div>}
              {sq.isError && <div className="text-error text-xs">{sq.error.message}</div>}

                            {sq.data && sq.data.length > 0 && (
                <div className="w-full divide-y divide-white/5">
                  {sq.data.map((h, i) => {
                    const age = formatAge(h.createdAt);
                    return (
                    <button
                      key={i}
                      type="button"
                      aria-label={hitTitle(h)}
                      title={h.citation}
                      className="flex flex-col w-full text-left px-3 py-3 rounded-lg transition-colors duration-150 cursor-pointer hover:bg-white/5"
                      onClick={() => openHit(h, hitTitle(h))}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") { e.preventDefault(); openHit(h, hitTitle(h)); }
                      }}
                    >
                      <span className="block text-sm text-on-surface line-clamp-3 whitespace-pre-wrap break-words max-w-[80ch]">{h.content}</span>
                      <span className="flex flex-wrap gap-x-2 mt-1 text-xs text-outline">
                        <span className="text-on-surface-variant">{hitTitle(h)}</span>
                        <span>{h.sourceKind}</span>
                        <span>{age && <>{age}, </>}{matchText(h)}</span>
                      </span>
                    </button>
                    );
                  })}
                </div>
              )}
              {sq.data && sq.data.length === 0 && (
                <p className="text-sm text-outline">
                  {statusQ.data?.search === "failed" ? `The search model could not be loaded, so only exact words are found: ${statusQ.data.searchError ?? ""}`
                    : statusQ.data?.search === "loading" || sq.data.wordsOnly ? "The search model is not ready yet, so only exact words are found. The first start downloads it (243 MB)."
                    : `No results for "${submitted}" in this project. Add markdown or PDF files to the project vault, or write a note, then search again.`}
                </p>
              )}
              {!sq.data && !sq.isLoading && !sq.isError && (
                <p className="text-sm text-outline max-w-[70ch]">Knowledge holds your documents, notes, decisions and session summaries. It does not hold source code.</p>
              )}
            </>
          ) : tab === "Map" ? (
            <div className="w-full">
              {mapQuery.isPending && <div role="status" className="text-center text-on-surface-variant text-sm">Loading the map</div>}
              {mapQuery.isError && <div className="text-error text-xs">{mapQuery.error.message}</div>}
              {mapQuery.data && (
                <BrainMap map={mapQuery.data} initialProjectId={fromAddress.brain ?? activeProjectId} initialEntry={mapEntry} nameOf={mapName}
                  onOpenChat={(id) => go(`/chat?s=${encodeURIComponent(id)}`)} onOpenTicket={(id) => nav({ to: "/tickets/$id", params: { id } })}
                  onWriteNote={(title) => { setBody(title); setTerminalOpen(true); }}
                  onChange={(s) => writeAddress(s.brain, s.entry)} />
              )}
            </div>
          ) : tab === "Index" ? (
            <div className="w-full space-y-8">
              <div className="space-y-3">
                <h3 className="text-[15px] font-semibold text-on-surface">Sources</h3>
                <p className="text-xs text-on-surface-variant/70">Global notes and the shared vault appear in every project. Sessions belong to one project; sessions that are not tied to a project show only when no project is selected.</p>
                <div className="flex gap-2">
                  <input
                    className="flex-1 min-w-0 bg-surface-container-lowest border border-white/10 rounded-lg px-3 py-2 text-sm text-on-surface placeholder:text-outline/40 outline-none focus-visible:ring-1 focus-visible:ring-primary-fixed-dim"
                    aria-label="Filter sources" placeholder="Filter by title or ref"
                    value={sourceFilter}
                    onChange={(e) => setSourceFilter(e.target.value)}
                  />
                  <select
                    aria-label="Kind"
                    value={kindFilter}
                    onChange={(e) => setKindFilter(e.target.value)}
                    className="bg-surface-container-lowest border border-white/10 rounded-lg px-2 py-2 text-sm text-on-surface-variant outline-none focus-visible:ring-1 focus-visible:ring-primary-fixed-dim cursor-pointer"
                  >
                    <option value="">All kinds</option>
                    {INDEX_KINDS.map((kind) => <option key={kind} value={kind}>{kind}</option>)}
                  </select>
                </div>
                {sourcesQuery.isPending && <div role="status" className="text-center text-on-surface-variant text-sm">Loading sources</div>}
                {sourcesQuery.isError && <div className="text-error text-xs">{sourcesQuery.error.message}</div>}
                {sourcesQuery.data?.length === 0 && <p className="text-on-surface-variant/70">No sources yet</p>}
                {!!sourcesQuery.data?.length && filteredSources.length === 0 && <p className="text-on-surface-variant/70">No match</p>}
                {filteredSources.length > 0 && (
                  <table className="w-full table-fixed text-left">
                    <thead>
                      <tr className="text-xs text-on-surface-variant border-b border-white/10">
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
                                className="block w-full truncate text-left font-body-md text-primary rounded px-1 py-1 hover:bg-white/5 cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary-fixed-dim"
                                onClick={() => openSource(r.kind, r.ref, sourceName(r.kind, r.ref, r.title, r.indexedAt))}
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
                {(sourcesQuery.data?.length ?? 0) >= SOURCE_LIST_MAX && <p className="text-xs text-on-surface-variant/70">Newest {SOURCE_LIST_MAX} sources</p>}
                {pagedSources.pager}
              </div>
              <p className="text-xs text-on-surface-variant/60 text-center">The index covers all projects. Search counts are not split by project.</p>
              {usageQuery.isPending && <div className="text-center text-on-surface-variant text-sm">Loading index</div>}
              {usageQuery.isError && <div className="text-error text-xs">{usageQuery.error.message}</div>}
              {indexEmpty && <div className="text-center text-on-surface-variant ">Nothing indexed yet</div>}
              {usageQuery.data && !indexEmpty && (
                <>
                  <div className="space-y-3">
                    <h3 className="text-[15px] font-semibold text-on-surface">Indexed</h3>
                    <table className="w-full text-left">
                      <thead>
                        <tr className="text-xs text-on-surface-variant border-b border-white/10">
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
                    <h3 className="text-[15px] font-semibold text-on-surface">Searches by caller</h3>
                    {typeof usageQuery.data.zeroHitSearches === "number" && (
                      <p className="text-sm text-on-surface tabular-nums">{`Searches with no hits: ${usageQuery.data.zeroHitSearches} of ${usageQuery.data.totalSearches ?? 0}`}</p>
                    )}
                    <table className="w-full text-left">
                      <thead>
                        <tr className="text-xs text-on-surface-variant border-b border-white/10">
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
                  <RecentSearches projectId={activeProjectId} onOpen={(h) => openOnMap(h.kind, h.ref)} />
                  <div className="space-y-3">
                    <h3 className="text-[15px] font-semibold text-on-surface">Hits by source kind</h3>
                    <table className="w-full text-left">
                      <thead>
                        <tr className="text-xs text-on-surface-variant border-b border-white/10">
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
            <div className="w-full space-y-4">
              <div className="relative flex items-center bg-surface-container-lowest border border-white/10 px-4 py-3 rounded-lg">
                <span className="material-symbols-outlined text-outline text-xl mr-3">filter_list</span>
                <input
                  className="bg-transparent border-none text-body-lg w-full focus:ring-0 placeholder:text-outline/40 text-on-surface outline-none focus-visible:ring-1 focus-visible:ring-primary-fixed-dim"
                  aria-label="Filter sessions" placeholder="Filter by session ref"
                  value={sessionFilter}
                  onChange={(e) => setSessionFilter(e.target.value)}
                />
              </div>
              
              {sessionsQuery.isPending && <div className="text-center mt-8 text-primary-fixed-dim text-sm">Loading sessions</div>}
              {sessionsQuery.isError && <div className="text-error bg-error/10 p-4 rounded-lg text-center">Error loading sessions</div>}
              
              {sessionsQuery.data && (
                <div className="flex flex-col divide-y divide-white/5">
                  {pagedSessions.rows.map((s, i) => (
                    <button
                      key={i}
                      type="button"
                      className="w-full text-left px-3 py-2 rounded-lg hover:bg-white/5 transition-colors duration-150 cursor-pointer flex flex-col gap-1"
                      onClick={() => openSource("session", s.ref, sourceName("session", s.ref, s.title ?? null, s.created_at))}
                    >
                      <span className="flex justify-between items-center">
                        <span className="font-code-sm text-primary max-w-[60%] truncate" title={s.title ?? s.ref}>
                          {s.title ?? (s.ref.length > 40 ? s.ref.slice(0, 20) + "..." + s.ref.slice(-20) : s.ref)}
                        </span>
                        <span className="flex items-center gap-3">
                          <span className="text-xs font-code-sm text-on-surface-variant/70">{new Date(s.created_at).toLocaleString()}</span>
                          <span className="bg-surface-container-highest text-on-surface text-xs px-2 py-0.5 rounded-full font-code-label">
                            {s.chunkCount} {s.chunkCount === 1 ? "chunk" : "chunks"}
                          </span>
                        </span>
                      </span>
                      <span className="block text-sm text-on-surface-variant/60 truncate" title={s.excerpt}>{s.excerpt}</span>
                    </button>
                  ))}
                  {filteredSessions.length === 0 && (
                    <div className="text-center py-8 text-sm text-outline">{sessionFilter ? "No sessions match" : "No sessions yet"}</div>
                  )}
                  {pagedSessions.pager}
                </div>
              )}
            </div>
          )}
        </div>

        <div className="w-full mt-8">
          <NotesPanel />
        </div>
      </section>

      
      <div 
        ref={notePanelRef}
        inert={!terminalOpen}
        className={`fixed right-4 md:right-8 top-[116px] max-h-[calc(100vh-132px)] overflow-y-auto w-[calc(100vw-32px)] md:w-[380px] card flex flex-col border border-white/10 shadow-2xl z-50 rounded-lg overflow-hidden transition-transform duration-500 ease-in-out ${terminalOpen ? 'translate-x-0' : 'translate-x-[calc(100vw+32px)] md:translate-x-[420px]'}`}
      >
        <div className="p-4 bg-surface-container-high flex items-center justify-between border-b border-white/10">
          <div className="flex items-center gap-2">
            <span className="text-[15px] font-semibold text-on-surface">Write a note</span>
          </div>
          <button className="text-outline hover:text-on-surface cursor-pointer" aria-label="Close" onClick={() => setTerminalOpen(false)}>
            <span className="material-symbols-outlined">close</span>
          </button>
        </div>
        
        <div className="p-4 space-y-4 text-sm">
          {saved && (
            <div className="text-green-400 text-xs">Note saved</div>
          )}
          {saveError && (
            <div className="bg-error-container/20 border border-error p-2 rounded text-error text-center">{saveError}</div>
          )}
          <div className="space-y-1">
            <label className="text-on-surface-variant text-xs">Scope</label>
            <div className="relative">
              <select 
                className="w-full bg-surface-container-lowest border border-white/5 px-3 py-2 pr-8 rounded-lg text-on-surface appearance-none outline-none focus-visible:ring-1 focus-visible:ring-primary-fixed-dim cursor-pointer"
                aria-label="Scope" value={scope} 
                onChange={(e) => setScope(e.target.value)}
              >
                <option className="bg-surface" value="global">Global</option>
                <option className="bg-surface" value="project">Project</option>
                <option className="bg-surface" value="ticket">Ticket</option>
              </select>
              <span className="absolute right-3 top-1/2 -translate-y-1/2 material-symbols-outlined text-sm opacity-50 pointer-events-none">expand_more</span>
            </div>
          </div>
          
          {scope !== "global" && (
            <div className="space-y-1">
              <label className="text-on-surface-variant text-xs">Reference id</label>
              <input 
                className="w-full bg-surface-container-lowest border border-white/5 px-3 py-2 rounded-lg text-on-surface outline-none focus-visible:ring-1 focus-visible:ring-primary-fixed-dim"
                value={refId} 
                onChange={(e) => setRefId(e.target.value)} 
                placeholder={`Enter ${scope} ID`} 
              />
            </div>
          )}
          
          <div className="space-y-1">
            <label className="text-on-surface-variant text-xs">Note</label>
            <textarea 
              className="w-full bg-surface-container-lowest border border-white/5 px-3 py-2 rounded-lg text-on-surface outline-none focus-visible:ring-1 focus-visible:ring-primary-fixed-dim min-h-[100px] resize-y"
              value={body} 
              onChange={(e) => setBody(e.target.value)} 
              aria-label="Note text" placeholder="Markdown" data-autofocus 
            />
          </div>
          
          <button 
            className={`${BTN} w-full`}
            disabled={!body || save.isPending} 
            onClick={() => save.mutate()}
          >
            {save.isPending ? "Saving" : "Save note"}
          </button>
        </div>
      </div>

      {/* Markdown Viewer Panel */}
      <div 
        ref={panelRef}
        inert={!activeSource}
        className={`fixed inset-0 z-50 transition-colors duration-300 flex justify-end ${activeSource ? 'opacity-100 pointer-events-auto' : 'opacity-0 pointer-events-none'}`}
      >
        <div className={`absolute inset-0 bg-background/80 transition-opacity duration-300 ${activeSource ? 'opacity-100' : 'opacity-0'}`} onClick={() => setActiveSource(null)} />
        
        <div className={`relative w-full max-w-3xl bg-surface-container border-l border-white/10 h-full shadow-2xl transform transition-transform duration-300 flex flex-col ${activeSource ? 'translate-x-0' : 'translate-x-full'}`}>
          <div className="flex items-center justify-between p-6 border-b border-white/10">
            <div>
              <h2 ref={headingRef} tabIndex={-1} data-autofocus className="text-[15px] font-semibold text-on-surface break-words">{activeSource?.citation}</h2>
              <p className="font-code-sm text-xs text-on-surface-variant mt-1">
                {activeSource ? (SOURCE_LABEL[activeSource.kind] ?? 'Note') : ''}
              </p>
            </div>
            <button className="p-2 text-on-surface-variant hover:text-on-surface hover:bg-white/5 rounded-full transition-colors cursor-pointer" aria-label="Close" onClick={() => setActiveSource(null)}>
              <span className="material-symbols-outlined">close</span>
            </button>
          </div>
          
          <div key={`${activeSource?.kind}:${activeSource?.ref}`} className="flex-1 overflow-y-auto p-8 custom-scrollbar">
            {sourceQuery.isPending && activeSource ? (
              <div className="flex flex-col items-center justify-center h-40 opacity-50">
                <span className="material-symbols-outlined animate-spin text-xl text-on-surface-variant mb-4">sync</span>
                <p className="font-code-label text-code-label text-primary-fixed-dim">Loading source</p>
              </div>
            ) : sourceQuery.isError ? (
              <div className="text-error bg-error/10 p-4 rounded-lg font-code-sm border border-error/20 whitespace-pre-wrap">
                Failed to load the source.
                {sourceQuery.error && ` Error: ${(sourceQuery.error as Error).message}`}
              </div>
            ) : sourceQuery.data?.text ? (() => {
              const { labels, body } = splitUntrusted(sourceQuery.data.text);
              return (
                <>
                  {labels.map((label, i) => (
                    <span key={i} className="inline-block font-code-label text-xs px-2 py-0.5 rounded border border-white/10 bg-surface-container-lowest text-on-surface-variant mb-2 mr-2">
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
                <h3 className="text-[15px] font-semibold text-on-surface">Similar documents</h3>
                {similarQuery.isPending && <p role="status" className="text-sm text-on-surface-variant/70">Loading</p>}
                {similarQuery.isError && <div className="text-error text-xs">{similarQuery.error.message}</div>}
                {similarQuery.data?.length === 0 && <p className="text-sm text-on-surface-variant/70">None</p>}
                {similarQuery.data?.map((r) => (
                  <button
                    key={`${r.kind}:${r.ref}`}
                    type="button"
                    title={r.ref}
                    className="flex w-full items-center gap-3 text-left p-3 rounded-lg border border-white/5 hover:border-white/20 cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary-fixed-dim"
                    onClick={() => openSource(r.kind, r.ref, sourceName(r.kind, r.ref, r.title, r.indexedAt))}
                  >
                    <span className="flex-1 min-w-0 truncate text-sm text-primary">{sourceName(r.kind, r.ref, r.title, r.indexedAt)}</span>
                    <span className="font-code-label text-xs text-on-surface-variant">{r.kind}</span>
                    <span className="font-code-sm text-xs text-on-surface-variant/70">{scorePct(r.score)}</span>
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

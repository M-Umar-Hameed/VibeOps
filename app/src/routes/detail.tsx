import { useEffect, useState } from "react";
import { Link } from "@tanstack/react-router";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { tickets } from "../api/tickets.js";
import { comments } from "../api/comments.js";
import { history } from "../api/history.js";
import { actors } from "../api/actors.js";
import { projects } from "../api/projects.js";
import { StaleVersionError, NotFoundError } from "../api/errors.js";
import { system } from "../api/system.js";
import { api } from "../lib/api.js";
import { Avatar } from "../components/Avatar.js";
import { AuditTimeline } from "../components/AuditTimeline.js";
import { CommentList } from "../components/CommentList.js";
import { SpecEditor } from "../components/SpecEditor.js";
import { SELECTED_TICKET_KEY } from "./forge/types.js";

export function DetailScreen({ id }: { id: string }) {
  const qc = useQueryClient();
  const tq = useQuery({ queryKey: ["ticket", id], queryFn: () => tickets.get(id) });
  const hq = useQuery({ queryKey: ["history", id], queryFn: () => history.get(id) });
  const cq = useQuery({ queryKey: ["comments", id], queryFn: () => comments.list(id) });
  const aq = useQuery({ queryKey: ["actors"], queryFn: actors.list });
  const pq = useQuery({ queryKey: ["projects"], queryFn: projects.list });
  const metricsQ = useQuery({ queryKey: ["systemMetrics"], queryFn: system.getMetrics });
  
  const actorName = (aid: string) => aq.data?.find((a) => a.id === aid)?.name ?? aid;

  const [status, setStatus] = useState<string | undefined>();
  const [conflict, setConflict] = useState(false);
  const [error, setError] = useState<string | undefined>();
  useEffect(() => { setStatus(undefined); }, [id]);
  // Follow the server's status on every refetch (another tab, the forge).
  useEffect(() => { if (tq.data) setStatus(tq.data.status); }, [tq.data]);

  const save = useMutation({
    mutationFn: () => tickets.update(id, tq.data!.version, { status }),
    onSuccess: () => { setConflict(false); setError(undefined); qc.invalidateQueries({ queryKey: ["ticket", id] }); qc.invalidateQueries({ queryKey: ["history", id] }); },
    onError: (e) => {
      // 409 also carries refusals like "verification required before close"; only a version clash is a conflict.
      // Revert to the server's status: a kept edit would leave the select on a value that cannot be re-picked to retry.
      if (e instanceof StaleVersionError && e.message.startsWith("stale version")) { setConflict(true); setStatus(tq.data?.status); qc.invalidateQueries({ queryKey: ["ticket", id] }); }
      else { setStatus(tq.data?.status); setError(e instanceof Error ? e.message : "Failed to save ticket"); }
    },
  });

  const [comment, setComment] = useState("");
  const addComment = useMutation({
    mutationFn: () => comments.add(id, comment),
    onSuccess: () => { setComment(""); qc.invalidateQueries({ queryKey: ["comments", id] }); qc.invalidateQueries({ queryKey: ["history", id] }); },
  });
  const commentError = addComment.isError && addComment.error instanceof Error ? addComment.error.message : undefined;

  const verifyTicket = useMutation({
    mutationFn: () => api.post(`/tickets/${id}/verify`),
    onSuccess: () => { 
      qc.invalidateQueries({ queryKey: ["ticket", id] }); 
      qc.invalidateQueries({ queryKey: ["history", id] }); 
      qc.invalidateQueries({ queryKey: ["comments", id] }); 
    },
    onError: (e) => setError(e instanceof Error ? e.message : "Failed to record verification"),
  });

  const handleExport = async () => {
    try {
      const { getSettings } = await import("../settings.js");
      const { baseUrl, apiKey } = await getSettings();
      const res = await fetch(`${baseUrl}/export/brief?kind=ticket&id=${id}`, {
        headers: { Authorization: `Bearer ${apiKey}` }
      });
      if (!res.ok) throw new Error(await res.json().then((b) => b.error).catch(() => "Export failed"));
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      const disp = res.headers.get("Content-Disposition");
      let filename = `ticket-${id.substring(0,8)}.md`;
      if (disp && disp.includes("filename=")) {
        filename = disp.split("filename=")[1].replace(/"/g, "");
      }
      a.download = filename;
      a.click();
      URL.revokeObjectURL(url);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Export failed");
    }
  };

  if (tq.isLoading) return <div className="p-8 text-primary-fixed-dim neon-pulse font-code-sm">Loading ticket data...</div>;
  if (tq.isError && !tq.data) return <div className="p-8 text-error font-code-sm" role="alert">{tq.error instanceof NotFoundError ? "Ticket not found" : "Failed to load ticket"}</div>;
  const t = tq.data!;

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 lg:gap-gutter">
      {/* Center Content Area */}
      <div className="col-span-1 lg:col-span-8 space-y-4 lg:space-y-gutter lg:border-r border-white/5 pr-0 lg:pr-8 pb-8 lg:pb-0">
        {conflict && <div className="bg-error-container/20 border border-error p-4 rounded text-error text-sm font-code-sm">This ticket changed elsewhere — reloaded; please redo your edit and save again.</div>}
        {error && <div className="bg-error-container/20 border border-error p-4 rounded text-error text-sm font-code-sm">{error}</div>}

        {/* Header Section */}
        <section className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <span className="font-code-label text-primary-fixed-dim tracking-widest">#{t.id.substring(0,8)}</span>
            <div className="flex gap-2 items-center">
              {t.requiresVerification && (
                <span className="px-2 py-0.5 rounded border font-code-sm text-[10px] uppercase tracking-wider border-orange-500/30 bg-orange-500/10 text-orange-500">
                  Verification Required
                </span>
              )}
              <a href="https://notebooklm.google.com/" target="_blank" rel="noreferrer" className="text-primary-fixed-dim hover:underline font-code-sm text-[10px] uppercase tracking-wider">
                Open NotebookLM
              </a>
              <button
                type="button"
                onClick={handleExport}
                className="px-2 py-0.5 rounded font-code-sm text-[10px] uppercase tracking-wider bg-primary/20 text-primary hover:bg-primary/30 border border-primary/30 cursor-pointer transition-colors"
              >
                Export brief
              </button>
              {t.requiresVerification && (
                <button
                  type="button"
                  onClick={() => verifyTicket.mutate()}
                  disabled={verifyTicket.isPending}
                  className="px-2 py-0.5 rounded font-code-sm text-[10px] uppercase tracking-wider bg-primary/20 text-primary hover:bg-primary/30 border border-primary/30 cursor-pointer disabled:opacity-50"
                >
                  Record verification
                </button>
              )}
              <span className={`px-2 py-0.5 rounded border font-code-sm text-[10px] uppercase tracking-wider ${t.priority === 'high' ? 'border-error/30 bg-error/10 text-error shadow-[0_0_8px_rgba(255,180,171,0.2)]' : 'border-secondary/30 bg-secondary/10 text-secondary'}`}>
                {t.priority}
              </span>
              <select 
                className="bg-transparent text-primary-fixed-dim text-xs font-code-label uppercase outline-none focus-visible:ring-1 focus-visible:ring-primary-fixed-dim cursor-pointer hover:bg-white/5 rounded px-2 py-1 disabled:opacity-50 disabled:cursor-not-allowed"
                value={status ?? t.status} 
                // A second change before the first save lands would send the old version and 409 against itself.
                disabled={save.isPending}
                title={save.isPending ? "Saving status" : undefined}
                onChange={(e) => {
                  setStatus(e.target.value);
                  // We simulate auto-save on select for smooth UX
                  setTimeout(() => save.mutate(), 0);
                }}
              >
                <option className="bg-surface text-on-surface" value="open">OPEN</option>
                <option className="bg-surface text-on-surface" value="in_progress">IN_PROGRESS</option>
                <option className="bg-surface text-on-surface" value="closed">CLOSED</option>
                <option className="bg-surface text-on-surface" value="planned">PLANNED</option>
                <option className="bg-surface text-on-surface" value="review">REVIEW</option>
              </select>
              <Link
                to="/forge"
                onClick={() => localStorage.setItem(SELECTED_TICKET_KEY, id)}
                className="px-2 py-0.5 rounded font-code-sm text-[10px] uppercase tracking-wider bg-primary/20 text-primary hover:bg-primary/30 border border-primary/30 cursor-pointer transition-colors"
              >
                Open in Forge
              </Link>
            </div>
          </div>
          <div>
            <h2 className="font-headline-md md:font-headline-lg text-headline-md md:text-headline-lg text-primary leading-tight">{t.title}</h2>
            <p className="text-sm text-on-surface-variant/70 mt-1">Ticket details, history, and comments.</p>
          </div>
          
          {/* Metadata Bar */}
          <div className="flex flex-wrap items-center gap-6 py-4 border-y border-white/5">
            <div className="flex items-center gap-2">
              <Avatar actorId={t.assigneeId} size="md" />
              <div className="flex flex-col ml-2">
                <span className="font-code-sm text-[11px] text-on-surface-variant uppercase opacity-50">Assignee</span>
                <span className="font-body-sm text-on-surface">{t.assigneeId ? actorName(t.assigneeId) : "Unassigned"}</span>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <span className="material-symbols-outlined text-on-surface-variant text-base">category</span>
              <div className="flex flex-col">
                <span className="font-code-sm text-[11px] text-on-surface-variant uppercase opacity-50">Project</span>
                <span className="font-body-sm text-on-surface">{pq.data?.find((p) => p.id === t.projectId)?.name ?? t.projectId}</span>
              </div>
            </div>
          </div>
        </section>

        {/* Description */}
        <SpecEditor ticket={t} />

        {/* Audit Timeline */}
        <section className="space-y-6 pt-6 border-t border-white/5">
          <div className="flex items-center gap-2 text-primary-fixed-dim">
            <span className="material-symbols-outlined text-base">history</span>
            <h3 className="font-headline-md text-headline-md">Audit Timeline</h3>
          </div>
          <AuditTimeline events={hq.data} actorName={actorName} />
        </section>

        {/* Comments Section */}
        <section className="space-y-6 pt-6 border-t border-white/5 pb-8">
          <div className="flex items-center gap-2 text-primary-fixed-dim">
            <span className="material-symbols-outlined text-base">forum</span>
            <h3 className="font-headline-md text-headline-md">Comments</h3>
          </div>
          <CommentList items={cq.data} actorName={actorName} />
        </section>

        {/* Input area */}
        <div className="sticky bottom-0 z-10 bg-background pb-2">
          <div className="relative">
            <textarea 
              rows={1}
              className={`w-full bg-surface-container-lowest border border-white/10 rounded-xl px-4 py-2.5 pr-36 text-sm text-on-surface focus:border-primary-fixed-dim focus:ring-1 focus:ring-primary-fixed-dim/30 outline-none transition-all resize-y ${comment ? "min-h-[100px]" : "min-h-[44px] focus:min-h-[100px]"}`}
              placeholder="Comment — reaches the next run's planner and worker"
              value={comment}
              onChange={(e) => setComment(e.target.value)}
            ></textarea>
            {commentError && <p role="alert" className="text-error text-xs mt-1">{commentError}</p>}
            <div className="absolute bottom-1.5 right-1.5 flex gap-2">
              <button 
                className="px-4 py-1.5 bg-primary text-on-primary font-bold text-sm rounded transition-transform active:scale-95 shadow-[0_0_15px_rgba(0,219,233,0.3)] disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                disabled={!comment.trim() || addComment.isPending}
                onClick={() => addComment.mutate()}
              >
                Post Update
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* Right Sidebar (Insights Panel) */}
      <aside className="col-span-1 lg:col-span-4 space-y-4 lg:space-y-gutter lg:sticky lg:top-0 lg:max-h-screen">
        <div className="glass-card rounded-xl p-6 space-y-6">
          <div className="flex items-center justify-between">
            <h3 className="font-headline-md text-headline-md text-primary-fixed-dim flex items-center gap-2">
              <span className="material-symbols-outlined">psychology</span>
              RAG Insights
            </h3>
          </div>

          {/* Visual Knowledge Graph */}
          <div className="w-full h-48 bg-black/40 rounded-lg relative overflow-hidden border border-white/5 group">
            <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
              <div className="text-center">
                <p className="font-code-label text-[10px] uppercase text-primary-fixed-dim animate-pulse">Analyzing Nodes...</p>
              </div>
            </div>
            {/* Nodes overlay */}
            <div className="absolute inset-0 p-4 flex flex-wrap gap-2 content-start opacity-0 group-hover:opacity-100 transition-opacity duration-500">
              <span className="bg-primary/10 border border-primary/20 text-[9px] px-2 py-0.5 rounded-full text-primary">ticket_{t.id.substring(0,4)}</span>
              <span className="bg-secondary/10 border border-secondary/20 text-[9px] px-2 py-0.5 rounded-full text-secondary">proj_{t.projectId}</span>
            </div>
          </div>

          {/* System Health Snapshot Panel */}
          <div className="glass-card rounded-xl p-4 space-y-4 mt-6">
            <p className="font-code-sm text-[11px] text-on-surface-variant uppercase opacity-50 flex items-center gap-2">
              <span className="material-symbols-outlined text-xs">storage</span>
              System Health Snapshot
            </p>
            <div className="space-y-3">
              <div className="space-y-1">
                <div className="flex justify-between text-[10px] font-code-label">
                  <span>CPU LOAD</span>
                  <span className="text-primary-fixed-dim">{metricsQ.data?.cpuLoad ?? "--"}%</span>
                </div>
                <div className="h-1 bg-white/5 rounded-full overflow-hidden">
                  <div className="h-full bg-primary-fixed-dim transition-all duration-1000" style={{ width: `${metricsQ.data?.cpuLoad ?? 0}%` }}></div>
                </div>
              </div>
              <div className="space-y-1">
                <div className="flex justify-between text-[10px] font-code-label">
                  <span>MEMORY</span>
                  <span className="text-secondary">{metricsQ.data?.memoryUsed ?? "--"}%</span>
                </div>
                <div className="h-1 bg-white/5 rounded-full overflow-hidden">
                  <div className="h-full bg-secondary shadow-[0_0_8px_rgba(207,92,255,0.4)] transition-all duration-1000" style={{ width: `${metricsQ.data?.memoryUsed ?? 0}%` }}></div>
                </div>
              </div>
              <div className="space-y-1">
                <div className="flex justify-between text-[10px] font-code-label">
                  <span>I/O WAIT</span>
                  <span className="text-error">{metricsQ.data?.ioWait ?? "--"}ms</span>
                </div>
                <div className="h-1 bg-white/5 rounded-full overflow-hidden">
                  <div className="h-full bg-error transition-all duration-1000" style={{ width: `${Math.min(100, (metricsQ.data?.ioWait ?? 0) / 10)}%` }}></div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </aside>
    </div>
  );
}

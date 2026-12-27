import { useEffect, useState } from "react";
import { Link, useLocation } from "@tanstack/react-router";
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
import { Priority } from "../components/StatusBadge.js";
import { StageTrack, ticketTrack } from "../components/StageTrack.js";
import { statusLabel } from "../lib/status.js";
import { BTN, BTN_MAIN, FIELD } from "../lib/ui.js";

export function DetailScreen({ id }: { id: string }) {
  const qc = useQueryClient();
  const location = useLocation();
  const runFailed = (location.state as { runFailed?: string } | undefined)?.runFailed;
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

  const [addingBlocker, setAddingBlocker] = useState(false);
  const [blockerQ, setBlockerQ] = useState("");
  const [debouncedBlockerQ, setDebouncedBlockerQ] = useState("");
  const [blockerError, setBlockerError] = useState<string | undefined>();
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedBlockerQ(blockerQ), 200);
    return () => clearTimeout(timer);
  }, [blockerQ]);
  const blockerSearchQ = useQuery({
    queryKey: ["tickets", "blocker-search", debouncedBlockerQ],
    queryFn: () => tickets.search(debouncedBlockerQ),
    enabled: addingBlocker && debouncedBlockerQ.trim().length > 0,
  });
  const addBlocker = useMutation({
    mutationFn: (blockedById: string) => tickets.addBlocker(id, blockedById),
    onSuccess: () => {
      setBlockerError(undefined);
      setBlockerQ("");
      setDebouncedBlockerQ("");
      setAddingBlocker(false);
      qc.invalidateQueries({ queryKey: ["ticket", id] });
      qc.invalidateQueries({ queryKey: ["history", id] });
    },
    onError: (e) => setBlockerError(e instanceof Error ? e.message : "Failed to add blocker"),
  });
  const removeBlocker = useMutation({
    mutationFn: (blockedById: string) => tickets.removeBlocker(id, blockedById),
    onSuccess: () => {
      setBlockerError(undefined);
      qc.invalidateQueries({ queryKey: ["ticket", id] });
      qc.invalidateQueries({ queryKey: ["history", id] });
    },
    onError: (e) => setBlockerError(e instanceof Error ? e.message : "Failed to remove blocker"),
  });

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

  if (tq.isLoading) return <div className="p-8 text-outline text-sm">Loading ticket</div>;
  if (tq.isError && !tq.data) return <div className="p-8 text-error text-sm" role="alert">{tq.error instanceof NotFoundError ? "Ticket not found" : "Failed to load ticket"}</div>;
  const t = tq.data!;

  const meta = (label: string, value: React.ReactNode) => (
    <div className="flex items-center justify-between gap-4 h-9 text-sm">
      <dt className="text-xs text-outline">{label}</dt>
      <dd className="text-on-surface flex items-center gap-2 min-w-0">{value}</dd>
    </div>
  );
  const alert = "border border-error/40 bg-error-container/40 px-4 py-3 rounded-lg text-error text-sm";

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 pb-8">
      <div className="col-span-1 lg:col-span-9 space-y-6 min-w-0">
        {runFailed && <div role="alert" className="text-error text-xs">The ticket was created, but its run did not start: {runFailed}</div>}
        {conflict && <div className={alert}>This ticket changed elsewhere and was reloaded. Redo your edit and save again</div>}
        {error && <div className={alert}>{error}</div>}

        <section className="space-y-4">
          <div className="flex flex-wrap items-baseline gap-x-3">
            <h2 className="text-[20px] leading-7 font-semibold text-on-surface break-words min-w-0">{t.title}</h2>
            <span className="font-code-sm text-code-sm text-outline">{t.id.substring(0, 8)}</span>
          </div>
          <div className="flex flex-wrap gap-2 items-center">
            <Link to="/forge" onClick={() => localStorage.setItem(SELECTED_TICKET_KEY, id)} className={BTN_MAIN}>
              Open in Forge
            </Link>
            <select
              className={`${FIELD} cursor-pointer`}
              aria-label="Status" value={status ?? t.status}
              // A second change before the first save lands would send the old version and 409 against itself.
              disabled={save.isPending}
              title={save.isPending ? "Saving status" : undefined}
              onChange={(e) => {
                setStatus(e.target.value);
                setTimeout(() => save.mutate(), 0);
              }}
            >
              {["open", "planned", "in_progress", "review", "closed"].map((v) => <option key={v} value={v}>{statusLabel(v)}</option>)}
            </select>
            {t.requiresVerification && (
              <button type="button" onClick={() => verifyTicket.mutate()} disabled={verifyTicket.isPending} className={BTN}>
                Record verification
              </button>
            )}
            <button type="button" onClick={handleExport} className={BTN}>Export brief</button>
            <a href="https://notebooklm.google.com/" target="_blank" rel="noreferrer" className={BTN}>Open NotebookLM</a>
          </div>
          <div className="pt-2">
            <StageTrack size="large" {...ticketTrack(t.status, t.activeRun)} />
          </div>
          <div className="space-y-2 pt-2">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-sm">
              <span className="text-xs text-outline">Waits for</span>
              {(t.blockedBy ?? []).map((b) => (
                <span key={b.id} className="inline-flex items-center gap-1.5 min-w-0">
                  <Link to="/tickets/$id" params={{ id: b.id }} className="text-on-surface hover:underline truncate max-w-[36ch]">
                    {b.title}
                  </Link>
                  {b.status === "closed" && <span className="text-xs text-outline">(closed)</span>}
                  <button
                    type="button"
                    aria-label={`Remove ${b.title}`}
                    disabled={removeBlocker.isPending}
                    onClick={() => removeBlocker.mutate(b.id)}
                    className="text-xs text-outline hover:text-on-surface cursor-pointer disabled:opacity-50"
                  >
                    Remove
                  </button>
                </span>
              ))}
              <button
                type="button"
                aria-expanded={addingBlocker}
                onClick={() => { setAddingBlocker((v) => !v); setBlockerError(undefined); }}
                className={BTN}
              >
                Add
              </button>
              {blockerError && <span role="alert" className="text-error text-xs">{blockerError}</span>}
            </div>
            {addingBlocker && (
              <div className="relative max-w-md space-y-1">
                <input
                  type="text"
                  aria-label="Search blocker ticket"
                  placeholder="Search by title"
                  className={`${FIELD} w-full`}
                  value={blockerQ}
                  onChange={(e) => setBlockerQ(e.target.value)}
                  onKeyDown={(e) => { if (e.key === "Escape") { setAddingBlocker(false); setBlockerQ(""); } }}
                />
                {debouncedBlockerQ.trim().length > 0 && (
                  <div className="border border-white/10 bg-surface-container-high rounded-lg overflow-hidden">
                    {blockerSearchQ.isLoading && <div className="px-3 py-2 text-xs text-outline">Searching</div>}
                    {blockerSearchQ.isError && <div className="px-3 py-2 text-xs text-error">Failed to search</div>}
                    {blockerSearchQ.isSuccess && (() => {
                      const existing = new Set([id, ...(t.blockedBy ?? []).map((b) => b.id)]);
                      const hits = blockerSearchQ.data.tickets.filter((hit) => !existing.has(hit.id));
                      if (!hits.length) return <div className="px-3 py-2 text-xs text-outline">No tickets found</div>;
                      return (
                        <>
                          <ul className="max-h-48 overflow-y-auto divide-y divide-white/5">
                            {hits.slice(0, 20).map((hit) => (
                              <li key={hit.id}>
                                <button
                                  type="button"
                                  disabled={addBlocker.isPending}
                                  onClick={() => addBlocker.mutate(hit.id)}
                                  className="w-full text-left px-3 py-2 text-sm text-on-surface hover:bg-white/5 cursor-pointer flex items-center justify-between gap-2 disabled:opacity-50"
                                >
                                  <span className="truncate">{hit.title}</span>
                                  <span className="text-xs text-outline shrink-0">{statusLabel(hit.status)}</span>
                                </button>
                              </li>
                            ))}
                          </ul>
                          {(hits.length > 20 || blockerSearchQ.data.truncated) && (
                            <div className="px-3 py-2 text-xs text-outline border-t border-white/5">
                              Showing the first 20. Type more of the title.
                            </div>
                          )}
                        </>
                      );
                    })()}
                  </div>
                )}
              </div>
            )}
          </div>
        </section>

        <div className="border-t border-white/10 pt-4">
          <SpecEditor ticket={t} />
        </div>

        <section className="space-y-2 border-t border-white/10 pt-4">
          <h3 className="text-[15px] font-semibold text-on-surface">History</h3>
          <AuditTimeline events={hq.data} actorName={actorName} />
        </section>

        <section className="space-y-3 border-t border-white/10 pt-4">
          <h3 className="text-[15px] font-semibold text-on-surface">Comments</h3>
          <CommentList items={cq.data} actorName={actorName} />
          <textarea
            aria-label="Comment" rows={3}
            className={`${FIELD} h-auto w-full max-w-[70ch] py-2 resize-y block`}
            placeholder="Comment for the next run's planner and worker"
            value={comment}
            onChange={(e) => setComment(e.target.value)}
          />
          {commentError && <div role="alert" className="text-error text-xs">{commentError}</div>}
          <button
            type="button"
            onClick={() => addComment.mutate()}
            disabled={!comment.trim() || addComment.isPending}
            className={BTN}
          >
            Add comment
          </button>
        </section>
      </div>

      <aside className="col-span-1 lg:col-span-3 min-w-0">
        <dl className="divide-y divide-white/5">
          {meta("Assignee", <>{t.assigneeId && <Avatar actorId={t.assigneeId} size="sm" />}<span className="truncate">{t.assigneeId ? actorName(t.assigneeId) : "Unassigned"}</span></>)}
          {meta("Project", <span className="truncate">{pq.data?.find((p) => p.id === t.projectId)?.name ?? t.projectId}</span>)}
          {t.priority !== "normal" && meta("Priority", <Priority priority={t.priority} />)}
          {t.requiresVerification && meta("Close", <span>Needs verification</span>)}
        </dl>
        <p className="mt-6 text-xs text-outline tabular-nums">
          This computer: CPU {metricsQ.data?.cpuLoad ?? "--"}%, memory {metricsQ.data?.memoryUsed ?? "--"}%
        </p>
      </aside>
    </div>
  );
}

import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useStreamConnected, useStreamDown } from "../lib/events.js";
import { Link } from "@tanstack/react-router";
import { tickets } from "../api/tickets.js";
import { projects } from "../api/projects.js";
import { actors } from "../api/actors.js";
import { system } from "../api/system.js";
import { formatUptime } from "../lib/format-uptime.js";
import { Avatar } from "../components/Avatar.js";
import { StatusBadge, Priority } from "../components/StatusBadge.js";
import { StageTrack, ticketTrack } from "../components/StageTrack.js";
import { statusLabel } from "../lib/status.js";
import { BTN_MAIN, FIELD } from "../lib/ui.js";
import type { Ticket } from "../api/types.js";
import { useProject } from "../context/project.js";
import { usePaged } from "../components/Pager.js";

export function ListScreen() {
  const { activeProjectId } = useProject();
  const [projectId, setProjectId] = useState<string>("");
  const [status, setStatus] = useState<string>("");
  const [q, setQ] = useState("");
  const [debouncedQ, setDebouncedQ] = useState("");

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQ(q), 300);
    return () => clearTimeout(timer);
  }, [q]);
  
  const projQ = useQuery({ queryKey: ["projects"], queryFn: projects.list });
  const actQ = useQuery({ queryKey: ["actors"], queryFn: actors.list });
  
  const effectiveProjectId = activeProjectId ?? (projectId || undefined);
  const streamConnected = useStreamConnected();
  
  // Every ticket of the project: the track counts them and the default view filters them.
  const boardQ = useQuery({
    queryKey: ["tickets", "board", effectiveProjectId ?? ""],
    queryFn: () => tickets.list({ projectId: effectiveProjectId, status: undefined }),
    refetchInterval: streamConnected ? false : 5000,
  });
  const board = boardQ.data ?? [];
  const inStop = (t: Ticket, s: string) =>
    s === "plan" ? t.status === "open" || t.status === "planned"
    // ponytail: updatedAt stands for the closing time; a later edit of a closed ticket counts it again.
    : s === "promoted" ? t.status === "closed" && Date.now() - Date.parse(t.updatedAt) < 7 * 86400_000
    : s ? t.status === s : t.status !== "closed";
  const local = !debouncedQ && (status === "" || status === "plan" || status === "promoted");

  const queryQ = useQuery({
    queryKey: ["tickets", { activeProjectId, projectId, status, q: debouncedQ }],
    // /search spans every status, so narrow it to the active filter here.
    queryFn: () => debouncedQ
      ? tickets.search(debouncedQ, effectiveProjectId).then((r) => ({
          rows: r.tickets.filter((t) => inStop(t, status)),
          truncated: r.truncated,
        }))
      : tickets.list({ projectId: effectiveProjectId, status }).then((rows) => ({ rows, truncated: false })),
    enabled: !local,
    refetchInterval: streamConnected ? false : 5000,
  });
  const listQ = local ? boardQ : queryQ;
  const rows = local ? board.filter((t) => inStop(t, status)) : queryQ.data?.rows;
  const truncated = !local && !!queryQ.data?.truncated;

  const count = (s: string) => board.filter((t) => inStop(t, s)).length;
  const waiting = count("review");
  const STOP_STATUS = ["plan", "in_progress", "review", "promoted"];
  const stopNotes = boardQ.data ? [
    count("plan"), count("in_progress"),
    waiting ? <span className="text-primary-fixed-dim">{waiting} {waiting === 1 ? "waits" : "wait"} for you</span> : "0",
    `${count("promoted")} promoted this week`,
  ] : [];

  const pagedTickets = usePaged(rows ?? [], `${activeProjectId}|${projectId}|${status}|${debouncedQ}`);
  const showAssignee = pagedTickets.rows.some((t) => t.assigneeId);
  // With a project chosen in the sidebar every row would name the same project, so the column goes.
  const showProject = !activeProjectId;
  const cols = 3 + (showProject ? 1 : 0) + (showAssignee ? 1 : 0);
  const actorName = (id: string | null) => actQ.data?.find((a) => a.id === id)?.name ?? "Unassigned";

  const projectName = (id: string) => projQ.data?.find((p) => p.id === id)?.name ?? "";
  const metricsQ = useQuery({ queryKey: ["systemMetrics"], queryFn: system.getMetrics, refetchInterval: 30_000 });
  const [logsOpen, setLogsOpen] = useState(false);
  const logsQ = useQuery({ queryKey: ["systemLogs"], queryFn: system.getLogs, enabled: logsOpen, refetchInterval: 10_000 });
  const statusQ = useQuery({ queryKey: ["systemStatus"], queryFn: system.getStatus, refetchInterval: 30_000 });
  const away = useStreamDown() || statusQ.isError;

  const select = `${FIELD} appearance-none pr-8 cursor-pointer w-full`;
  const chevron = <span aria-hidden="true" className="absolute right-2 top-1/2 -translate-y-1/2 material-symbols-outlined text-[18px] text-outline pointer-events-none">expand_more</span>;
  const statusRow = (label: string, value: React.ReactNode, dot: string, title?: string) => (
    <div className="flex items-center justify-between gap-4 h-8 text-sm">
      <span className="flex items-center gap-2 shrink-0">
        <span className={`w-2 h-2 rounded-full ${dot}`} />
        <span className="text-on-surface">{label}</span>
      </span>
      <span title={title} className="text-xs text-on-surface-variant text-right min-w-0 truncate tabular-nums">{value}</span>
    </div>
  );
  const ok = "bg-green-500", off = "bg-outline-variant";

  return (
    <div className="space-y-6 pb-8">
      <div className="flex items-center justify-between gap-4">
        <h2 className="text-[20px] font-semibold text-on-surface">Board</h2>
        <Link to="/create" className={BTN_MAIN}>New ticket</Link>
      </div>

      <StageTrack
        size="large"
        stage={waiting ? 2 : 0}
        state={waiting ? "waiting" : "idle"}
        notes={stopNotes}
        selected={STOP_STATUS.indexOf(status)}
        onSelect={(i) => setStatus(status === STOP_STATUS[i] ? "" : STOP_STATUS[i])}
      />

      <section>
        <div className="flex flex-wrap items-center gap-x-6 gap-y-2 pb-3">
          <label className="flex items-center gap-2 text-xs text-on-surface-variant">
            Project
            <span className="relative w-36">
              <select className={select} value={activeProjectId ?? projectId} aria-label="Project" onChange={(e) => setProjectId(e.target.value)} disabled={!!activeProjectId}>
                <option value="">All projects</option>
                {projQ.data?.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
              {chevron}
            </span>
          </label>
          <label className="flex items-center gap-2 text-xs text-on-surface-variant">
            Status
            <span className="relative w-36">
              <select className={select} value={status} aria-label="Status" onChange={(e) => setStatus(e.target.value)}>
                <option value="">Not closed</option>
                {["open", "planned", "in_progress", "review", "closed"].map((v) => <option key={v} value={v}>{statusLabel(v)}</option>)}
                <option value="plan">Open or planned</option>
                <option value="promoted">Promoted this week</option>
              </select>
              {chevron}
            </span>
          </label>
          <input
            className={`${FIELD} flex-1 min-w-28 max-w-64 ml-auto`}
            aria-label="Filter tickets"
            placeholder="Filter by text"
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
        </div>

        <div className="overflow-x-auto w-full border-t border-white/10">
          <table className="w-full table-fixed text-left text-sm text-on-surface-variant min-w-[560px]">
            <thead className="text-xs text-outline">
              <tr className="h-9">
                <th className="px-3 font-medium">Subject</th>
                <th className="px-3 font-medium w-36">Status</th>
                {showProject && <th className="px-3 font-medium w-44">Project</th>}
                {showAssignee && <th className="px-3 font-medium w-36 hidden lg:table-cell">Assignee</th>}
                <th className="px-3 font-medium w-20">ID</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/5 border-t border-white/5">
              {listQ.isError && (
                <tr><td colSpan={cols} className="px-3 py-8 text-center text-error">Failed to load tickets</td></tr>
              )}
              {listQ.isLoading && (
                <tr><td colSpan={cols} className="px-3 py-8 text-center text-outline">Loading tickets</td></tr>
              )}
              {listQ.isSuccess && rows?.length === 0 && (
                <tr><td colSpan={cols} className="px-3 py-12 text-center text-outline">{boardQ.isSuccess && board.length === 0 ? "No tickets yet" : "No tickets match"}</td></tr>
              )}
              {pagedTickets.rows.map((t) => (
                <tr key={t.id} className="h-11 hover:bg-white/[0.03] transition-colors duration-150">
                  <td className="px-3">
                    <div className="flex items-center gap-3 min-w-0">
                      <Link to="/tickets/$id" params={{ id: t.id }} title={t.title} className="text-on-surface truncate hover:underline">
                        {t.title}
                      </Link>
                      <Priority priority={t.priority} />
                    </div>
                  </td>
                  <td className="px-3">
                    <div className="flex items-center gap-2 min-w-0">
                      <StageTrack {...ticketTrack(t.status, t.activeRun)} />
                      <StatusBadge status={t.status} />
                      {(() => {
                        const open = (t.blockedBy ?? []).filter((b) => b.status !== "closed");
                        return open.length > 0 ? (
                          <span className="text-xs text-outline shrink-0" title={open.map((b) => b.title).join(", ")}>waits</span>
                        ) : null;
                      })()}
                      {t.activeRun && <span data-testid="active-run-badge" className="text-xs text-outline truncate">{t.activeRun.stage}</span>}
                    </div>
                  </td>
                  {showProject && <td className="px-3 truncate" title={projectName(t.projectId)}>{projectName(t.projectId)}</td>}
                  {showAssignee && (
                    <td className="px-3 hidden lg:table-cell">
                      <div className="flex items-center gap-2 min-w-0">
                        {t.assigneeId && <Avatar actorId={t.assigneeId} size="sm" />}
                        <span className={`text-xs truncate ${t.assigneeId ? "" : "text-outline"}`}>{t.assigneeId ? actorName(t.assigneeId) : "Unassigned"}</span>
                      </div>
                    </td>
                  )}
                  <td className="px-3 font-code-sm text-code-sm text-outline">{t.id.substring(0, 8)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {pagedTickets.pager && <div className="border-t border-white/5">{pagedTickets.pager}</div>}
        {truncated && <div className="px-3 pt-2 text-xs text-outline">Only the newest 200 matches were searched</div>}
      </section>

      <section className="grid grid-cols-1 lg:grid-cols-3 gap-6 border-t border-white/10 pt-4">
        <div>
          <div className="flex items-center justify-between h-9">
            <h4 className="text-[15px] font-semibold text-on-surface">System status</h4>
            <button type="button" onClick={() => statusQ.refetch()} className="text-outline hover:text-on-surface cursor-pointer" aria-label="Refresh system status">
              <span className="material-symbols-outlined text-[18px]">refresh</span>
            </button>
          </div>
          {away ? statusRow("Server", "Not reachable", "bg-red-500") : statusQ.data && (
            <>
              {statusRow("Database", statusQ.data.db, statusQ.data.db === "ok" ? ok : "bg-red-500")}
              {statusQ.data.search === "loading" ? statusRow("Search model", `${statusQ.data.embedder}, loading`, off, statusQ.data.searchError)
                : statusQ.data.search === "failed" ? statusRow("Search model", `${statusQ.data.embedder}, not available`, "bg-red-500", statusQ.data.searchError)
                : statusRow("Search model", statusQ.data.embedder, ok)}
              {statusQ.data.partsLeft > 0 && statusRow("Search index", `${statusQ.data.partsLeft} ${statusQ.data.partsLeft === 1 ? "part" : "parts"} still to be read`, off)}
              {statusRow("Folder watch", statusQ.data.search === "loading" && statusQ.data.watcher?.status === "stopped" ? "Waits for the search model" : `${statusLabel(statusQ.data.watcher?.status ?? "")} (${statusQ.data.watcher?.indexed} files read)`, statusQ.data.watcher?.status === "running" ? ok : off)}
              {statusRow("Forge", statusQ.data.activeRuns === 1 ? "1 run is active" : `${statusQ.data.activeRuns} runs are active`, ok)}
            </>
          )}
          {!away && statusRow("Uptime", metricsQ.data ? formatUptime(metricsQ.data.uptimeMs) : "--", ok)}
        </div>
        <div className="lg:col-span-2 min-w-0">
          <button
            type="button"
            aria-expanded={logsOpen}
            aria-controls="system-log"
            onClick={() => setLogsOpen((v) => !v)}
            className="h-9 flex items-center gap-2 text-[15px] font-semibold text-on-surface cursor-pointer"
          >
            System log
            <span aria-hidden="true" className={`material-symbols-outlined text-[18px] text-outline ${logsOpen ? "rotate-180" : ""}`}>expand_more</span>
          </button>
          {logsOpen && (
            <div id="system-log" className="font-code-sm text-code-sm space-y-1 overflow-y-auto terminal-scroll max-h-[250px]">
              {/* boot entry guarantees at least one row, so no empty-state branch */}
              {logsQ.data?.map((log, i) => (
                <div key={i} className="flex gap-3">
                  <span className="text-outline">{log.at}</span>
                  <span className={log.level === "info" ? "text-outline" : "text-error"}>{log.level}</span>
                  <span className="text-on-surface-variant">{log.message}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}

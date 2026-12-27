import { FIELD } from "../../lib/ui.js";
import { statusLabel } from "../../lib/status.js";
import { shownModel } from "../../api/chat.js";
import { useState, memo, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { api } from "../../lib/api.js";
import { WorkOrderComposer, modelOptionsForRole } from "../../components/WorkOrderComposer.js";
import { usePaged } from "../../components/Pager.js";
import { parseSel, type Ticket, type Agent } from "./types.js";

type TicketListPaneProps = {
  tickets: Ticket[];
  selectedTicketId: string | null;
  activeProjectId: string | null;
  agents: Agent[];
  agentsLoaded?: boolean;
  workDefaultModel: string;
  planAgent: string;
  workAgent: string;
  reviewAgent: string;
  onSelectTicket: (t: Ticket) => void;
  onTicketCreated: (t: Ticket) => void;
  ticketsError: string;
  closedTickets?: Ticket[];
  quietComposer?: boolean;
  lessonProposalsCount?: number;
  lessonInUseCount?: number;
  lessonsSelected?: boolean;
  onOpenLessons?: () => void;
  projectNames?: Record<string, string>;
};

const rowClass = (selected: boolean) =>
  `px-3 py-2 min-h-11 flex flex-col justify-center rounded-lg cursor-pointer transition-colors duration-150 ${selected ? "bg-surface-container-highest text-on-surface" : "text-on-surface-variant hover:bg-white/5 hover:text-on-surface"}`;

function PagedTickets({ list, resetKey = "", selectedId, render }: { list: Ticket[]; resetKey?: string; selectedId: string | null; render: (t: Ticket) => ReactNode }) {
  const { rows, pager } = usePaged(list, resetKey, selectedId);
  return <>{rows.map(render)}{pager}</>;
}

export const TicketListPane = memo(function TicketListPane({
  tickets,
  selectedTicketId,
  activeProjectId,
  agents,
  agentsLoaded = true,
  workDefaultModel,
  planAgent,
  workAgent,
  reviewAgent,
  onSelectTicket,
  onTicketCreated,
  ticketsError,
  closedTickets = [],
  quietComposer,
  lessonProposalsCount = 0,
  lessonInUseCount = 0,
  lessonsSelected = false,
  onOpenLessons,
  projectNames = {},
}: TicketListPaneProps) {
  const queryClient = useQueryClient();
  const [cleaningSandboxes, setCleaningSandboxes] = useState(false);
  const [cleanupNote, setCleanupNote] = useState("");
  const [closedExpanded, setClosedExpanded] = useState(false);
  const [closedFilter, setClosedFilter] = useState("");

  const handleCleanupSandboxes = async () => {
    setCleaningSandboxes(true);
    setCleanupNote("");
    try {
      const r = await api.post("/forge/sandboxes/cleanup") as { discarded: string[]; reclaimedBytes: number; orphans: string[] };
      const mb = (r.reclaimedBytes / 1_048_576).toFixed(1);
      setCleanupNote(r.discarded.length
        ? `Removed ${r.discarded.length} merged sandbox${r.discarded.length === 1 ? "" : "es"} (${mb} MB)${r.orphans.length ? `; ${r.orphans.length} orphan dir(s) need manual removal` : ""}`
        : "Nothing to clean - no merged sandboxes on disk");
    } catch (e: any) {
      setCleanupNote(e.message || "Cleanup failed");
    } finally {
      setCleaningSandboxes(false);
    }
  };

  // Tickets that wait for the person come first.
  const groups = {
    review: tickets.filter(t => t.status === "review"),
    in_progress: tickets.filter(t => t.status === "in_progress"),
    planned: tickets.filter(t => t.status === "planned"),
    open: tickets.filter(t => t.status === "open"),
  };
  const shownGroups = Object.entries(groups).filter(([, list]) => list.length > 0);

  return (
    <div className="w-64 xl:w-80 shrink-0 border-r border-white/10 overflow-y-auto flex flex-col">
      <div className="p-4 border-b border-white/5 space-y-3">
        <div className="flex items-start justify-between gap-2">
          <div>
            <h2 className="text-[20px] leading-7 font-semibold text-on-surface">Forge</h2>
          </div>
          <button
            type="button"
            title="Remove sandboxes of closed tickets whose branches are fully merged"
            aria-label="Clean up merged sandboxes"
            disabled={cleaningSandboxes}
            onClick={handleCleanupSandboxes}
            className="shrink-0 p-1.5 rounded text-on-surface-variant hover:text-on-surface hover:bg-white/5 transition-colors disabled:opacity-50"
          >
            <span className={`material-symbols-outlined text-[18px] ${cleaningSandboxes ? "animate-spin" : ""}`}>
              {cleaningSandboxes ? "refresh" : "cleaning_services"}
            </span>
          </button>
        </div>
        {cleanupNote && <p className="text-xs font-code-sm text-on-surface-variant/70">{cleanupNote}</p>}
        {!activeProjectId && (
          <p className="text-xs text-on-surface-variant/70">Select a project to create a ticket</p>
        )}
        <WorkOrderComposer
          quiet={quietComposer}
          submitDisabled={!activeProjectId}
          noAgent={agentsLoaded && !agents.some(a => a.roles.length > 0)}
          createTicket={({ title, body }) =>
            api.post("/tickets", { projectId: activeProjectId, title, body }) as Promise<Ticket>}
          modelOptions={modelOptionsForRole(agents, "work")}
          defaultModel={workDefaultModel}
          launchPipeline={(t, effort, work) => {
            const plan = parseSel(planAgent), workSel = parseSel(workAgent), review = parseSel(reviewAgent);
            const w = work ?? workSel;
            const body: Record<string, any> = {
              ticketId: t.id,
              planAgent: plan.agent, workAgent: w.agent, reviewAgent: review.agent,
              extraPrompt: "", force: false, effort,
            };
            if (plan.model) body.planModel = plan.model;
            if (w.model) body.workModel = w.model;
            if (review.model) body.reviewModel = review.model;
            return api.post("/forge/pipeline", body) as Promise<{ runId: string | null; waiting?: boolean; waitsFor?: { id: string; title: string }[]; doctorWarnings?: string[] }>;
          }}
          onCreated={async (t) => {
            await queryClient.invalidateQueries({ queryKey: ["forge", "tickets"] });
            onTicketCreated(t as Ticket);
          }}
        />
      </div>
      {ticketsError && <div role="alert" className="text-error text-xs p-4">{ticketsError}</div>}
      <div className="flex-1 p-4 space-y-6">
        {shownGroups.map(([status, list]) => (
          <div key={status} className="space-y-1">
            <h3 className="text-xs font-semibold text-outline tabular-nums">{statusLabel(status)} ({list.length})</h3>
            <div className="space-y-0.5">
              <PagedTickets list={list} selectedId={selectedTicketId} render={t => (
                <div
                  key={t.id}
                  onClick={() => onSelectTicket(t)}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onSelectTicket(t); } }}
                  className={rowClass(selectedTicketId === t.id)}
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="text-sm line-clamp-2" title={t.title}>{t.title}</span>
                    {(() => {
                      const open = (t.blockedBy ?? []).filter((b) => b.status !== "closed");
                      return open.length > 0 ? (
                        <span className="text-xs text-outline shrink-0" title={open.map((b) => b.title).join(", ")}>waits</span>
                      ) : null;
                    })()}
                  </div>
                  {!activeProjectId && <div className="text-xs text-outline truncate">{projectNames[t.projectId ?? ""]}</div>}
                  {t.activeRun && (
                    <div className="text-xs text-outline truncate">
                      {`${t.activeRun.stage} running${t.activeRun.agent ? ` - ${shownModel(t.activeRun.agent)}` : ""}`}
                    </div>
                  )}
                  {status === "review" && t.sandbox?.lastVerdict === "pass" && (
                    t.sandbox.exists
                      ? <div className="text-xs text-green-400 truncate">Review passed, waiting to be promoted</div>
                      : <div className="text-xs text-outline truncate">Review passed, the sandbox is gone</div>
                  )}
                  {status === "review" && t.sandbox?.exists === false && !t.sandbox.lastVerdict && (
                    <div className="text-xs text-outline truncate">No change to read here</div>
                  )}
                  {status === "review" && t.sandbox?.lastVerdict === "fail" && (
                    <div className="text-xs text-error truncate">Review refused</div>
                  )}
                </div>
              )} />
            </div>
          </div>
        ))}
        {!ticketsError && shownGroups.length === 0 && <div className="text-xs text-on-surface-variant/50">No open tickets</div>}
        <div className="space-y-2">
          <button
            type="button"
            onClick={() => setClosedExpanded(v => !v)}
            className="flex items-center gap-1 w-full"
          >
            <h3 className="text-xs font-semibold text-outline tabular-nums">Closed ({closedTickets.length}{closedTickets.length >= 50 ? "+" : ""})</h3>
            <span className="material-symbols-outlined text-base text-on-surface-variant">{closedExpanded ? "expand_less" : "expand_more"}</span>
          </button>
          {closedExpanded && (
            <div className="space-y-2">
              <input
                aria-label="Filter closed tickets"
                placeholder="Filter by title"
                value={closedFilter}
                onChange={(e) => setClosedFilter(e.target.value)}
                className={`${FIELD} w-full`}
              />
              <PagedTickets list={closedTickets.filter(t => t.title.toLowerCase().includes(closedFilter.toLowerCase()))} resetKey={closedFilter} selectedId={selectedTicketId} render={t => (
                <div
                  key={t.id}
                  onClick={() => onSelectTicket(t)}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onSelectTicket(t); } }}
                  className={rowClass(selectedTicketId === t.id)}
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="text-sm truncate" title={t.title}>{t.title}</span>
                    {(() => {
                      const open = (t.blockedBy ?? []).filter((b) => b.status !== "closed");
                      return open.length > 0 ? (
                        <span className="text-xs text-outline shrink-0" title={open.map((b) => b.title).join(", ")}>waits</span>
                      ) : null;
                    })()}
                  </div>
                </div>
              )} />
              {closedTickets.filter(t => t.title.toLowerCase().includes(closedFilter.toLowerCase())).length === 0 && (
                <div className="text-xs text-on-surface-variant/50 ">None</div>
              )}
            </div>
          )}
        </div>
        {(lessonProposalsCount > 0 || lessonInUseCount > 0) && (
          <div className="pt-2 border-t border-white/5">
            <button
              type="button"
              onClick={onOpenLessons}
              className={`w-full text-left px-3 py-2 rounded-lg text-xs transition-colors duration-150 cursor-pointer tabular-nums ${lessonsSelected ? "bg-surface-container-highest text-on-surface" : "text-on-surface-variant hover:bg-white/5 hover:text-on-surface"}`}
            >
              {lessonProposalsCount > 0
                ? `${lessonProposalsCount} proposed ${lessonProposalsCount === 1 ? "lesson" : "lessons"}`
                : `${lessonInUseCount} ${lessonInUseCount === 1 ? "lesson" : "lessons"} in use`}
            </button>
          </div>
        )}
      </div>
    </div>
  );
});

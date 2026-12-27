import { useState, useEffect, useMemo, useCallback, useRef } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { NotFoundError } from "../api/errors.js";
import { useStreamConnected } from "../lib/events.js";
import { useProject } from "../context/project.js";
import { SpecEditor } from "../components/SpecEditor.js";
import { shownModel } from "../api/chat.js";
import { isEffortError } from "../components/EffortSelect.js";
import {
  type Ticket, type Agent, type Skill, type SandboxStatus, type DoctorStatus, SELECTED_TICKET_KEY,
} from "./forge/types.js";
import { runTrack } from "./forge/runTrack.js";
import { useForgeRun } from "./forge/useForgeRun.js";
import { TicketHeader } from "./forge/TicketHeader.js";
import { TicketListPane } from "./forge/TicketListPane.js";
import { PipelineSettingsPane } from "./forge/PipelineSettingsPane.js";
import { RunStatusPane } from "./forge/RunStatusPane.js";
import { SandboxPane } from "./forge/SandboxPane.js";
import { DiscussionPane } from "./forge/DiscussionPane.js";
import { RunHistoryPane } from "./forge/RunHistoryPane.js";
import { LessonsPane, type ProjectLessons } from "./forge/LessonsPane.js";

export function ForgeScreen() {
  const { activeProjectId, projects } = useProject();
  const projectNames = useMemo(() => Object.fromEntries(projects.map((p) => [p.id, p.name])), [projects]);
  const queryClient = useQueryClient();
  const streamConnected = useStreamConnected();
  const [selectedTicket, setSelectedTicket] = useState<Ticket | null>(null);
  const [showLessons, setShowLessons] = useState(false);
  const [planAgent, setPlanAgent] = useState("auto::");
  const [workAgent, setWorkAgent] = useState("auto::");
  const [reviewAgent, setReviewAgent] = useState("auto::");
  const [selectedActivityFile, setSelectedActivityFile] = useState<string | null>(null);
  const fetchedMissing = useRef<Set<string>>(new Set());
  const shownProject = useRef(activeProjectId);

  const ticketsQ = useQuery({
    queryKey: ["forge", "tickets", activeProjectId],
    // One request: GET /tickets folds sandbox status into review rows, so the
    // old per-review-ticket /sandbox loop (an N+1) is gone.
    queryFn: async () =>
      await api.get(activeProjectId ? `/tickets?projectId=${encodeURIComponent(activeProjectId)}` : "/tickets") as Ticket[],
    refetchInterval: streamConnected ? false : 5000,
  });
  const tickets = ticketsQ.data ?? [];
  const ticketsError = ticketsQ.error ? ((ticketsQ.error as any).message || "Failed to load tickets") : "";

  const closedQ = useQuery({
    queryKey: ["forge", "closed", activeProjectId],
    queryFn: async () =>
      await api.get(`/tickets?status=closed&limit=50${activeProjectId ? `&projectId=${encodeURIComponent(activeProjectId)}` : ""}`) as Ticket[],
    refetchInterval: false,
    staleTime: 30000,
  });
  const closedTickets = Array.isArray(closedQ.data) ? closedQ.data : [];

  const lessonsQ = useQuery({
    queryKey: ["forge", "lessons", activeProjectId],
    queryFn: () =>
      api.get(activeProjectId ? `/forge/lessons/overview?projectId=${encodeURIComponent(activeProjectId)}` : "/forge/lessons/overview") as Promise<ProjectLessons[]>,
  });
  const lessonGroups = Array.isArray(lessonsQ.data) ? lessonsQ.data : [];
  const lessonProposalsCount = lessonGroups.reduce((sum, g) => sum + (Array.isArray(g.proposals) ? g.proposals.length : 0), 0);
  const lessonInUseCount = lessonGroups.reduce((sum, g) => sum + (Array.isArray(g.inUse) ? g.inUse.length : 0), 0);

  const agentsQ = useQuery({ queryKey: ["forge", "agents"], queryFn: () => api.get("/forge/agents") as Promise<Agent[]>, staleTime: Infinity });
  const workDefaultQ = useQuery({
    queryKey: ["settings", "forge.defaultModel.work"],
    queryFn: async () => (await api.get("/settings/forge.defaultModel.work")).value || "",
  });
  const skillsQ = useQuery({ queryKey: ["forge", "skills"], queryFn: () => api.get("/forge/skills") as Promise<Skill[]>, staleTime: Infinity });
  const actorsQ = useQuery({ queryKey: ["actors"], queryFn: () => api.get("/actors") as Promise<any[]>, staleTime: Infinity });
  const doctorQ = useQuery({ queryKey: ["forge", "doctor"], queryFn: () => api.get("/forge/doctor") as Promise<DoctorStatus[]>, staleTime: 60_000 });

  const agents = agentsQ.data ?? [];
  const skills = skillsQ.data ?? [];
  const actors = actorsQ.data ?? [];
  const agentsError = agentsQ.error ? ((agentsQ.error as any).message || "Failed to load agents") : "";
  const doctorStatuses = useMemo(() => {
    const byName: Record<string, DoctorStatus> = {};
    for (const s of Array.isArray(doctorQ.data) ? doctorQ.data : []) byName[s.name] = s;
    return byName;
  }, [doctorQ.data]);

  const sandboxQ = useQuery({
    queryKey: ["forge", "sandbox", selectedTicket?.id],
    queryFn: () => api.get(`/forge/tickets/${selectedTicket!.id}/sandbox`) as Promise<SandboxStatus>,
    enabled: !!selectedTicket,
  });

  const runsQ = useQuery({
    queryKey: ["forge", "runs", selectedTicket?.id],
    queryFn: () => api.get(`/forge/runs?ticketId=${encodeURIComponent(selectedTicket!.id)}`),
    enabled: !!selectedTicket,
  });
  const ticketRuns = useMemo(() => {
    const all = Array.isArray(runsQ.data) ? runsQ.data : [];
    return all.filter((r: any) => r.ticketId === selectedTicket?.id).sort((a: any, b: any) => b.startedAt.localeCompare(a.startedAt));
  }, [runsQ.data, selectedTicket?.id]);

  const recoveryQ = useQuery({
    queryKey: ["forge", "recovery"],
    queryFn: () => api.get("/forge/recovery") as Promise<{ interrupted: { ticketId: string; resumable: boolean; reason: string }[] }>,
    refetchInterval: streamConnected ? false : 5000,
  });
  const recoveryByTicket = useMemo(() => {
    const m = new Map<string, { resumable: boolean; reason: string }>();
    for (const it of recoveryQ.data?.interrupted ?? []) m.set(it.ticketId, it);
    return m;
  }, [recoveryQ.data]);

  const run = useForgeRun(selectedTicket, ticketRuns, runsQ, queryClient, { planAgent, workAgent, reviewAgent });

  const autoPicksQ = useQuery({
    queryKey: ["forge", "auto-picks", selectedTicket?.id],
    queryFn: () => api.get(`/forge/auto-picks?ticketId=${encodeURIComponent(selectedTicket!.id)}`) as Promise<Partial<Record<"plan" | "work" | "review", string>>>,
    enabled: !!selectedTicket,
  });
  const activeRunAgents = run.activeRunId ? ticketRuns.find((r: any) => r.id === run.activeRunId)?.agents : undefined;
  const shownAgents = (a?: Partial<Record<"plan" | "work" | "review", string>>) =>
    a ? { plan: a.plan ? shownModel(a.plan) : undefined, work: a.work ? shownModel(a.work) : undefined, review: a.review ? shownModel(a.review) : undefined } : undefined;
  const clearEffortErr = (setter: (v: string) => void) => (v: string) => {
    if (isEffortError(run.runError)) run.setRunError("");
    setter(v);
  };

  const latestRun = ticketRuns[0];
  const runAgent: string | undefined =
    latestRun && (!run.activeRunId || latestRun.id === run.activeRunId) ? latestRun.agents?.[run.runStage] || undefined : undefined;

  useEffect(() => {
    if (selectedTicket) run.resetForTicket();
  }, [selectedTicket?.id]);

  useEffect(() => {
    if (selectedTicket) localStorage.setItem(SELECTED_TICKET_KEY, selectedTicket.id);
  }, [selectedTicket?.id]);

  // The list is the live source and the selection is one row of it. When the
  // pipeline or an edit bumps that row's version, swap the fresh row in so the
  // status pill, the spec and version-guarded writes stay current.
  useEffect(() => {
    if (!selectedTicket) return;
    const fresh = tickets.find((t) => t.id === selectedTicket.id) ?? closedTickets.find((t) => t.id === selectedTicket.id);
    if (fresh && (fresh.version > selectedTicket.version || fresh.waitingStart !== selectedTicket.waitingStart)) setSelectedTicket(fresh);
  }, [tickets, closedTickets, selectedTicket]);

  // Another project was chosen: its page does not keep the ticket of the old one.
  useEffect(() => {
    if (shownProject.current === activeProjectId) return;
    shownProject.current = activeProjectId;
    if (activeProjectId && selectedTicket && selectedTicket.projectId !== activeProjectId) {
      setSelectedTicket(null);
      localStorage.removeItem(SELECTED_TICKET_KEY);
    }
  }, [activeProjectId, selectedTicket]);

  useEffect(() => {
    if (!ticketsQ.isSuccess || !closedQ.isSuccess) return;
    const inEither = (tid: string) => tickets.some(t => t.id === tid) || closedTickets.some(t => t.id === tid);
    const targetId = selectedTicket?.id ?? localStorage.getItem(SELECTED_TICKET_KEY);
    if (!targetId) return;
    if (inEither(targetId)) {
      if (!selectedTicket) {
        const found = tickets.find(t => t.id === targetId) ?? closedTickets.find(t => t.id === targetId);
        if (found) setSelectedTicket(found);
      }
      return;
    }
    if (fetchedMissing.current.has(targetId)) return;
    fetchedMissing.current.add(targetId);
    api.get(`/tickets/${targetId}`)
      .then((row) => {
        if (row && typeof row === "object" && "id" in row) {
          setSelectedTicket((cur) => ((cur?.id ?? localStorage.getItem(SELECTED_TICKET_KEY)) === targetId ? row as Ticket : cur));
        }
      })
      .catch((e: any) => {
        if (e instanceof NotFoundError || e?.status === 404) {
          setSelectedTicket((cur) => (cur?.id === targetId ? null : cur));
          if (localStorage.getItem(SELECTED_TICKET_KEY) === targetId) {
            localStorage.removeItem(SELECTED_TICKET_KEY);
          }
        }
      });
  }, [ticketsQ.data, ticketsQ.isSuccess, closedQ.data, closedQ.isSuccess, selectedTicket]);

  const handleSelectTicket = useCallback((t: Ticket) => { setShowLessons(false); setSelectedTicket(t); }, []);
  const handleTicketCreated = useCallback((t: Ticket) => { setShowLessons(false); setSelectedTicket(t); }, []);
  const handleOpenLessons = useCallback(() => { setSelectedTicket(null); setShowLessons(true); }, []);
  const handleOpenActivityFile = useCallback((path: string) => setSelectedActivityFile(path), []);
  const handleActivityFileConsumed = useCallback(() => setSelectedActivityFile(null), []);
  const handleResumeRun = useCallback((runId: string) => run.setActiveRunId(runId), [run.setActiveRunId]);

  // One element at one of two places of the same parent: its state survives the move. Once in front it stays there for
  // this ticket, so that "Promoted" is read where the button was pressed.
  const decidedOn = useRef<string | null>(null);
  if (selectedTicket?.status === "review") decidedOn.current = selectedTicket.id;
  const sandboxFirst = !!selectedTicket && decidedOn.current === selectedTicket.id && !run.runActiveForTicket;
  const sandboxPane = selectedTicket && (
    <SandboxPane key={selectedTicket.id}
      selectedTicket={selectedTicket} sandbox={sandboxQ.data ?? null}
      sandboxQError={(sandboxQ.error as any)?.message ?? ""} runStatus={run.runStatus}
      runActiveForTicket={run.runActiveForTicket} isSubmitting={run.isSubmitting} ticketRuns={ticketRuns}
      onRework={run.handleRework} selectedActivityFile={selectedActivityFile}
      onActivityFileConsumed={handleActivityFileConsumed}
      latestRunKey={run.latestRunKey}
    />
  );

  return (
    <div className="absolute inset-0 flex overflow-hidden">
      <TicketListPane
        tickets={tickets} selectedTicketId={selectedTicket?.id ?? null}
        activeProjectId={activeProjectId} agents={agents} agentsLoaded={agentsQ.isSuccess} workDefaultModel={workDefaultQ.data ?? ""}
        planAgent={planAgent} workAgent={workAgent} reviewAgent={reviewAgent}
        onSelectTicket={handleSelectTicket} onTicketCreated={handleTicketCreated} ticketsError={ticketsError}
        closedTickets={closedTickets}
        quietComposer={!!selectedTicket}
        lessonProposalsCount={lessonProposalsCount}
        lessonInUseCount={lessonInUseCount}
        lessonsSelected={showLessons}
        onOpenLessons={handleOpenLessons}
        projectNames={projectNames}
      />

      <div className="flex-1 min-w-0 flex flex-col overflow-y-auto">
        {selectedTicket ? (
          <div className="p-6 space-y-6 max-w-4xl mx-auto w-full">
            <TicketHeader
              selectedTicket={selectedTicket} runActiveForTicket={run.runActiveForTicket} onTicketUpdated={setSelectedTicket}
              track={runTrack({
                ticket: selectedTicket, runStage: run.runStage, runStatus: run.runStatus, lastStage: latestRun?.stage,
                verdict: sandboxQ.data?.lastVerdict, sandboxExists: sandboxQ.data?.exists,
                folderMissing: !!projects.find((p) => p.id === selectedTicket.projectId)?.folderMissing,
                resumable: run.interruptedRun || !!recoveryByTicket.get(selectedTicket.id)?.resumable,
              })}
              agents={shownAgents(activeRunAgents ?? latestRun?.agents)} durations={run.runStatus === "running" ? undefined : latestRun?.stageDurationsMs}
            />
            {sandboxFirst && sandboxPane}
            <RunStatusPane
              activeRunId={run.activeRunId} runChunks={run.runChunks} runOutput={run.runOutput} runStage={run.runStage} runAgent={runAgent}
              runStatus={run.runStatus} runError={run.runError} outputUnavailable={run.outputUnavailable}
              showDetails={run.showDetails} setShowDetails={run.setShowDetails} runStartedAt={run.runStartedAt}
              nowMs={run.nowMs} sandboxActivity={run.sandboxActivity} rejectionReason={ticketRuns[0]?.rejectionReason}
              failureReason={ticketRuns[0]?.failureReason}
              onOpenActivityFile={handleOpenActivityFile}
            />
            {agentsError && <div className="text-error text-sm">{agentsError}</div>}

            <SpecEditor
              ticket={selectedTicket} 
              onSave={(t) => { setSelectedTicket(t); queryClient.invalidateQueries({ queryKey: ["forge", "tickets"] }); }}
            />

            <PipelineSettingsPane
              agentsLoaded={agentsQ.isSuccess}
              agents={agents} skills={skills} doctorStatuses={doctorStatuses} tickets={tickets}
              recovery={selectedTicket ? recoveryByTicket.get(selectedTicket.id) : undefined}
              planAgent={planAgent} setPlanAgent={clearEffortErr(setPlanAgent)} workAgent={workAgent} setWorkAgent={clearEffortErr(setWorkAgent)}
              reviewAgent={reviewAgent} setReviewAgent={clearEffortErr(setReviewAgent)} extraPrompt={run.extraPrompt}
              onExtraPromptChange={run.setExtraPrompt} activeRunId={run.activeRunId} isSubmitting={run.isSubmitting}
              interruptedRun={run.interruptedRun} runStage={run.runStage} runStatus={run.runStatus} runError={run.runError}
              effortError={isEffortError(run.runError) ? run.runError : undefined}
              onRun={run.handleRun} onRunAnyway={run.handleRunAnyway} onTakeBack={run.handleTakeBack} waitingFor={run.waitingFor} onStop={run.handleStop} onResume={run.handleResume}
              autoPicks={autoPicksQ.data} runAgents={activeRunAgents}
              runMain={sandboxQ.data?.lastVerdict !== "pass" || sandboxQ.data?.exists === false}
            />

            {!sandboxFirst && sandboxPane}

            <DiscussionPane selectedTicket={selectedTicket} actors={actors} onTicketUpdated={setSelectedTicket} />
            <RunHistoryPane
              ticketRuns={ticketRuns} recoveryByTicket={recoveryByTicket}
              selectedTicketId={selectedTicket?.id ?? null} onResumeRun={handleResumeRun}
            />
          </div>
        ) : showLessons ? (
          <LessonsPane
            groups={lessonGroups}
            grouped={!activeProjectId}
            isLoading={lessonsQ.isLoading}
            error={lessonsQ.error ? ((lessonsQ.error as any).message || "Failed to load lessons") : ""}
          />
        ) : (
          <div className="flex-1 flex items-center justify-center p-8 text-center text-sm text-outline">Choose a ticket on the left, or describe new work above.</div>
        )}
      </div>
    </div>
  );
}

import { BTN, BTN_MAIN, FIELD } from "../lib/ui.js";
import { statusLabel } from "../lib/status.js";
import { useState, useEffect, useLayoutEffect, useRef } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { projects } from "../api/projects.js";
import { actors } from "../api/actors.js";
import { tickets } from "../api/tickets.js";
import { Avatar } from "../components/Avatar.js";
import { api } from "../lib/api.js";
import { useProject } from "../context/project.js";
import { TICKET_DRAFT_KEY } from "../api/chat.js";
import { WorkOrderComposer, modelOptionsForRole } from "../components/WorkOrderComposer.js";
import { Markdown } from "../components/Markdown.js";
import { exportBrief, sendBriefToNotebookLM } from "../lib/notebooklm.js";
import { ContextMenu, type MenuItemSpec } from "../components/ContextMenu.js";
import { OutputPane } from "../components/OutputPane.js";

const COUNCIL_KEY = "vibeops.activeCouncilId";

export function CreateScreen() {
  const qc = useQueryClient();
  const nav = useNavigate();
  const { activeProjectId } = useProject();
  const [mode, setMode] = useState<"council" | "quick">(() => (sessionStorage.getItem(TICKET_DRAFT_KEY) ? "quick" : "council"));
  const pq = useQuery({ queryKey: ["projects"], queryFn: projects.list });
  const aq = useQuery({ queryKey: ["actors"], queryFn: actors.list });
  const agentsQ = useQuery({
    queryKey: ["forge", "agents"],
    queryFn: () => api.get("/forge/agents") as Promise<{ name: string; roles: string[]; models?: { name: string; efforts?: string[] }[] }[]>,
    staleTime: Infinity,
  });
  const workDefaultQ = useQuery({
    queryKey: ["settings", "forge.defaultModel.work"],
    queryFn: async () => (await api.get("/settings/forge.defaultModel.work")).value || "",
  });
  const [projectId, setProjectId] = useState("");
  const [priority, setPriority] = useState("normal");
  const [assigneeId, setAssigneeId] = useState("");
  const [requiresVerification, setRequiresVerification] = useState(false);

  useEffect(() => {
    if (activeProjectId) setProjectId(activeProjectId);
  }, [activeProjectId]);

  return (
    <div className="w-full max-w-3xl space-y-4 pb-8">
      <h2 className="text-[20px] font-semibold text-on-surface">New ticket</h2>
      <div className="flex gap-6 border-b border-white/10">
        {([["council", "Council"], ["quick", "Quick create"]] as const).map(([id, label]) => (
          <button
            key={id}
            type="button"
            aria-pressed={mode === id}
            onClick={() => setMode(id)}
            className={`h-9 text-sm border-b-2 -mb-px cursor-pointer transition-colors duration-150 ${mode === id ? "border-on-surface text-on-surface" : "border-transparent text-on-surface-variant hover:text-on-surface"}`}
          >
            {label}
          </button>
        ))}
      </div>
      <p className="text-xs text-outline">{mode === "council" ? "Three reviewers judge the idea before it becomes a ticket" : "Write the ticket yourself"}</p>

      {mode === "council" && <CouncilPanel projects={pq.data ?? []} activeProjectId={activeProjectId} nav={nav} />}

      {mode === "quick" && (
        <div className="space-y-4">
          <WorkOrderComposer
            createTicket={({ title, body }) =>
              tickets.create({ projectId, title, body, priority, assigneeId: assigneeId || undefined, requiresVerification })}
            launchPipeline={(t, effort, work) => api.post("/forge/pipeline", {
              ticketId: t.id,
              planAgent: "auto", workAgent: work?.agent ?? "auto", reviewAgent: "auto",
              ...(work?.model ? { workModel: work.model } : {}),
              extraPrompt: "", force: false, effort,
            }) as Promise<{ runId: string | null; waiting?: boolean; waitsFor?: { id: string; title: string }[]; doctorWarnings?: string[] }>}
            onCreated={(t, { pipelineError, reason }) => {
              qc.invalidateQueries({ queryKey: ["tickets"] });
              nav(
                pipelineError
                  ? { to: "/tickets/$id", params: { id: t.id }, state: { runFailed: reason } as never }
                  : { to: "/tickets/$id", params: { id: t.id } },
              );
            }}
            submitDisabled={!projectId}
            modelOptions={modelOptionsForRole(agentsQ.data ?? [], "work")}
            defaultModel={workDefaultQ.data ?? ""}
            inlineControls={
              <>
                <select
                  aria-label="Project"
                  className={`${FIELD} cursor-pointer`}
                  value={projectId}
                  onChange={(e) => setProjectId(e.target.value)}
                  disabled={!!activeProjectId}
                >
                  <option className="bg-surface text-on-surface-variant" value="">Select project</option>
                  {pq.data?.map((p) => <option className="bg-surface" key={p.id} value={p.id}>{p.name}</option>)}
                </select>
                <select
                  aria-label="Priority"
                  className={`${FIELD} cursor-pointer`}
                  value={priority}
                  onChange={(e) => setPriority(e.target.value)}
                >
                  <option className="bg-surface" value="low">Low</option>
                  <option className="bg-surface" value="normal">Normal priority</option>
                  <option className="bg-surface" value="high">High</option>
                </select>
              </>
            }
            moreOptions={
              <details className="text-xs text-on-surface-variant">
                <summary className="cursor-pointer hover:text-on-surface">More options</summary>
                <div className="mt-2 space-y-2">
                  <div className="flex items-center gap-2">
                    <Avatar actorId={assigneeId} size="md" />
                    <select
                      aria-label="Assignee"
                      className={`${FIELD} flex-1 cursor-pointer`}
                      value={assigneeId}
                      onChange={(e) => setAssigneeId(e.target.value)}
                    >
                      <option className="bg-surface" value="">Unassigned</option>
                      {aq.data?.map((a) => <option className="bg-surface" key={a.id} value={a.id}>@{a.name}</option>)}
                    </select>
                  </div>
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input type="checkbox" checked={requiresVerification} onChange={(e) => setRequiresVerification(e.target.checked)} className="w-4 h-4 rounded border-white/10 bg-surface-container-lowest text-primary-fixed-dim focus:ring-primary-fixed-dim focus:ring-1 outline-none" />
                    Require verification to close
                  </label>
                </div>
              </details>
            }
          />
        </div>
      )}
    </div>
  );
}

type Project = { id: string; name: string };
type CouncilStatus = "idle" | "running" | "awaiting-answers" | "decided" | "consumed" | "failed" | "stopped";
type Decision = "GO" | "NO-GO" | "NEEDS-INFO";
type CouncilRow = { id: string; status: CouncilStatus; round: number; startedAt: string; promptPreview: string; resumable?: boolean; resumeReason?: string };
type CouncilDetail = {
  status: CouncilStatus; round?: number; rating?: number; decision?: Decision;
  questions?: string[]; title?: string; spec?: string;
  believer?: string; investor?: string; skeptic?: string; error?: string;
};

const POLL_BACKOFF_MS = [1000, 2000, 5000, 10000];

// Runs step now and every baseMs until it returns true; a throw retries on the backoff ladder.
function startPoll(step: (live: () => boolean) => Promise<boolean>, baseMs: number, onFailing: (f: boolean) => void): () => void {
  let stopped = false;
  let fails = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const live = () => !stopped;
  const run = async () => {
    let delay = baseMs;
    if (document.hidden) { timer = setTimeout(run, delay); return; }
    try {
      const done = await step(live);
      if (stopped) return;
      fails = 0;
      onFailing(false);
      if (done) return;
    } catch {
      if (stopped) return;
      delay = POLL_BACKOFF_MS[Math.min(fails++, POLL_BACKOFF_MS.length - 1)];
      onFailing(true);
    }
    timer = setTimeout(run, delay);
  };
  run();
  return () => { stopped = true; clearTimeout(timer); };
}

function CouncilPanel({ projects, activeProjectId, nav }: { projects: Project[]; activeProjectId: string | null; nav: ReturnType<typeof useNavigate> }) {
  const [ideaPrompt, setIdeaPrompt] = useState("");
  const [councilProjectId, setCouncilProjectId] = useState("");

  useEffect(() => {
    if (activeProjectId) setCouncilProjectId(activeProjectId);
  }, [activeProjectId]);
  const [councilId, setCouncilId] = useState<string | null>(null);
  const [councilStatus, setCouncilStatus] = useState<CouncilStatus>("idle");
  const [rowMenu, setRowMenu] = useState<{ items: MenuItemSpec[]; x: number; y: number; label: string } | null>(null);
  const [councilChunks, setCouncilChunks] = useState<string[]>([]);
  const [councilRating, setCouncilRating] = useState<number | undefined>(undefined);
  const [councilDecision, setCouncilDecision] = useState<Decision | undefined>(undefined);
  const [councilQuestions, setCouncilQuestions] = useState<string[]>([]);
  // Title is shown inside the spec preview; only the setter side effects matter.
  const [, setCouncilTitle] = useState("");
  const [councilSpec, setCouncilSpec] = useState("");
  const [personaTexts, setPersonaTexts] = useState<{ believer?: string; investor?: string; skeptic?: string }>({});
  const [showConsole, setShowConsole] = useState(false);
  const [expanded, setExpanded] = useState<null | "believer" | "investor" | "skeptic" | "spec">(null);
  const [answers, setAnswers] = useState<string[]>([]);
  const [forceCreate, setForceCreate] = useState(false);
  const [requiresVerification, setRequiresVerification] = useState(false);
  const [evaluating, setEvaluating] = useState(false);
  const [submittingAnswers, setSubmittingAnswers] = useState(false);
  const [creatingTicket, setCreatingTicket] = useState(false);
  const [councilError, setCouncilError] = useState("");
  const [councilFailure, setCouncilFailure] = useState("");
  const [resuming, setResuming] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const nextOffsetRef = useRef(0);

  const [councilRound, setCouncilRound] = useState(1);
  const MAX_ACTIVE = 3; // mirrors MAX_ACTIVE in src/council/runs.ts
  const councilListQ = useQuery({
    queryKey: ["council", "list"],
    queryFn: () => api.get("/council") as Promise<CouncilRow[]>,
    refetchInterval: 10_000,
  });
  const rows = Array.isArray(councilListQ.data) ? councilListQ.data : [];
  const refetchList = councilListQ.refetch;
  useEffect(() => { if (councilId) void refetchList(); }, [councilId, councilStatus, refetchList]);
  const activeRows = rows.filter((r) => r.status === "running" || r.status === "awaiting-answers");

  useEffect(() => {
    if (!councilId || councilStatus !== "running") return;
    return startPoll(async (live) => {
      const res = await api.get(`/council/${councilId}/output?after=${nextOffsetRef.current}`) as { chunk: string; next: number; status: string };
      if (!live()) return true;
      if (res.chunk) setCouncilChunks(prev => [...prev, res.chunk]);
      nextOffsetRef.current = res.next;
      return res.status !== "running";
    }, 1000, () => {});
  }, [councilId, councilStatus]);

  useEffect(() => {
    if (!councilId || councilStatus !== "running") return;
    return startPoll(async (live) => {
      const res = await api.get(`/council/${councilId}`) as {
        status: CouncilStatus; round?: number; rating?: number; decision?: Decision;
        questions?: string[]; title?: string; spec?: string;
        believer?: string; investor?: string; skeptic?: string; error?: string;
      };
      if (!live()) return true;
      setCouncilStatus(res.status);
      setCouncilFailure(res.error ?? "");
      if (res.round !== undefined) setCouncilRound(res.round);
      if (res.rating !== undefined) setCouncilRating(res.rating);
      if (res.decision !== undefined) setCouncilDecision(res.decision);
      if (res.questions !== undefined) {
        setCouncilQuestions(res.questions);
        setAnswers(res.questions.map(() => ""));
      }
      if (res.title !== undefined) setCouncilTitle(res.title);
      if (res.spec !== undefined) setCouncilSpec(res.spec);
      setPersonaTexts({ believer: res.believer, investor: res.investor, skeptic: res.skeptic });
      return res.status !== "running";
    }, 2000, setReconnecting);
  }, [councilId, councilStatus]);

  const loadCouncil = async (id: string) => {
    const res = await api.get(`/council/${id}`) as CouncilDetail;
    setCouncilId(id);
    localStorage.setItem(COUNCIL_KEY, id);
    setCouncilStatus(res.status);
    setCouncilFailure(res.error ?? "");
    if (res.round !== undefined) setCouncilRound(res.round);
    if (res.rating !== undefined) setCouncilRating(res.rating);
    if (res.decision !== undefined) setCouncilDecision(res.decision);
    if (res.questions !== undefined) { setCouncilQuestions(res.questions); setAnswers(res.questions.map(() => "")); }
    if (res.title !== undefined) setCouncilTitle(res.title);
    if (res.spec !== undefined) setCouncilSpec(res.spec);
    setPersonaTexts({ believer: res.believer, investor: res.investor, skeptic: res.skeptic });
    nextOffsetRef.current = 0;
  };

  useEffect(() => {
    const saved = localStorage.getItem(COUNCIL_KEY);
    if (!saved) return;
    let cancelled = false;
    (async () => {
      try {
        const res = await api.get(`/council/${saved}`) as CouncilDetail;
        if (cancelled) return;
        if (res.status === "running" || res.status === "awaiting-answers" || res.status === "decided") {
          await loadCouncil(saved);
        } else {
          localStorage.removeItem(COUNCIL_KEY);
        }
      } catch {
        if (!cancelled) localStorage.removeItem(COUNCIL_KEY);
      }
    })();
    return () => { cancelled = true; };
  }, []);

  const handleEvaluate = async () => {
    const prompt = ideaPrompt.trim();
    if (!prompt || !councilProjectId) return;
    if (activeRows.length >= MAX_ACTIVE) {
      const holding = activeRows.map((r) => `"${r.promptPreview}"`).join(", ");
      setCouncilError(`Max ${MAX_ACTIVE} councils active. Finish or answer one first: ${holding}`);
      return;
    }
    setEvaluating(true);
    setCouncilError("");
    try {
      const res = await api.post("/council/evaluate", { prompt, projectId: councilProjectId }) as { councilId: string };
      setCouncilId(res.councilId);
      localStorage.setItem(COUNCIL_KEY, res.councilId);
      setPersonaTexts({});
      setCouncilStatus("running");
      setCouncilChunks([]);
      setCouncilQuestions([]);
      setAnswers([]);
      setCouncilRating(undefined);
      setCouncilDecision(undefined);
      setCouncilSpec("");
      setCouncilTitle("");
      setForceCreate(false);
      nextOffsetRef.current = 0;
    } catch (e: any) {
      setCouncilError(e.message || "Failed to start council");
    } finally {
      setEvaluating(false);
    }
  };

  const handleSubmitAnswers = async () => {
    if (!councilId) return;
    setSubmittingAnswers(true);
    setCouncilError("");
    try {
      await api.post(`/council/${councilId}/answers`, { answers });
      setCouncilStatus("running");
    } catch (e: any) {
      setCouncilError(e.message || "Failed to submit answers");
    } finally {
      setSubmittingAnswers(false);
    }
  };

  const handleCreateTicket = async () => {
    if (!councilId || !councilProjectId) return;
    setCreatingTicket(true);
    setCouncilError("");
    try {
      const body: { projectId: string; force?: boolean; requiresVerification?: boolean } = { projectId: councilProjectId, requiresVerification };
      if (councilDecision !== "GO" && forceCreate) body.force = true;
      const ticket = await api.post(`/council/${councilId}/create-ticket`, body) as { id: string };
      localStorage.removeItem(COUNCIL_KEY);
      nav({ to: "/tickets/$id", params: { id: ticket.id } });
    } catch (e: any) {
      setCouncilError(e.message || "Failed to create ticket");
    } finally {
      setCreatingTicket(false);
    }
  };

  const handleStartOver = () => {
    localStorage.removeItem(COUNCIL_KEY);
    setPersonaTexts({});
    setShowConsole(false);
    setExpanded(null);
    setCouncilId(null);
    setCouncilStatus("idle");
    setCouncilChunks([]);
    setCouncilQuestions([]);
    setAnswers([]);
    setCouncilRating(undefined);
    setCouncilDecision(undefined);
    setCouncilSpec("");
    setCouncilTitle("");
    setForceCreate(false);
    setCouncilError("");
    setCouncilFailure("");
    nextOffsetRef.current = 0;
  };

  const personaGrid = (
    <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
      <PersonaCard name="Believer" text={personaTexts.believer} onExpand={() => setExpanded("believer")} />
      <PersonaCard name="Investor" text={personaTexts.investor} onExpand={() => setExpanded("investor")} />
      <PersonaCard name="Skeptic" text={personaTexts.skeptic} onExpand={() => setExpanded("skeptic")} />
    </div>
  );

  const personaGridLabeled = (
    <div className="space-y-2">
      <div className="text-sm text-on-surface-variant">Round {councilRound} positions</div>
      {personaGrid}
    </div>
  );

  const allPersonasHaveText = !!(personaTexts.believer && personaTexts.investor && personaTexts.skeptic);

  const handleResumeCouncil = async (id: string) => {
    await api.post(`/council/${id}/resume`);
    await loadCouncil(id);
    setCouncilStatus("running");
    localStorage.setItem(COUNCIL_KEY, id);
    councilListQ.refetch();
  };

  const resumeFromView = async () => {
    if (!councilId) return;
    setResuming(true);
    setCouncilError("");
    try {
      await handleResumeCouncil(councilId);
    } catch (e: any) {
      setCouncilError(e.message || "Failed to resume session");
    } finally {
      setResuming(false);
    }
  };

  const handleStopCouncil = async (id: string) => {
    try {
      await api.post(`/council/${id}/stop`);
      if (id === councilId) setCouncilStatus("stopped");
    } catch (e: any) {
      setCouncilError(e.message || "Failed to stop session");
    }
    councilListQ.refetch();
  };

  const handleDeleteCouncil = async (id: string) => {
    await api.del(`/council/${id}`);
    if (id === councilId) handleStartOver();
    councilListQ.refetch();
  };

  const buildCouncilItems = (row: CouncilRow): MenuItemSpec[] => {
    const inFlight = row.status === "running" || row.status === "awaiting-answers";
    const slot1: MenuItemSpec = inFlight
      ? { key: "stop", label: row.status === "awaiting-answers" ? "Dismiss session" : "Stop session",
          danger: true, onSelect: () => handleStopCouncil(row.id) }
      : row.status === "failed"
        ? { key: "resume", label: "Resume session",
            disabled: row.resumable === false,
            disabledReason: row.resumeReason || "session is not resumable",
            onSelect: () => handleResumeCouncil(row.id) }
        : { key: "resume", label: "Resume session", disabled: true,
            disabledReason: "nothing to resume for this session" };
    const retry: MenuItemSpec = {
      key: "retry", label: "Retry (new session)",
      disabled: inFlight, disabledReason: "session in flight",
      confirm: {
        title: "Start a new session?",
        message: "Clears this view and starts fresh from round 1. Existing session records are kept.",
        confirmLabel: "New session",
      },
      onSelect: () => { handleStartOver(); },
    };
    if (inFlight) return [slot1, retry];
    const remove: MenuItemSpec = {
      key: "delete", label: "Delete session", danger: true,
      confirm: {
        title: "Delete this session?",
        message: "Removes the session and its verdict. This cannot be undone.",
        confirmLabel: "Delete",
      },
      onSelect: () => handleDeleteCouncil(row.id),
    };
    return [slot1, retry, remove];
  };

  const openCouncilMenu = (row: CouncilRow, x: number, y: number) =>
    setRowMenu({ items: buildCouncilItems(row), x, y, label: `Actions for session ${row.id.substring(0, 8)}` });

  return (
    <div className="space-y-6">
      <CouncilList rows={rows} activeCount={activeRows.length} max={MAX_ACTIVE} onOpen={loadCouncil} onRowMenu={openCouncilMenu} />
      {councilStatus !== "idle" && (
        <button
          type="button"
          onClick={handleStartOver}
          className={BTN}
        >
          New council
        </button>
      )}
      {councilStatus === "idle" && (
        <div className="space-y-6">
          <div className="space-y-4">

          <div className="space-y-2">
            <label className="text-sm text-on-surface-variant">Idea</label>
            <textarea
              className={`${FIELD} h-auto w-full py-3 max-w-none`}
              aria-label="Idea" placeholder="Describe the idea for the council to evaluate..."
              rows={6}
              value={ideaPrompt}
              onChange={(e) => setIdeaPrompt(e.target.value)}
            />
          </div>
          <div className="space-y-2">
            <label className="text-sm text-on-surface-variant">Project</label>
            <select
              className={`${FIELD} w-full cursor-pointer`}
              aria-label="Council project" value={councilProjectId}
              onChange={(e) => setCouncilProjectId(e.target.value)}
              disabled={!!activeProjectId}
            >
              <option value="">Choose a project</option>
              {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </div>
          </div>
        </div>
      )}
      {councilStatus === "idle" && (
        <div className="sticky bottom-0 z-10 bg-background py-3">
          <button
            type="button"
            onClick={handleEvaluate}
            disabled={evaluating || !ideaPrompt.trim() || !councilProjectId}
            title={!ideaPrompt.trim() ? "Describe the idea first" : !councilProjectId ? "Choose a project first" : undefined}
            className={BTN_MAIN}
          >
            Convene council
          </button>
        </div>
      )}

      {councilId && councilStatus === "running" && (
        <div className="space-y-4">
          {personaGridLabeled}
          {allPersonasHaveText ? (
            <div className="text-xs text-primary-fixed-dim animate-pulse">The chairman is deciding</div>
          ) : (
            <div className="text-xs text-on-surface-variant animate-pulse">The council is at work</div>
          )}
          <ConsoleToggle show={showConsole} onToggle={() => setShowConsole(s => !s)} chunks={councilChunks} />
          <button
            type="button"
            onClick={() => handleStopCouncil(councilId)}
            className={`${BTN} text-error`}
          >
            Stop session
          </button>
        </div>
      )}

      {councilId && councilStatus === "awaiting-answers" && (
        <div className="space-y-4">
          <VerdictCard rating={councilRating} decision={councilDecision} councilId={councilId} />
          <SpecBlock spec={councilSpec} onExpand={() => setExpanded("spec")} />
          {personaGridLabeled}
          <ConsoleToggle show={showConsole} onToggle={() => setShowConsole(s => !s)} chunks={councilChunks} />
          {councilQuestions.map((q, i) => (
            <div key={i} className="space-y-1">
              <label className="text-sm text-on-surface-variant">{q}</label>
              <input
                className={`${FIELD} w-full cursor-pointer`}
                value={answers[i] ?? ""}
                onChange={(e) => setAnswers(prev => { const next = [...prev]; next[i] = e.target.value; return next; })}
              />
            </div>
          ))}
          <button
            type="button"
            onClick={handleSubmitAnswers}
            disabled={submittingAnswers}
            className={BTN_MAIN}
          >
            Submit answers
          </button>
          <button
            type="button"
            onClick={() => handleStopCouncil(councilId)}
            className={`${BTN} text-error`}
          >
            Dismiss session
          </button>
        </div>
      )}

      {councilId && councilStatus === "decided" && (
        <div className="space-y-4">
          <VerdictCard rating={councilRating} decision={councilDecision} councilId={councilId} />
          {personaGridLabeled}
          <SpecBlock spec={councilSpec} onExpand={() => setExpanded("spec")} />
          <ConsoleToggle show={showConsole} onToggle={() => setShowConsole(s => !s)} chunks={councilChunks} />
          {councilDecision !== "GO" && (
            <label className="flex items-center gap-2 text-sm text-on-surface-variant">
              <input type="checkbox" checked={forceCreate} onChange={(e) => setForceCreate(e.target.checked)} />
              Create anyway
            </label>
          )}
          <label className="flex items-center gap-2 text-sm text-on-surface-variant">
            <input type="checkbox" checked={requiresVerification} onChange={(e) => setRequiresVerification(e.target.checked)} />
            Require verification to close
          </label>
          <button
            type="button"
            onClick={handleCreateTicket}
            disabled={creatingTicket || (councilDecision !== "GO" && !forceCreate)}
            className={BTN_MAIN}
          >
            Create ticket
          </button>
        </div>
      )}

      {councilId && councilStatus === "failed" && (
        <div className="space-y-4">
          <div className="text-error text-sm">Council run failed.</div>
          {councilFailure && (
            <pre className="text-error text-xs whitespace-pre-wrap break-words max-h-40 overflow-y-auto">{councilFailure}</pre>
          )}
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={resumeFromView}
              disabled={resuming}
              title={resuming ? "Resuming" : undefined}
              className={BTN_MAIN}
            >
              {resuming ? "Resuming..." : "Resume"}
            </button>
            <button
              type="button"
              onClick={handleStartOver}
              className={BTN}
            >
              Start over
            </button>
          </div>
          {councilError && <div className="text-error text-xs">{councilError}</div>}
        </div>
      )}

      {councilId && councilStatus === "stopped" && (
        <div className="space-y-4">
          <div className="text-on-surface-variant text-sm">Session stopped</div>
          <button
            type="button"
            onClick={handleStartOver}
            className={BTN}
          >
            Start over
          </button>
        </div>
      )}

      {reconnecting && councilStatus === "running" && <div className="text-on-surface-variant text-xs">Reconnecting to the server...</div>}
      {councilError && councilStatus !== "failed" && <div className="text-error text-sm">{councilError}</div>}
      {expanded && (
        <ReadingOverlay
          title={expanded === "spec" ? "Spec" : expanded.charAt(0).toUpperCase() + expanded.slice(1)}
          text={
            expanded === "spec" ? councilSpec
            : expanded === "believer" ? (personaTexts.believer ?? "")
            : expanded === "investor" ? (personaTexts.investor ?? "")
            : (personaTexts.skeptic ?? "")
          }
          onClose={() => setExpanded(null)}
        />
      )}
      {rowMenu && <ContextMenu {...rowMenu} onClose={() => setRowMenu(null)} />}
    </div>
  );
}

function SpecBlock({ spec, onExpand }: { spec: string; onExpand: () => void }) {
  if (!spec) return null;
  return (
    <div className="p-4 max-h-64 overflow-y-auto bg-background/80 border border-white/10 rounded-lg">
      <div className="flex items-center justify-between gap-2 mb-2">
        <div className=" text-xs text-on-surface-variant">Spec</div>
        <button
          type="button"
          aria-label="Expand spec"
          onClick={onExpand}
          className="text-xs text-primary-fixed-dim hover:underline cursor-pointer"
        >
          Expand
        </button>
      </div>
      <Markdown text={spec} className="text-sm text-on-surface space-y-2 leading-relaxed text-left max-w-[72ch]" />
    </div>
  );
}

function CouncilList({ rows, activeCount, max, onOpen, onRowMenu }: {
  rows: CouncilRow[]; activeCount: number; max: number; onOpen: (id: string) => void;
  onRowMenu: (row: CouncilRow, x: number, y: number) => void;
}) {
  const [showAll, setShowAll] = useState(false);
  if (rows.length === 0) return null;
  const isLive = (r: CouncilRow) => r.status === "running" || r.status === "awaiting-answers";
  const hidden = rows.filter((r) => !isLive(r)).slice(3);
  const shown = showAll ? rows : rows.filter((r) => !hidden.includes(r));
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between">
        <div className="text-sm text-on-surface-variant">Sessions</div>
        <div className="text-xs text-on-surface-variant">{activeCount}/{max} active</div>
      </div>
      <ul className="space-y-1">
        {shown.map((r) => {
          const awaiting = r.status === "awaiting-answers";
          const tone = awaiting ? "bg-amber-500/20 text-amber-400" : r.status === "failed" ? "bg-surface-container-highest text-error" : "bg-surface-container-highest text-on-surface-variant";
          return (
            <li key={r.id} className="relative">
              <button
                type="button"
                onClick={() => onOpen(r.id)}
                onContextMenu={(e) => { e.preventDefault(); onRowMenu(r, e.clientX, e.clientY); }}
                className={`w-full text-left flex items-center gap-3 px-3 py-2 pr-9 rounded-sm border cursor-pointer ${awaiting ? "border-amber-500/40 bg-amber-500/10" : "border-white/10 bg-surface-container-lowest"}`}
              >
                <span className={`px-2 py-0.5 rounded-sm text-xs ${tone}`}>{statusLabel(r.status)}</span>
                <span className="text-xs text-on-surface-variant">R{r.round}</span>
                <span className="flex-1 truncate text-sm text-on-surface">{r.promptPreview}</span>
                {awaiting && <span className="text-xs text-amber-400">Answer</span>}
              </button>
              <button
                type="button"
                aria-label={`Actions for session ${r.id.substring(0, 8)}`}
                onClick={(e) => { const b = e.currentTarget.getBoundingClientRect(); onRowMenu(r, b.right, b.bottom); }}
                className="absolute top-1/2 -translate-y-1/2 right-1 px-1 text-on-surface-variant hover:text-on-surface"
              >
                <span className="material-symbols-outlined text-lg">more_vert</span>
              </button>
            </li>
          );
        })}
      </ul>
      {!showAll && hidden.length > 0 && (
        <button type="button" onClick={() => setShowAll(true)} className="text-xs text-primary-fixed-dim hover:underline cursor-pointer">Show all {rows.length}</button>
      )}
    </div>
  );
}

export function VerdictCard({ rating, decision, councilId }: { rating?: number; decision?: Decision; councilId?: string }) {
  const [notice, setNotice] = useState<string | null>(null);
  const [err, setErr] = useState("");
  const handleExport = async () => {
    if (!councilId) return;
    setErr("");
    try {
      await exportBrief("council", councilId);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Export failed");
    }
  };
  const handleSendToNotebookLM = async () => {
    if (!councilId) return;
    setErr("");
    try {
      setNotice(await sendBriefToNotebookLM("council", councilId));
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Failed to send to NotebookLM");
    }
  };

  return (
    <div className="flex flex-col gap-4 p-4 border border-white/10 rounded-sm">
      <div className="flex justify-between items-center w-full">
        <div className="flex items-center gap-4">
          <span className={`px-4 py-2 rounded-sm  text-lg font-semibold  ${
            decision === "GO" ? "bg-green-500/20 text-green-400"
            : decision === "NO-GO" ? "bg-red-500/20 text-red-400"
            : decision === "NEEDS-INFO" ? "bg-amber-500/20 text-amber-400"
            : "bg-surface-container-highest text-on-surface"
          }`}>
            {decision ?? "PENDING"}
          </span>
          <span className="px-3 py-1 bg-primary-fixed-dim/20 text-primary-fixed-dim rounded-sm  text-sm">
            {rating ?? 0}/10
          </span>
        </div>
        {councilId && (
          <div className="flex flex-wrap items-center gap-3">
            {err && <span className="text-error text-xs">{err}</span>}
            <button
              type="button"
              onClick={handleSendToNotebookLM}
              className={BTN}
            >
              Send to NotebookLM
            </button>
            <button
              type="button"
              onClick={handleExport}
              className={BTN}
            >
              Export brief
            </button>
          </div>
        )}
      </div>
      {notice && (
        <div role="status" className="text-xs text-on-surface-variant">{notice}</div>
      )}
    </div>
  );
}

function PersonaCard({ name, text, onExpand }: { name: string; text?: string; onExpand: () => void }) {
  return (
    <div className="p-4 border border-white/10 rounded-sm space-y-2">
      <div className="flex items-center justify-between gap-2">
        <div className=" text-xs text-on-surface-variant">{name}</div>
        {text && (
          <button
            type="button"
            aria-label={`Expand ${name}`}
            onClick={onExpand}
            className="text-xs text-primary-fixed-dim hover:underline cursor-pointer"
          >
            Expand
          </button>
        )}
      </div>
      {text ? (
        <Markdown text={text} className="text-sm text-on-surface space-y-2 leading-relaxed text-left" />
      ) : (
        <div className="text-sm text-on-surface-variant/50 animate-pulse">Thinking</div>
      )}
    </div>
  );
}

function ReadingOverlay({ title, text, onClose }: { title: string; text: string; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  // close() before the element goes gives the focus back.
  useLayoutEffect(() => {
    const d = ref.current!;
    d.showModal();
    return () => d.close();
  }, []);
  return (
    <dialog ref={ref} aria-label={title} onCancel={(e) => { e.preventDefault(); onClose(); }}
      className="fixed inset-0 z-50 m-0 h-full w-full max-h-none max-w-none bg-background/95 text-on-surface overflow-y-auto backdrop:bg-transparent">
      <div className="max-w-[72ch] mx-auto p-8 space-y-4">
        <div className="flex items-center justify-between">
          <div className=" text-sm text-on-surface-variant">{title}</div>
          <button
            type="button"
            aria-label="Collapse"
            onClick={onClose}
            className="text-xs text-on-surface-variant hover:text-on-surface cursor-pointer"
          >
            Collapse
          </button>
        </div>
        <Markdown text={text} className="text-base text-on-surface space-y-3 leading-relaxed text-left" />
      </div>
    </dialog>
  );
}

function ConsoleToggle({ show, onToggle, chunks }: {
  show: boolean; onToggle: () => void; chunks: string[];
}) {
  return (
    <div className="space-y-2">
      <button
        type="button"
        onClick={onToggle}
        className="text-xs text-on-surface-variant hover:text-on-surface cursor-pointer"
      >
        {show ? "Hide console" : "Show console"}
      </button>
      {show && <OutputPane chunks={chunks} />}
    </div>
  );
}

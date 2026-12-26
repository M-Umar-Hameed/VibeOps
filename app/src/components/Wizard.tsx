import { BTN, BTN_MAIN, FIELD } from "../lib/ui.js";
import { AGENT_DOT, agentState } from "../lib/agentState.js";
import { AgentSetupLink } from "./AgentSetupLink.js";
import { useState, useEffect, useRef } from "react";
import { useNavigate } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { projects } from "../api/projects.js";
import { tickets } from "../api/tickets.js";
import { pickFolder, dialogAvailable } from "../lib/native-dialog.js";
import { useProject } from "../context/project.js";

type DoctorStatus = { name: string; binary: string; probe: { ok: boolean; error?: string }; auth?: { known: boolean; connected: boolean | null } };

export function Wizard({ onComplete }: { onComplete: () => void }) {
  const [step, setStep] = useState(1);
  const [canBrowse, setCanBrowse] = useState(false);
  const { setActiveProject, refreshProjects } = useProject();
  const navigate = useNavigate();

  const [name, setName] = useState("");
  const [path, setPath] = useState("");
  const [projectId, setProjectId] = useState("");
  const [createErr, setCreateErr] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);

  const docQ = useQuery({ queryKey: ["doctor"], queryFn: () => api.get("/forge/doctor?fresh=true"), enabled: step === 2 });
  const [bootstrapErr, setBootstrapErr] = useState("");

  const [title, setTitle] = useState("Build my first feature");
  const [body, setBody] = useState("Add a simple hello world endpoint.");
  const [ticketErr, setTicketErr] = useState("");

  const dialogRef = useRef<HTMLDialogElement>(null);
  const agents = ((docQ.data as DoctorStatus[]) || []).filter((s) => s.probe.ok);
  const noAgent = step === 2 && !docQ.isLoading && agents.length === 0;

  useEffect(() => { dialogAvailable().then(setCanBrowse); }, []);
  useEffect(() => { if (!dialogRef.current?.open) dialogRef.current?.showModal(); }, []);

  const handleCreateProject = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreateErr("");
    setIsSubmitting(true);
    try {
      const p = await projects.create({ name, repoPath: path || undefined });
      setProjectId(p.id);
      await refreshProjects();
      setActiveProject(p.id);
      setStep(2);
    } catch (err: any) {
      setCreateErr(err.message || "Failed");
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleBootstrap = async () => {
    setBootstrapErr("");
    setIsSubmitting(true);
    try {
      await api.post("/relay/bootstrap");
      setStep(3);
    } catch (err: any) {
      setBootstrapErr(err.message || "Failed");
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleCreateTicket = async (e: React.FormEvent) => {
    e.preventDefault();
    setTicketErr("");
    setIsSubmitting(true);
    try {
      await tickets.create({ projectId, title, body, priority: "high" });
      onComplete();
      navigate({ to: "/forge" });
    } catch (err: any) {
      setTicketErr(err.message || "Failed");
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    // Preventing keydown too: the browser closes on a second Esc even when cancel was prevented.
    <dialog ref={dialogRef} aria-labelledby="wizard-title" onCancel={(e) => e.preventDefault()}
      onKeyDown={(e) => { if (e.key === "Escape") e.preventDefault(); }}
      className="card rounded-xl m-auto p-8 max-w-lg w-full flex flex-col gap-6 text-on-surface backdrop:bg-black/80">
        <h2 id="wizard-title" className="text-[20px] font-semibold text-on-surface">Welcome to VibeOps</h2>
        {step === 1 && (
          <form onSubmit={handleCreateProject} className="flex flex-col gap-4">
            <p className="text-on-surface-variant">Step 1 of 3: name your first project</p>
            <input required aria-label="Project name" placeholder="Project name" value={name} onChange={e => setName(e.target.value)} className={FIELD} />
            <div className="flex gap-2">
              <input aria-label="Project folder" placeholder="Folder (optional)" value={path} onChange={e => setPath(e.target.value)} className={`${FIELD} flex-1 min-w-0`} />
              {canBrowse && <button type="button" onClick={async () => { setCreateErr(""); try { const dir = await pickFolder(); if (dir) setPath(dir); } catch (e) { setCreateErr(e instanceof Error ? e.message : "Could not open folder picker"); } }} className={BTN}>Browse</button>}
            </div>
            {createErr && <p className="text-error">{createErr}</p>}
            <button type="submit" disabled={!name || isSubmitting} className={BTN_MAIN}>Create project</button>
          </form>
        )}
        {step === 2 && (
          <div className="flex flex-col gap-4">
            <p className="text-on-surface-variant">Step 2 of 3: find the agents on this computer</p>
            {docQ.isLoading ? (
              <div className="text-sm text-on-surface-variant">Looking for agents</div>
            ) : (
              <div className="flex flex-col gap-2">
                {noAgent && <p className="text-sm text-on-surface-variant">No agent found on this computer. Install Claude Code, Codex, Gemini or Antigravity and sign in there. You can do this later: <AgentSetupLink>Settings, AI models</AgentSetupLink>.</p>}
                {!noAgent && ((docQ.data as DoctorStatus[]) || []).map((s: DoctorStatus) => (
                  <div key={s.name} className="flex items-center gap-2">
                    <span className={`w-2 h-2 rounded-full ${AGENT_DOT[agentState(s)]}`}></span>
                    <span className="text-on-surface">{s.name} ({s.binary})</span>
                  </div>
                ))}
              </div>
            )}
            {bootstrapErr && <p className="text-error">{bootstrapErr}</p>}
            <button onClick={handleBootstrap} disabled={isSubmitting || docQ.isLoading} className={BTN_MAIN}>{noAgent ? "Continue without agents" : "Set up agents"}</button>
          </div>
        )}
        {step === 3 && (
          <form onSubmit={handleCreateTicket} className="flex flex-col gap-4">
            <p className="text-on-surface-variant">Step 3 of 3: create your first ticket</p>
            <input required aria-label="Title" placeholder="Title" value={title} onChange={e => setTitle(e.target.value)} className={FIELD} />
            <textarea required aria-label="Description" placeholder="Description" value={body} onChange={e => setBody(e.target.value)} className={`${FIELD} h-auto py-2 min-h-[100px]`} />
            {ticketErr && <p className="text-error">{ticketErr}</p>}
            <button type="submit" disabled={!title || !body || isSubmitting} className={BTN_MAIN}>Start</button>
          </form>
        )}
    </dialog>
  );
}

import { BTN, BTN_MAIN, FIELD } from "../lib/ui.js";
import { AGENT_DOT, agentState } from "../lib/agentState.js";
import { useState, useEffect, useRef } from "react";
import { useNavigate } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { projects } from "../api/projects.js";
import { pickFolder, dialogAvailable } from "../lib/native-dialog.js";
import { useProject } from "../context/project.js";
import { go, openOutside } from "./Markdown.js";

const WAY = "flex items-center justify-between gap-4";

type DoctorStatus = { name: string; binary: string; probe: { ok: boolean; error?: string }; auth?: { known: boolean; connected: boolean | null } };

// Same line as the error line of ConnectionBanner; the address in the text opens in the browser.
export function GitMissingLine({ text }: { text: string }) {
  return (
    <div role="alert" className="px-4 py-2 text-xs text-error bg-surface-container border-b border-white/5">
      {text.split(/(https?:\/\/[^\s,]+)/).map((part, i) => i % 2
        ? <a key={i} href={part} target="_blank" rel="noreferrer noopener" className="underline" onClick={(e) => { e.preventDefault(); void openOutside(part); }}>{part}</a>
        : part)}
    </div>
  );
}

export function Wizard({ onComplete, gitMissing }: { onComplete: () => void; gitMissing?: string | null }) {
  const [step, setStep] = useState(1);
  const [canBrowse, setCanBrowse] = useState(false);
  const { setActiveProject, refreshProjects } = useProject();
  const navigate = useNavigate();

  const [name, setName] = useState("");
  const [path, setPath] = useState("");
  const [createErr, setCreateErr] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);

  const docQ = useQuery({ queryKey: ["doctor"], queryFn: () => api.get("/forge/doctor?fresh=true"), enabled: step === 2 });
  const foundQ = useQuery({ queryKey: ["local", "found"], queryFn: () => api.get("/relay/agents/local/found"), enabled: step === 2 });
  const [bootstrapErr, setBootstrapErr] = useState("");

  const dialogRef = useRef<HTMLDialogElement>(null);
  const agents = ((docQ.data as DoctorStatus[]) || []).filter((s) => s.probe.ok);
  const noAgent = step === 2 && !docQ.isLoading && agents.length === 0;
  const foundServer = (((foundQ.data as { servers?: { program: string; models: unknown[] }[] } | undefined)?.servers) ?? [])
    .find((s) => s.models.length > 0);

  useEffect(() => { dialogAvailable().then(setCanBrowse); }, []);
  useEffect(() => {
    if (!dialogRef.current?.open) dialogRef.current?.showModal();
    // The browser would take the first link or field, and that is the link in the line about Git.
    dialogRef.current?.querySelector("input")?.focus();
  }, []);

  const handleCreateProject = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreateErr("");
    setIsSubmitting(true);
    try {
      const p = await projects.create({ name, repoPath: path || undefined });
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
      onComplete();
      navigate({ to: "/chat" });
    } catch (err: any) {
      setBootstrapErr(err.message || "Failed");
    } finally {
      setIsSubmitting(false);
    }
  };

  const openSettings = (e: React.MouseEvent, card: string) => {
    e.preventDefault();
    onComplete();
    go(`/settings?tab=ai#${card}`);
  };

  return (
    // Preventing keydown too: the browser closes on a second Esc even when cancel was prevented.
    <dialog ref={dialogRef} aria-labelledby="wizard-title" onCancel={(e) => e.preventDefault()}
      onKeyDown={(e) => { if (e.key === "Escape") e.preventDefault(); }}
      className="card rounded-xl m-auto p-8 max-w-lg w-full flex flex-col gap-6 text-on-surface backdrop:bg-black/80">
        <h2 id="wizard-title" className="text-[20px] font-semibold text-on-surface">Welcome to VibeOps</h2>
        {step === 1 && (
          <form onSubmit={handleCreateProject} className="flex flex-col gap-4">
            {gitMissing && <GitMissingLine text={gitMissing} />}
            <p className="text-on-surface-variant">Step 1 of 2: name your first project</p>
            <input required aria-label="Project name" placeholder="Project name" value={name} onChange={e => setName(e.target.value)} className={FIELD} />
            <div className="flex gap-2">
              <input aria-label="Project folder" placeholder="Folder (optional)" value={path} onChange={e => setPath(e.target.value)} className={`${FIELD} flex-1 min-w-0`} />
              {canBrowse && <button type="button" onClick={async () => { setCreateErr(""); try { const dir = await pickFolder(); if (dir) setPath(dir); } catch (e) { setCreateErr(e instanceof Error ? e.message : "Could not open folder picker"); } }} className={BTN}>Browse</button>}
            </div>
            <p className="text-xs text-on-surface-variant">Without a folder the agents have no files to work on.</p>
            {createErr && <p className="text-error">{createErr}</p>}
            <button type="submit" disabled={!name || isSubmitting} title={name ? undefined : "Enter a name first"} className={BTN_MAIN}>Create project</button>
          </form>
        )}
        {step === 2 && (
          <div className="flex flex-col gap-4">
            <p className="text-on-surface-variant">Step 2 of 2: who does the work</p>
            {docQ.isLoading ? (
              <div className="text-sm text-on-surface-variant">Looking for agents</div>
            ) : (
              <div className="flex flex-col gap-2">
                {noAgent ? (
                  <>
                    <div className={WAY}>
                      <p className="text-sm text-on-surface-variant">A program with your own subscription: Claude Code, Codex, Gemini or Antigravity. Install it and sign in there.</p>
                      <button type="button" onClick={() => { docQ.refetch(); }} disabled={docQ.isFetching} className={`${BTN} shrink-0`}>{docQ.isFetching ? "Looking..." : "Look again"}</button>
                    </div>
                    <div className={WAY}>
                      {foundServer ? (
                        <>
                          <p className="text-sm text-on-surface-variant">A model on this computer: {foundServer.program} runs here with {foundServer.models.length} {foundServer.models.length === 1 ? "model" : "models"}.</p>
                          <a href="/settings?tab=ai#local-models" onClick={(e) => openSettings(e, "local-models")} className={`${BTN} shrink-0`}>Use one</a>
                        </>
                      ) : (
                        <>
                          <p className="text-sm text-on-surface-variant">A model on this computer: Ollama, LM Studio or a model file.</p>
                          <a href="/settings?tab=ai#local-models" onClick={(e) => openSettings(e, "local-models")} className={`${BTN} shrink-0`}>Local models</a>
                        </>
                      )}
                    </div>
                    <div className={WAY}>
                      <p className="text-sm text-on-surface-variant">An API key, for example from OpenRouter</p>
                      <a href="/settings?tab=ai#api-keys" onClick={(e) => openSettings(e, "api-keys")} className={`${BTN} shrink-0`}>API keys</a>
                    </div>
                  </>
                ) : ((docQ.data as DoctorStatus[]) || []).map((s: DoctorStatus) => (
                  <div key={s.name} className="flex items-center gap-2">
                    <span className={`w-2 h-2 rounded-full ${AGENT_DOT[agentState(s)]}`}></span>
                    <span className="text-on-surface">{s.name} ({s.binary})</span>
                  </div>
                ))}
              </div>
            )}
            {bootstrapErr && <p className="text-error">{bootstrapErr}</p>}
            <button onClick={handleBootstrap} disabled={isSubmitting || docQ.isLoading} className={noAgent ? BTN : BTN_MAIN}>{noAgent ? "Do this later" : "Open the chat"}</button>
          </div>
        )}
    </dialog>
  );
}

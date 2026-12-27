import { BTN, BTN_MAIN, FIELD } from "../../lib/ui.js";
import { AGENT_DOT, AGENT_WORDS, agentState } from "../../lib/agentState.js";
import { AgentSetupLink } from "../../components/AgentSetupLink.js";
import { statusLabel } from "../../lib/status.js";
import { shownModel, splitEffort } from "../../api/chat.js";
import { EffortSelect, keepEffort } from "../../components/EffortSelect.js";
import { PromptComposer } from "./PromptComposer.js";
import type { Agent, Skill, DoctorStatus, Ticket, ModelOption } from "./types.js";

type PipelineSettingsPaneProps = {
  agents: Agent[];
  skills: Skill[];
  doctorStatuses: Record<string, DoctorStatus>;
  tickets: Ticket[];
  planAgent: string;
  setPlanAgent: (v: string) => void;
  workAgent: string;
  setWorkAgent: (v: string) => void;
  reviewAgent: string;
  setReviewAgent: (v: string) => void;
  extraPrompt: string;
  onExtraPromptChange: (v: string) => void;
  activeRunId: string | null;
  isSubmitting: boolean;
  interruptedRun: boolean;
  runStage: string;
  runStatus: string;
  runError: string;
  effortError?: string;
  onRun: (force?: boolean) => void;
  onRunAnyway?: () => void;
  onTakeBack?: () => void;
  waitingFor?: { id: string; title: string }[];
  onStop: () => void;
  onResume: () => void;
  recovery?: { resumable: boolean; reason: string };
  autoPicks?: Partial<Record<Role, string>>;
  runAgents?: Partial<Record<Role, string>>;
  runMain?: boolean;
  agentsLoaded?: boolean;
};

type Role = "plan" | "work" | "review";

export function PipelineSettingsPane({
  agents,
  skills,
  doctorStatuses,
  tickets,
  planAgent,
  setPlanAgent,
  workAgent,
  setWorkAgent,
  reviewAgent,
  setReviewAgent,
  extraPrompt,
  onExtraPromptChange,
  activeRunId,
  isSubmitting,
  interruptedRun,
  runStage,
  runStatus,
  runError,
  effortError,
  onRun,
  onRunAnyway,
  onTakeBack,
  waitingFor,
  onStop,
  onResume,
  recovery,
  autoPicks,
  runAgents,
  runMain = true,
  agentsLoaded = true,
}: PipelineSettingsPaneProps) {
  // An active run's agents win: the selects do not describe a run already started.
  function pickLine(role: Role, value: string) {
    const text = runAgents?.[role] ? `Running: ${shownModel(runAgents[role]!)}`
      : value === "auto::" && autoPicks?.[role] ? `Auto: ${shownModel(autoPicks[role]!)}` : "";
    return text ? <div data-testid={`pick-${role}`} className="text-xs text-on-surface-variant truncate">{text}</div> : null;
  }

  const planAgents = agents.filter(a => a.roles.includes("plan"));
  const workAgents = agents.filter(a => a.roles.includes("work"));
  const reviewAgents = agents.filter(a => a.roles.includes("review"));

  function dotColor(name: string): string {
    const s = doctorStatuses[name];
    return s ? AGENT_DOT[agentState(s)] : "bg-white/20";
  }

  function dotWords(name: string): string {
    const s = doctorStatuses[name];
    return s ? AGENT_WORDS[agentState(s)] : "Not checked yet";
  }

  function roleOptions(list: Agent[]): ModelOption[] {
    return list.flatMap(a =>
      a.models && a.models.length > 0
        ? a.models.map(m => ({ agent: a.name, model: m.name, label: `${a.name} - ${m.name}`, efforts: m.efforts ?? [] }))
        : [{ agent: a.name, model: "", label: a.name, efforts: [] }]
    );
  }

  function renderRoleSelect(role: Role, heading: string, roleAgents: Agent[], value: string, setValue: (v: string) => void) {
    const opts = roleOptions(roleAgents);
    const bare = splitEffort(value).model ?? value;
    const selected = opts.find(o => `${o.agent}::${o.model}` === bare);
    return (
      <div className="flex flex-col gap-1 min-w-0">
        <label className="text-xs text-on-surface-variant">{heading}</label>
        <select
          aria-label={heading}
          value={bare}
          onChange={e => {
            const next = e.target.value;
            const nextOpt = opts.find(o => `${o.agent}::${o.model}` === next);
            setValue(keepEffort(value, next, nextOpt?.efforts));
          }}
          className={`${FIELD} cursor-pointer`}
        >
          <option value="auto::">Auto (routing strategy)</option>
          {opts.map(o => (
            <option key={`${o.agent}::${o.model}`} value={`${o.agent}::${o.model}`}>{o.label}</option>
          ))}
        </select>
        <EffortSelect label={`${heading.replace(" model", "")} effort`} model={value} levels={selected?.efforts} onChange={setValue}
          error={selected && effortError?.startsWith(`${selected.agent} / ${selected.model} `) ? effortError : undefined} />
        {pickLine(role, bare)}
        <div className="flex flex-wrap gap-2 mt-1">
          {roleAgents.map(a => (
            <span key={a.name} className="inline-flex items-center gap-1 text-xs text-on-surface-variant">
              <span data-testid={`doctor-dot-${a.name}`} title={`${a.name}: ${dotWords(a.name)}`} className={`w-1.5 h-1.5 rounded-full ${dotColor(a.name)}`} />
              {a.name}
            </span>
          ))}
        </div>
      </div>
    );
  }

  // GET /tickets marks every work order with a live run; the runs query only
  // covers the selected ticket, so it cannot show the others.
  const running = tickets.filter((t) => t.activeRun);

  const noAgents = agentsLoaded && agents.length === 0;

  return (
    <div className="@container border-t border-white/10 pt-4 flex flex-col gap-4">
      <h3 className="text-[15px] font-semibold text-on-surface">Pipeline</h3>
      
      {noAgents ? (
        <p className="text-sm text-on-surface-variant">
          No agent is set up yet. <AgentSetupLink />
        </p>
      ) : (
        <div className="grid grid-cols-1 @xl:grid-cols-3 gap-4">
          {renderRoleSelect("plan", "Plan model", planAgents, planAgent, setPlanAgent)}
          {renderRoleSelect("work", "Work model", workAgents, workAgent, setWorkAgent)}
          {renderRoleSelect("review", "Review model", reviewAgents, reviewAgent, setReviewAgent)}
        </div>
      )}

      <PromptComposer
        extraPrompt={extraPrompt}
        onExtraPromptChange={onExtraPromptChange}
        skills={skills}
      />

      {running.length > 0 && (
        <div className="text-sm text-on-surface-variant">
          <div className="flex items-center gap-2 mb-1">
            <span className="w-2 h-2 rounded-full bg-on-surface animate-pulse" />
            <span className="font-semibold text-on-surface">{running.length} run{running.length > 1 ? "s" : ""} in flight</span>
          </div>
          <ul className="text-xs space-y-0.5">
            {running.map((t) => (
              <li key={t.id}>{t.title} <span className="text-on-surface-variant/70">({t.activeRun!.stage})</span></li>
            ))}
          </ul>
          <p className="mt-2 text-xs text-on-surface-variant/70">Note: Concurrent runs multiply token spend and can hit provider rate limits.</p>
        </div>
      )}

      <div className="flex items-center flex-wrap gap-4 gap-y-2 pt-2">
        <button
          onClick={() => onRun()}
          disabled={!!activeRunId || isSubmitting || !planAgent || !workAgent || !reviewAgent || noAgents}
          title={noAgents ? "No agent is set up yet" : undefined}
          className={runMain ? BTN_MAIN : BTN}
        >
          Run pipeline
        </button>
        {runStatus === "error" && (runError.includes("token cap exceeded") || runError.includes("is paused for")) && (
          <button
            onClick={() => onRun(true)}
            disabled={isSubmitting}
            className={BTN}
          >
            Run anyway (force)
          </button>
        )}
        {activeRunId && (
          <button
            onClick={onStop}
            className={`${BTN} text-error`}
          >
            Stop
          </button>
        )}
        {!activeRunId && runStatus !== "running" && (interruptedRun || recovery?.resumable) && (
          <div className="flex items-center gap-3">
            <span className="text-on-surface-variant text-sm">{interruptedRun ? "Run interrupted (app restarted)" : "The last run can be resumed"}</span>
            <button
              type="button"
              onClick={onResume}
              disabled={isSubmitting}
              title={recovery?.reason}
              className={BTN}
            >
              Resume
            </button>
          </div>
        )}
        {runStage && (
          <div className="flex items-center gap-2">
            <span className="text-xs text-on-surface-variant">{statusLabel(runStage)}</span>
            <span className="text-xs text-outline">{statusLabel(runStatus)}</span>
          </div>
        )}
      </div>
      {waitingFor && waitingFor.length > 0 && !activeRunId && (
        <div className="flex flex-wrap items-center gap-3 text-sm text-on-surface-variant">
          <span>Waits for {waitingFor.map((b) => b.title).join(", ")}</span>
          {onRunAnyway && (
            <button type="button" onClick={onRunAnyway} disabled={isSubmitting} className={BTN}>
              Run anyway
            </button>
          )}
          {onTakeBack && (
            <button type="button" onClick={onTakeBack} disabled={isSubmitting} className={BTN}>
              Take back
            </button>
          )}
        </div>
      )}
      {runError && <div className="text-error text-sm">{runError}</div>}
    </div>
  );
}

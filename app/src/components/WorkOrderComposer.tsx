import { BTN, BTN_MAIN } from "../lib/ui.js";
import { TICKET_DRAFT_KEY, splitEffort } from "../api/chat.js";
import { useState, useEffect, type ReactNode } from "react";
import { EffortSelect, isEffortError, keepEffort } from "./EffortSelect.js";
import { useImageAttachments } from "./useImageAttachments.js";
import { getKnownModelsForAgent } from "../lib/knownModels.js";
import { AgentSetupLink } from "./AgentSetupLink.js";

export type EffortLevel = "quick" | "standard" | "max";
const EFFORT_TIPS: Record<EffortLevel, string> = {
  quick: "Quick: cheapest models, small fixes.",
  standard: "Standard: cost-optimized routing.",
  max: "Max: best models everywhere.",
};

export type ComposerTicket = { id: string };

type Props = {
  createTicket: (draft: { title: string; body: string }) => Promise<ComposerTicket>;
  launchPipeline: (ticket: ComposerTicket, effort: EffortLevel, work?: { agent: string; model?: string }) => Promise<{ doctorWarnings?: string[] } | void>;
  onCreated: (ticket: ComposerTicket, opts: { ran: boolean; pipelineError: boolean; reason?: string }) => void | Promise<void>;
  submitDisabled?: boolean;
  noAgent?: boolean; // no agent with a role: Run it is off, Save as draft still works
  inlineControls?: ReactNode;
  moreOptions?: ReactNode;
  quiet?: boolean; // another button on the same screen is the main one
  modelOptions?: { value: string; label: string; efforts?: string[] }[];
  defaultModel?: string;
};

export function WorkOrderComposer({ createTicket, launchPipeline, onCreated, submitDisabled, noAgent, inlineControls, moreOptions, modelOptions, defaultModel, quiet }: Props) {
  const [text, setText] = useState(() => sessionStorage.getItem(TICKET_DRAFT_KEY) ?? "");
  useEffect(() => sessionStorage.removeItem(TICKET_DRAFT_KEY), []);
  const [error, setError] = useState("");
  const [warnings, setWarnings] = useState<string[]>([]);
  const [creating, setCreating] = useState(false);
  const [effort, setEffort] = useState<EffortLevel>("standard");
  const [model, setModel] = useState(defaultModel ?? "");
  useEffect(() => { setModel(defaultModel ?? ""); }, [defaultModel]);
  const { attachments, attachError, fileInputRef, uploadFiles, removeAttachment, clear, markdown } = useImageAttachments();

  const create = async (): Promise<ComposerTicket | null> => {
    const trimmed = text.trim();
    if (!trimmed) return null;
    setError("");
    try {
      const [title, ...rest] = trimmed.split("\n");
      const briefBody = rest.join("\n");
      const attachMd = markdown();
      const body = attachMd ? (briefBody ? `${briefBody}\n\n${attachMd}` : attachMd) : briefBody;
      const t = await createTicket({ title: title.slice(0, 200), body });
      setText("");
      clear();
      return t;
    } catch (e: any) {
      setError(e.message || "Failed to create task");
      return null;
    }
  };

  const saveDraft = async () => {
    setCreating(true);
    try {
      const t = await create();
      if (t) await onCreated(t, { ran: false, pipelineError: false });
    } finally {
      setCreating(false);
    }
  };

  const runIt = async () => {
    setCreating(true);
    setWarnings([]);
    try {
      const t = await create();
      if (!t) return;
      let pipelineError = false;
      let reason: string | undefined;
      try {
        const res = await launchPipeline(t, effort, model ? splitPair(model) : undefined);
        if (res && res.doctorWarnings?.length) setWarnings(res.doctorWarnings);
      } catch (e: any) {
        const msg: string = e.message || "Pipeline start failed";
        reason = msg;
        setError(msg);
        pipelineError = true;
      }
      await onCreated(t, { ran: true, pipelineError, reason });
    } finally {
      setCreating(false);
    }
  };

  const bareModel = splitEffort(model).model ?? model;
  const selectedOpt = modelOptions?.find(o => o.value === bareModel);
  const effortErr = isEffortError(error) ? error : undefined;
  const hasModels = !!(modelOptions && modelOptions.length > 0);

  return (
    <div className="space-y-2">
      <textarea
        className="w-full bg-surface-container/50 border border-white/10 rounded-lg px-3 py-2 text-sm text-on-surface outline-none focus-visible:ring-1 focus-visible:ring-primary-fixed-dim min-h-[96px] resize-y"
        aria-label="Ticket description"
        placeholder="Describe the work. First line becomes the title."
        value={text}
        onChange={e => setText(e.target.value)}
        onPaste={e => {
          const imgs = Array.from(e.clipboardData.files).filter(f => f.type.startsWith("image/"));
          if (imgs.length) { e.preventDefault(); uploadFiles(imgs); }
        }}
      />
      {noAgent && <p className="text-xs text-on-surface-variant">No agent is set up yet. <AgentSetupLink /></p>}
      <div className="flex items-center flex-wrap gap-2">
        <div className="flex items-center gap-1" role="group" aria-label="Models">
          <span className="text-xs text-outline">Models</span>
          {(["quick", "standard", "max"] as const).map(lvl => (
            <button
              key={lvl}
              onClick={() => setEffort(lvl)}
              aria-pressed={effort === lvl}
              title={EFFORT_TIPS[lvl]}
              className={`px-3 py-1 rounded-lg text-xs capitalize cursor-pointer border transition-colors ${effort === lvl ? "bg-surface-container-highest text-on-surface border-white/20" : "border-white/10 text-on-surface-variant hover:bg-white/5"}`}
            >
              {lvl}
            </button>
          ))}
        </div>
        {hasModels && (
          <>
            <select
              aria-label="Model"
              value={bareModel}
              onChange={e => {
                const next = e.target.value;
                const nextOpt = modelOptions!.find(o => o.value === next);
                setModel(next ? keepEffort(model, next, nextOpt?.efforts) : "");
                if (effortErr) setError("");
              }}
              title="Model for the work role; plan and review use their defaults"
              className="bg-surface-container-lowest border border-white/10 rounded-lg px-2 py-1 text-xs text-on-surface outline-none focus-visible:ring-1 focus-visible:ring-primary-fixed-dim cursor-pointer"
            >
              <option value="">Work model: auto</option>
              {modelOptions!.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
            <EffortSelect
              model={model}
              levels={selectedOpt?.efforts}
              onChange={v => {
                setModel(v);
                if (effortErr) setError("");
              }}
              error={effortErr}
            />
          </>
        )}
        {inlineControls}
      </div>
      <div className="flex items-center gap-2">
        <button
          onClick={runIt}
          disabled={creating || submitDisabled || noAgent || !text.trim()}
          title={text.trim() ? undefined : "Describe the work first"}
          className={`${quiet ? BTN : BTN_MAIN} flex-1`}
        >
          Run it
        </button>
        <button
          onClick={() => fileInputRef.current?.click()}
          title="Attach image"
          className={BTN}
        >
          Attach
        </button>
      </div>
      <button
        onClick={saveDraft}
        disabled={creating || submitDisabled || !text.trim()}
        title={text.trim() ? undefined : "Describe the work first"}
        className="w-full px-3 py-1 text-on-surface-variant/70 hover:text-on-surface text-xs cursor-pointer disabled:opacity-50"
      >
        Save as draft
      </button>
      {moreOptions}
      <input
        ref={fileInputRef}
        type="file"
        aria-label="Attach images" accept="image/png,image/jpeg,image/gif,image/webp"
        multiple
        className="hidden"
        onChange={e => { uploadFiles(Array.from(e.target.files ?? [])); e.target.value = ""; }}
      />
      {attachments.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {attachments.map(a => (
            <div key={a.id} className="relative">
              <img src={a.previewUrl} alt={a.name} className="w-12 h-12 object-cover rounded-lg border border-white/10" />
              <button
                onClick={() => removeAttachment(a.id)}
                className="absolute -top-1 -right-1 w-4 h-4 rounded-full bg-error text-white text-xs leading-none flex items-center justify-center cursor-pointer"
                aria-label={`Remove ${a.name}`}
              ><span aria-hidden="true" className="material-symbols-outlined text-[12px]">close</span></button>
            </div>
          ))}
        </div>
      )}
      {warnings.length > 0 && (
        <div className="flex items-start justify-between gap-2 text-amber-400 text-xs border border-amber-500/30 bg-amber-500/10 rounded p-2">
          <span>{warnings.join("; ")}</span>
          <button onClick={() => setWarnings([])} aria-label="Dismiss warnings" className="cursor-pointer shrink-0"><span aria-hidden="true" className="material-symbols-outlined text-[16px]">close</span></button>
        </div>
      )}
      {attachError && <div className="text-error text-xs">{attachError}</div>}
      {error && (!effortErr || !hasModels) && <div className="text-error text-xs">{error}</div>}
    </div>
  );
}

export function modelOptionsForRole(
  agents: { name: string; roles: string[]; models?: { name: string; efforts?: string[] }[] }[],
  role: string,
): { value: string; label: string; efforts: string[] }[] {
  return agents.filter(a => a.roles.includes(role)).flatMap(a => {
    const list = a.models?.length
      ? a.models
      : getKnownModelsForAgent(a.name).map(k => ({ name: k.id || k.name, efforts: [] as string[] }));
    return list.length
      ? list.map(m => ({ value: `${a.name}:${m.name}`, label: `${a.name} / ${m.name}`, efforts: m.efforts ?? [] }))
      : [{ value: a.name, label: a.name, efforts: [] }];
  });
}

// ponytail: split on the first ":" — agent/model names carry no colons today.
export function splitPair(value: string): { agent: string; model?: string } {
  const i = value.indexOf(":");
  return i === -1 ? { agent: value } : { agent: value.slice(0, i), model: value.slice(i + 1) || undefined };
}

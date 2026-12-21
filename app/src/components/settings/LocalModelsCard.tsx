import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../../lib/api.js";

type AgentModel = { name: string; tier: string; quality: number };
type AgentConfig = {
  name: string;
  roles: string[];
  models: AgentModel[];
  type?: "cli" | "sdk" | "http";
  local?: boolean;
  baseUrl?: string;
};

type CheckStep = { name: string; ok: boolean; detail: string; ms: number };
type LocalCheckResult = { ok: boolean; at: string; steps: CheckStep[] };

const STEP_LABELS: Record<string, string> = {
  server: "server",
  speed: "speed",
  tools: "tool call",
  task: "edit task",
};

const btnClass =
  "px-2 py-1 text-xs rounded border border-white/10 hover:border-white/20 text-on-surface disabled:opacity-50 disabled:cursor-not-allowed inline-flex items-center gap-1";
const inputClass =
  "bg-surface-container-highest border border-white/10 rounded px-2 py-1 text-sm text-on-surface focus:outline-none focus:border-primary focus-visible:ring-1 focus-visible:ring-primary-fixed-dim";

function parseCheckResult(raw: unknown): LocalCheckResult | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.steps)) return null;
    return parsed as LocalCheckResult;
  } catch {
    return null;
  }
}

function StatusPill({ ok }: { ok: boolean }) {
  return (
    <span
      className={`text-[10px] font-code-label uppercase px-1.5 rounded ${
        ok ? "bg-green-500/20 text-green-400" : "bg-red-500/20 text-red-400"
      }`}
    >
      {ok ? "pass" : "fail"}
    </span>
  );
}

export function LocalModelsCard() {
  const queryClient = useQueryClient();
  const [name, setName] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [model, setModel] = useState("");
  const [contextTokens, setContextTokens] = useState("");

  const { data: agents, error } = useQuery({
    queryKey: ["forge", "agents"],
    queryFn: async () => {
      const res = await api.get("/forge/agents");
      return (Array.isArray(res) ? res : []) as AgentConfig[];
    },
  });

  const checkMutation = useMutation({
    mutationFn: (laneName: string) =>
      api.post("/relay/agents/local/" + encodeURIComponent(laneName) + "/check"),
    onSettled: (_data, _err, laneName) => {
      queryClient.invalidateQueries({ queryKey: ["forge", "localCheck", laneName] });
    },
  });

  const createMutation = useMutation({
    mutationFn: (payload: { name: string; baseUrl: string; model: string; contextTokens?: number }) =>
      api.post("/relay/agents/local", payload),
    onSuccess: (_data, vars) => {
      queryClient.invalidateQueries({ queryKey: ["forge", "agents"] });
      setName("");
      setBaseUrl("");
      setModel("");
      setContextTokens("");
      checkMutation.mutate(vars.name);
    },
  });

  const trimmedName = name.trim();
  const trimmedUrl = baseUrl.trim();
  const trimmedModel = model.trim();
  const trimmedCtx = contextTokens.trim();
  const canSubmit = Boolean(trimmedName && trimmedUrl && trimmedModel) && !createMutation.isPending;

  const submitDisabledTitle = createMutation.isPending
    ? "Adding lane"
    : !trimmedName || !trimmedUrl || !trimmedModel
      ? "Enter lane name, server URL, and model name"
      : undefined;

  const handleSubmit = () => {
    if (!canSubmit) return;
    createMutation.mutate({
      name: trimmedName,
      baseUrl: trimmedUrl,
      model: trimmedModel,
      ...(trimmedCtx ? { contextTokens: Number(trimmedCtx) } : {}),
    });
  };

  const localLanes = (agents ?? []).filter((a) => a.local === true);
  const checking = checkMutation.isPending ? checkMutation.variables : null;

  return (
    <div className="glass-card rounded-xl border border-white/10 p-6 flex flex-col gap-4">
      <div>
        <h3 className="font-headline-sm text-on-surface font-bold flex items-center gap-2">
          <span className="material-symbols-outlined text-primary text-xl">memory</span>
          Local models
        </h3>
        <p className="text-xs text-on-surface-variant mt-1">
          Configure local OpenAI-compatible model servers for the work stage.
        </p>
      </div>

      <div className="p-3 rounded border border-white/5 space-y-3">
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          <div className="flex flex-col gap-1">
            <label htmlFor="local-lane-name" className="font-code-label text-code-label uppercase tracking-widest text-on-surface-variant">
              Lane name
            </label>
            <input
              id="local-lane-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="local-qwen"
              className={`${inputClass} font-code-sm`}
            />
          </div>
          <div className="flex flex-col gap-1">
            <label htmlFor="local-lane-url" className="font-code-label text-code-label uppercase tracking-widest text-on-surface-variant">
              Server URL
            </label>
            <input
              id="local-lane-url"
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
              placeholder="http://127.0.0.1:8080/v1"
              className={`${inputClass} font-code-sm`}
            />
          </div>
          <div className="flex flex-col gap-1">
            <label htmlFor="local-lane-model" className="font-code-label text-code-label uppercase tracking-widest text-on-surface-variant">
              Model name
            </label>
            <input
              id="local-lane-model"
              value={model}
              onChange={(e) => setModel(e.target.value)}
              placeholder="qwen2.5-coder"
              className={`${inputClass} font-code-sm`}
            />
          </div>
          <div className="flex flex-col gap-1">
            <label htmlFor="local-lane-ctx" className="font-code-label text-code-label uppercase tracking-widest text-on-surface-variant">
              Context size (optional)
            </label>
            <input
              id="local-lane-ctx"
              type="number"
              min={1}
              value={contextTokens}
              onChange={(e) => setContextTokens(e.target.value)}
              placeholder="65536"
              className={`${inputClass} font-code-sm`}
            />
          </div>
        </div>
        <div className="flex items-center gap-3 flex-wrap">
          <button
            type="button"
            onClick={handleSubmit}
            disabled={!canSubmit}
            title={submitDisabledTitle}
            className="px-3 py-1.5 text-xs rounded bg-primary-fixed-dim text-on-primary-fixed font-bold disabled:opacity-50 disabled:cursor-not-allowed"
          >
            Add and check
          </button>
          {createMutation.error && (
            <span className="text-error text-xs">{(createMutation.error as Error).message}</span>
          )}
        </div>
      </div>

      {error && <div className="text-error text-xs">{(error as Error).message}</div>}

      <div className="space-y-2">
        {localLanes.length === 0 && !error && (
          <div className="text-sm text-on-surface-variant italic">None</div>
        )}
        {localLanes.map((lane) => (
          <LaneRow
            key={lane.name}
            lane={lane}
            checking={checking}
            onCheck={() => checkMutation.mutate(lane.name)}
            checkError={
              !checkMutation.isPending && checkMutation.variables === lane.name && checkMutation.error
                ? (checkMutation.error as Error).message
                : null
            }
          />
        ))}
      </div>
    </div>
  );
}

function LaneRow({
  lane,
  checking,
  onCheck,
  checkError,
}: {
  lane: AgentConfig;
  checking: string | null;
  onCheck: () => void;
  checkError: string | null;
}) {
  const queryClient = useQueryClient();
  const [confirming, setConfirming] = useState(false);

  const checkQuery = useQuery({
    queryKey: ["forge", "localCheck", lane.name],
    queryFn: () => api.get("/settings/forge.localCheck." + lane.name),
  });

  const removeMutation = useMutation({
    mutationFn: () => api.del("/relay/agents/local/" + encodeURIComponent(lane.name)),
    onSuccess: () => {
      setConfirming(false);
      queryClient.invalidateQueries({ queryKey: ["forge", "agents"] });
    },
  });

  const isChecking = checking === lane.name;
  const checkDisabled = checking !== null;
  const checkTitle = isChecking
    ? "Check is running"
    : checking !== null
      ? "Another check is running"
      : undefined;

  const checkResult = parseCheckResult(checkQuery.data?.value);
  const modelName = lane.models[0]?.name ?? "";

  return (
    <div className="p-3 rounded border border-white/5 space-y-2">
      <div className="flex items-center gap-2 flex-wrap">
        <span className="font-code-sm text-sm font-bold text-on-surface">{lane.name}</span>
        {modelName && <span className="text-xs text-on-surface-variant">{modelName}</span>}
        {lane.baseUrl && (
          <span className="font-code-sm text-xs text-on-surface-variant">{lane.baseUrl}</span>
        )}
        <div className="ml-auto flex items-center gap-2">
          <button
            type="button"
            aria-label={"Check again " + lane.name}
            onClick={onCheck}
            disabled={checkDisabled}
            title={checkTitle}
            className={btnClass}
          >
            {isChecking && (
              <span className="material-symbols-outlined text-[14px] animate-spin">
                progress_activity
              </span>
            )}
            Check again
          </button>
          {!confirming ? (
            <button
              type="button"
              aria-label={"Remove " + lane.name}
              onClick={() => setConfirming(true)}
              className={btnClass}
            >
              Remove
            </button>
          ) : (
            <>
              <button
                type="button"
                onClick={() => removeMutation.mutate()}
                disabled={removeMutation.isPending}
                title={removeMutation.isPending ? "Removing lane" : undefined}
                className={btnClass}
              >
                Confirm remove
              </button>
              <button
                type="button"
                onClick={() => setConfirming(false)}
                disabled={removeMutation.isPending}
                title={removeMutation.isPending ? "Removing lane" : undefined}
                className={btnClass}
              >
                Cancel
              </button>
            </>
          )}
        </div>
      </div>

      {isChecking && (
        <div className="text-xs text-on-surface-variant">
          Checking server, speed, tool call and an edit task. The speed and edit steps can take several minutes.
        </div>
      )}

      {checkError && <div className="text-error text-xs">{checkError}</div>}
      {removeMutation.error && (
        <div className="text-error text-xs">{(removeMutation.error as Error).message}</div>
      )}

      {checkResult ? (
        <div className="space-y-1">
          <div className="flex items-center gap-2 text-xs text-on-surface-variant">
            <StatusPill ok={checkResult.ok} />
            <span className="font-code-sm">{new Date(checkResult.at).toLocaleString()}</span>
          </div>
          {checkResult.steps.map((step) => (
            <div key={step.name} className="flex items-center gap-2 text-xs text-on-surface-variant">
              <span>{STEP_LABELS[step.name] ?? step.name}</span>
              <StatusPill ok={step.ok} />
              <span className="text-on-surface">{step.detail}</span>
              <span className="font-code-sm">{step.ms} ms</span>
            </div>
          ))}
        </div>
      ) : (
        <div className="text-xs text-on-surface-variant italic">Not checked yet</div>
      )}
    </div>
  );
}

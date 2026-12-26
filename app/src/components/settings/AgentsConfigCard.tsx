import { BTN, FIELD } from "../../lib/ui.js";
import { useState, useEffect } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../../lib/api.js";
import { splitEffort } from "../../api/chat.js";
import { EffortSelect, keepEffort } from "../EffortSelect.js";
import { modelOptionsForRole } from "../WorkOrderComposer.js";
import { getKnownModelsForAgent } from "../../lib/knownModels.js";

type AgentModel = { name: string; tier: string; quality: number; efforts?: string[] };
type AgentConfig = { name: string; roles: string[]; models: AgentModel[]; type?: "cli" | "sdk" | "http" };

export function AgentsConfigCard() {
  const queryClient = useQueryClient();
  const [repairError, setRepairError] = useState("");

  const { data: agents, isFetching, error } = useQuery({
    queryKey: ["forge", "agents"],
    // Guard non-array responses (error bodies) - .map on them crashes the tab.
    queryFn: async () => {
      const res = await api.get("/forge/agents");
      return (Array.isArray(res) ? res : []) as AgentConfig[];
    },
  });

  return (
    <div className="card rounded-xl p-6 flex flex-col gap-4">
      <div>
        <h3 className="text-[15px] font-semibold text-on-surface">Agents</h3>
        <p className="text-xs text-on-surface-variant mt-1">
          Roles and models of each agent. New agents and their command are added in <code className="font-code-sm">~/.vibeops/relay.json</code>.
        </p>
      </div>

      {error && (
        <div className="border border-error/50 bg-error-container/20 rounded-lg px-4 py-3 text-error text-sm flex flex-col items-start gap-3">
          <span className="break-all">{(error as Error).message}</span>
          <div className="flex flex-wrap items-center gap-2">
            <button
              onClick={async () => {
                setRepairError("");
                try {
                  await api.post("/relay/bootstrap");
                  queryClient.invalidateQueries({ queryKey: ["forge", "agents"] });
                } catch (e: any) {
                  setRepairError(e?.message || "Failed to repair config");
                }
              }}
              className={BTN}
            >
              Repair config
            </button>
            {repairError && <span className="text-error text-xs">{repairError}</span>}
          </div>
        </div>
      )}

      <div className="space-y-4">
        {agents?.map(agent => (
          <AgentEditor key={agent.name} agent={agent} queryClient={queryClient} />
        ))}
        {(!agents || agents.length === 0) && !isFetching && !error && (
          <div className="text-on-surface-variant text-sm">No agents found in ~/.vibeops/relay.json.</div>
        )}
      </div>
      <RoleDefaults agents={agents ?? []} />
    </div>
  );
}

function AgentEditor({ agent, queryClient }: { agent: AgentConfig; queryClient: any }) {
  const chatOnly = agent.type === "http";
  // Phase 1 sdk lanes are work-only. loadRelayConfig rejects anything else on
  // read, so offering plan/review here writes a relay.json that no longer
  // loads and takes every relay route down with it.
  const workOnly = agent.type === "sdk";
  const roleChoices = chatOnly ? ["plan", "review"] : ["plan", "work", "review"];
  const sanitizeRoles = (r: string[]) => {
    if (workOnly) return ["work"];
    return (r || []).filter(choice => roleChoices.includes(choice));
  };
  const [roles, setRoles] = useState(new Set(sanitizeRoles(agent.roles)));
  const [models, setModels] = useState<AgentModel[]>(agent.models ?? []);
  const [isDirty, setIsDirty] = useState(false);

  useEffect(() => {
    setRoles(new Set(sanitizeRoles(agent.roles)));
    setModels(agent.models ?? []);
    setIsDirty(false);
  }, [agent]);

  const patchMutation = useMutation({
    mutationFn: (payload: { roles?: string[]; models?: AgentModel[] }) =>
      api.patch(`/relay/agents/${agent.name}`, payload),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["forge", "agents"] });
      setIsDirty(false);
    },
  });
  const saveError = patchMutation.error ? (patchMutation.error as Error).message : "";

  // Chat-only lanes (e.g. OpenRouter): models here become the picker's choices
  // in chat, not the pipeline's. Fetched once per agent, cached by react-query.
  const catalogQuery = useQuery({
    queryKey: ["relay", "catalog", agent.name],
    queryFn: () => api.get(`/relay/agents/${agent.name}/catalog`),
    enabled: chatOnly,
  });

  const known = getKnownModelsForAgent(agent.name);
  const catalogModels = chatOnly
    ? (catalogQuery.data?.models ?? [])
    : known.map(k => ({ id: k.id, name: k.name, tier: k.tier, quality: k.quality }));

  const modelLabel = (c: any) => (c.name && c.name !== c.id ? `${c.name} (${c.id})` : (c.id || c.name));

  const toggleRole = (r: string) => {
    const next = new Set(roles);
    if (next.has(r)) next.delete(r); else next.add(r);
    setRoles(next);
    setIsDirty(true);
  };

  const handleModelNameChange = (idx: number, val: string) => {
    const next = [...models];
    const match = catalogModels.find((m: any) => (m.id || m.name) === val || m.name === val);
    if (match && match.tier && match.quality) {
      next[idx] = { ...next[idx], name: val, tier: match.tier, quality: match.quality };
    } else {
      next[idx] = { ...next[idx], name: val };
    }
    setModels(next);
    setIsDirty(true);
  };

  const updateModel = (idx: number, field: keyof AgentModel, value: any) => {
    const next = [...models];
    next[idx] = { ...next[idx], [field]: value };
    setModels(next);
    setIsDirty(true);
  };

  const removeModel = (idx: number) => {
    const next = [...models];
    next.splice(idx, 1);
    setModels(next);
    setIsDirty(true);
  };

  const addRecommendedModels = () => {
    const toAdd = known.slice(0, 4).map(k => ({ name: k.id, tier: k.tier, quality: k.quality }));
    setModels(toAdd);
    setIsDirty(true);
  };

  const handleSave = () => {
    const safeRoles = workOnly ? ["work"] : Array.from(roles);
    patchMutation.mutate({ roles: safeRoles, models });
  };

  return (
    <div className="flex flex-col border border-white/10 rounded-lg p-4">
      <div className="sticky top-0 z-10 bg-surface-container flex items-center justify-between mb-4 -mt-4 pt-4 pb-2">
        <h4 className="text-sm font-semibold text-on-surface">{agent.name}</h4>
        <button
          onClick={handleSave}
          disabled={!isDirty || patchMutation.isPending || (!chatOnly && roles.size === 0)}
          className={BTN}
        >
          {patchMutation.isPending ? "Saving..." : "Save"}
        </button>
      </div>

      {saveError && (
        <div className="mb-4 text-error font-code-sm text-xs">{saveError}</div>
      )}

      <div className="mb-4">
        {chatOnly && (
          <div className="text-xs text-on-surface-variant mb-2">
            Chat and text-only pipeline stages (plan, review). The work stage needs an execution harness, so it stays off for this lane.
          </div>
        )}
        {workOnly && (
          <div className="text-xs text-on-surface-variant mb-2">
            The SDK lane runs the work stage in-process. Plan and review stay on the CLI lanes.
          </div>
        )}
        <label className="text-xs text-on-surface-variant font-semibold mb-2 block">Roles</label>
        <div className="flex gap-4">
          {roleChoices.map(r => (
            <label
              key={r}
              title={workOnly ? "The SDK lane runs the work stage only" : undefined}
              className={`flex items-center gap-2 text-sm text-on-surface capitalize ${workOnly ? "cursor-not-allowed" : "cursor-pointer"}`}
            >
              <input
                type="checkbox"
                checked={roles.has(r)}
                onChange={() => toggleRole(r)}
                disabled={workOnly}
                title={workOnly ? "The SDK lane runs the work stage only" : undefined}
                className="rounded border-white/20 bg-surface-container-highest disabled:opacity-50 disabled:cursor-not-allowed"
              />
              {r}
            </label>
          ))}
        </div>
        {!chatOnly && roles.size === 0 && (
          <div className="text-xs text-on-surface-variant mt-2">Pick at least one role to save.</div>
        )}
      </div>

      <div>
        <label className="text-xs text-on-surface-variant font-semibold mb-2 block">Models</label>
        {models.length > 0 ? (
          <div className="space-y-2 mb-2">
            {models.map((m, idx) => (
              <div key={idx} className="flex gap-2 items-center">
                <select
                  aria-label={`Model ${idx + 1} for ${agent.name}`}
                  value={m.name}
                  onChange={e => handleModelNameChange(idx, e.target.value)}
                  className={`${FIELD} flex-1 min-w-0`}
                >
                  {!catalogModels.some((c: any) => (c.id || c.name) === m.name) && (
                    <option value={m.name}>{m.name}</option>
                  )}
                  {catalogModels.map((c: any) => (
                    <option key={c.id || c.name} value={c.id || c.name}>{modelLabel(c)}</option>
                  ))}
                </select>
                <select 
                  value={m.tier} 
                  aria-label={`Tier for model ${idx + 1} of ${agent.name}`}
                  onChange={e => updateModel(idx, "tier", e.target.value)}
                  className={FIELD}
                >
                  <option value="free">free</option>
                  <option value="cheap">cheap</option>
                  <option value="expensive">expensive</option>
                </select>
                <select 
                  value={m.quality} 
                  aria-label={`Quality for model ${idx + 1} of ${agent.name}`}
                  onChange={e => updateModel(idx, "quality", parseInt(e.target.value))}
                  className={FIELD}
                >
                  {[1, 2, 3, 4, 5].map(q => <option key={q} value={q}>Q{q}</option>)}
                </select>
                <button
                  type="button"
                  aria-label={`Remove model ${idx + 1} of ${agent.name}`}
                  onClick={() => removeModel(idx)}
                  className="h-9 w-9 shrink-0 flex items-center justify-center rounded-lg text-on-surface-variant hover:bg-white/5 hover:text-on-surface cursor-pointer"
                >
                  <span className="material-symbols-outlined text-[18px]">close</span>
                </button>
              </div>
            ))}
          </div>
        ) : (
          <div className="text-xs text-on-surface-variant mb-2">No models configured.</div>
        )}
        <div className="flex items-center gap-3 flex-wrap">
          {catalogModels.length > 0 && (
            <div className="flex items-center gap-1">
              <select
                aria-label={`Add model from dropdown for ${agent.name}`}
                value=""
                onChange={e => {
                  if (e.target.value) {
                    const match = catalogModels.find((c: any) => (c.id || c.name) === e.target.value);
                    setModels([...models, {
                      name: e.target.value,
                      tier: match?.tier || "cheap",
                      quality: match?.quality || 3,
                    }]);
                    setIsDirty(true);
                  }
                }}
                className={`${FIELD} max-w-full cursor-pointer`}
              >
                <option value="">Add a model</option>
                {catalogModels.map((c: any) => (
                  <option key={c.id || c.name} value={c.id || c.name}>{modelLabel(c)}{c.tier ? ` (${c.tier})` : ""}</option>
                ))}
              </select>
            </div>
          )}
          {!chatOnly && models.length === 0 && known.length > 0 && (
            <button
              onClick={addRecommendedModels}
              className={BTN}
            >
              Add recommended models
            </button>
          )}
        </div>
        {chatOnly && catalogQuery.data?.reason && (
          <div className="text-xs text-on-surface-variant mt-1">{catalogQuery.data.reason}</div>
        )}
      </div>
    </div>
  );
}

function RoleDefaults({ agents }: { agents: AgentConfig[] }) {
  return (
    <div className="border-t border-white/10 pt-4">
      <label className="text-xs text-on-surface-variant font-semibold mb-1 block">Default model per role</label>
      <p className="text-xs text-on-surface-variant mb-3">
        Applied to auto runs unless a run picks quick/max effort or an explicit model. Auto follows the routing strategy.
      </p>
      <div className="space-y-2">
        {(["plan", "work", "review"] as const).map(role => (
          <RoleDefaultSelect key={role} role={role} agents={agents} />
        ))}
      </div>
    </div>
  );
}

function RoleDefaultSelect({ role, agents }: { role: "plan" | "work" | "review"; agents: AgentConfig[] }) {
  const queryClient = useQueryClient();
  const key = `forge.defaultModel.${role}`;
  const { data } = useQuery({
    queryKey: ["settings", key],
    queryFn: async () => (await api.get(`/settings/${key}`)).value || "",
  });
  const save = useMutation({
    mutationFn: (value: string) => api.patch(`/settings/${key}`, { value }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["settings", key] }),
  });
  const options = modelOptionsForRole(agents, role);
  const current = data ?? "";
  const bare = splitEffort(current).model ?? current;
  const selected = options.find(o => o.value === bare);
  return (
    <div className="flex items-start gap-2">
      <span className="text-xs text-on-surface w-16 h-9 flex items-center capitalize">{role}</span>
      <select
        aria-label={`Default model for ${role}`}
        value={bare}
        onChange={e => {
          const next = e.target.value;
          const nextOpt = options.find(o => o.value === next);
          save.mutate(next ? keepEffort(current, next, nextOpt?.efforts) : "");
        }}
        className={`${FIELD} flex-1 min-w-0`}
      >
        <option value="">Auto (routing strategy)</option>
        {options.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
      <EffortSelect
        label={`Effort for ${role}`}
        model={current}
        levels={selected?.efforts}
        onChange={v => save.mutate(v)}
        error={save.error ? (save.error as Error).message : undefined}
      />
    </div>
  );
}

import { BTN, FIELD } from "../../lib/ui.js";
import { useState, useEffect, type FormEvent } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../../lib/api.js";

export interface ProjectBindingsCardProps {
  id: string; // connector slug for callers/keys; not used internally
  projectId: string;
  // e.g. "github"
  title: string;
  subtitle: string;
  bindingKey: string;
  label: string;
  placeholder?: string;
  globalCredentialKey: string;
}

export function ProjectBindingsCard({
  projectId,
  title,
  subtitle,
  bindingKey,
  label,
  placeholder,
  globalCredentialKey,
}: ProjectBindingsCardProps) {
  const queryClient = useQueryClient();
  const [value, setValue] = useState("");
  const [isEditing, setIsEditing] = useState(false);
  const [syncMsg, setSyncMsg] = useState<string | null>(null);

  const { data: projectSettings } = useQuery({
    queryKey: ["projects", projectId, "settings"],
    queryFn: async () => {
      return await api.get(`/projects/${projectId}/settings`);
    },
  });

  const { data: globalSetting } = useQuery({
    queryKey: ["settings", globalCredentialKey],
    queryFn: async () => {
      return await api.get(`/settings/${globalCredentialKey}`);
    },
  });

  useEffect(() => {
    if (projectSettings && !isEditing) {
      setValue(projectSettings[bindingKey] || "");
    }
  }, [projectSettings, isEditing, bindingKey]);

  const saveMutation = useMutation({
    mutationFn: async (newValue: string) => {
      await api.put(`/projects/${projectId}/settings/${bindingKey}`, { value: newValue });
    },
    onSuccess: (_data, newValue) => {
      queryClient.invalidateQueries({ queryKey: ["projects", projectId, "settings"] });
      setIsEditing(false);
      if (newValue) triggerSync();
    },
  });

  const syncMutation = useMutation({
    mutationFn: async () => await api.post(`/sync/${projectId}`) as {
      created: number; updated: number; skipped: number; commentsAdded: number; failed: number; bindings: number;
    },
    onSuccess: (r) => {
      setSyncMsg(r.bindings === 0
        ? "Nothing bound to sync yet."
        : `Synced: ${r.created} created, ${r.updated} updated${r.failed ? `, ${r.failed} failed` : ""}.`);
      queryClient.invalidateQueries({ queryKey: ["tickets"] });
    },
    onError: (e: any) => setSyncMsg(`Sync failed: ${e?.message ?? "error"}`),
  });

  const triggerSync = () => {
    if (!globalSetting?.value) { setSyncMsg(`Set your ${title} token in Integrations to sync.`); return; }
    setSyncMsg(null);
    syncMutation.mutate();
  };

  const handleSave = (e: FormEvent) => {
    e.preventDefault();
    saveMutation.mutate(value);
  };

  const handleClear = () => {
    setValue("");
    saveMutation.mutate("");
  };

  const isBound = !!projectSettings?.[bindingKey] && !isEditing;
  const hasGlobalCredential = !!globalSetting?.value;

  return (
    <div className="card rounded-xl p-6 flex flex-col gap-4">
      <div>
        <h3 className="text-[15px] font-semibold text-on-surface flex items-center gap-3">
          {title}
          {hasGlobalCredential && (
            <span className="inline-flex items-center gap-1.5 text-xs font-normal text-on-surface-variant">
              <span className="w-2 h-2 rounded-full bg-green-500" />
              Token set
            </span>
          )}
        </h3>
        <p className="text-xs text-on-surface-variant">{subtitle}</p>
      </div>

      <div className="flex-1 flex flex-col gap-4">
        {isBound ? (
          <div className="flex-1 flex flex-col gap-4 justify-center">
            <div className="flex flex-col gap-1">
              <span className="text-xs text-on-surface-variant">{label}</span>
              <span className="text-sm text-on-surface font-medium truncate">{projectSettings[bindingKey]}</span>
            </div>
            <button
              onClick={triggerSync}
              disabled={syncMutation.isPending}
              className={`${BTN} w-full`}
            >
              {syncMutation.isPending ? "Syncing..." : "Sync now"}
            </button>
            <button 
              onClick={() => setIsEditing(true)}
              className={`${BTN} mt-auto w-full`}
            >
              Edit binding
            </button>
            {syncMsg && <p className="text-xs text-on-surface-variant">{syncMsg}</p>}
          </div>
        ) : (
          <form onSubmit={handleSave} className="flex flex-col flex-1 gap-4">
            <div>
              <label htmlFor={bindingKey} className="text-xs text-on-surface-variant mb-1 block">
                {label}
              </label>
              <input 
                type="text" 
                className={`${FIELD} w-full`}
                id={bindingKey}
                placeholder={placeholder}
                value={value}
                onChange={(e) => setValue(e.target.value)}
              />
            </div>
            
            <p className="text-xs text-outline mt-auto">
              The token is shared. Set it under All projects.
            </p>
            
            <div className="flex gap-2">
              <button 
                type="submit"
                disabled={saveMutation.isPending || (!value && !projectSettings?.[bindingKey])}
                className={`${BTN} flex-1`}
              >
                {saveMutation.isPending ? 'Saving...' : 'Save'}
              </button>
              {projectSettings?.[bindingKey] && (
                <button
                  type="button"
                  onClick={handleClear}
                  disabled={saveMutation.isPending}
                  className={BTN}
                >
                  Clear
                </button>
              )}
            </div>
            {saveMutation.isError && (
              <span className="text-error text-xs">{(saveMutation.error as Error).message || "Failed to save"}</span>
            )}
            {syncMsg && <p className="text-xs text-on-surface-variant">{syncMsg}</p>}
          </form>
        )}
      </div>
    </div>
  );
}

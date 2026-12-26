import { BTN, FIELD } from "../../lib/ui.js";
import { useState, useEffect } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../../lib/api.js";

interface ProviderCardProps {
  settingKey: string;
  name: string;
  subtitle: string;
  placeholder: string;
  note?: string;
  extra?: React.ReactNode;
}

export function ProviderCard({ settingKey, name, subtitle, placeholder, note, extra }: ProviderCardProps) {
  const queryClient = useQueryClient();
  const [value, setValue] = useState("");
  const [isEditing, setIsEditing] = useState(false);
  const [showSaved, setShowSaved] = useState(false);

  const { data: setting, isLoading } = useQuery({
    queryKey: ["settings", settingKey],
    queryFn: async () => {
      const res = await api.get(`/settings/${settingKey}`);
      return res.value || "";
    },
  });

  useEffect(() => {
    if (setting !== undefined && !isEditing) {
      setValue(setting);
    }
  }, [setting, isEditing]);

  const saveMutation = useMutation({
    mutationFn: async (newValue: string) => {
      await api.patch(`/settings/${settingKey}`, { value: newValue });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["settings", settingKey] });
      queryClient.invalidateQueries({ queryKey: ["chat", "models"] });
      setIsEditing(false);
      setShowSaved(true);
      setTimeout(() => setShowSaved(false), 2000);
    },
  });

  const hasValue = Boolean(setting);
  
  return (
    <div className="card rounded-xl flex flex-col @2xl:flex-row @2xl:items-center gap-4 p-6">
      <div className="@2xl:w-[240px] @2xl:shrink-0 min-w-0">
        <h3 className="text-[15px] font-semibold text-on-surface">{name}</h3>
        <p className="text-xs text-on-surface-variant">{subtitle}</p>
        {note && <p className="text-xs text-outline mt-1">{note}</p>}
        {extra}
      </div>

      <div className="flex-1 min-w-0 flex gap-2 items-end">
        <div className="flex-1 min-w-0">
          <label className="text-xs text-on-surface-variant mb-1 block">API key</label>

          {!isEditing && hasValue ? (
            <div className="w-full border border-white/10 rounded-lg px-3 flex justify-between items-center h-9">
              <span className="text-sm text-on-surface-variant flex items-center gap-2 min-w-0">
                <span className="w-2 h-2 rounded-full bg-green-500 shrink-0"></span>
                <span className="whitespace-nowrap truncate">Connected, key ends in {setting?.slice(-4) || ""}</span>
              </span>
              <button 
                onClick={() => { setValue(""); setIsEditing(true); }}
                className="text-xs text-on-surface underline shrink-0 ml-2 whitespace-nowrap cursor-pointer"
              >
                Change
              </button>
            </div>
          ) : (
            <input
              aria-label={`${name} API key`}
              type="password"
              className={`${FIELD} w-full font-code-sm`}
              placeholder={placeholder}
              value={value}
              onChange={(e) => setValue(e.target.value)}
              disabled={isLoading || saveMutation.isPending}
            />
          )}
          {saveMutation.error && <p className="text-error text-xs mt-1">{saveMutation.error.message}</p>}
        </div>
        
        {(!hasValue || isEditing) && (
          <button 
            onClick={() => saveMutation.mutate(value)}
            disabled={saveMutation.isPending || isLoading}
            className={BTN}
          >
            {saveMutation.isPending ? (
              <span className="material-symbols-outlined text-sm animate-spin">progress_activity</span>
            ) : showSaved ? (
              <>
                <span className="material-symbols-outlined text-sm">check</span>
                Saved
              </>
            ) : (
              "Save"
            )}
          </button>
        )}
      </div>
    </div>
  );
}

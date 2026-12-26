import { BTN, FIELD } from "../../lib/ui.js";
import { ConfirmButton } from "../ConfirmButton.js";
import { useState, useEffect } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../../lib/api.js";

export interface IntegrationField {
  key: string;
  label: string;
  placeholder?: string;
  type?: "text" | "password";
  link?: { text: string; url: string };
}

export interface PlatformIntegrationCardProps {
  id: string; // e.g. "github"
  title: string;
  subtitle: string;
  fields: IntegrationField[];
}

export function PlatformIntegrationCard({ id, title, subtitle, fields }: PlatformIntegrationCardProps) {
  const queryClient = useQueryClient();
  const [values, setValues] = useState<Record<string, string>>({});
  const [isEditing, setIsEditing] = useState(false);

  const { data: settingsData } = useQuery({
    queryKey: ["settings", id],
    queryFn: async () => {
      const results: Record<string, string> = {};
      for (const field of fields) {
        const res = await api.get(`/settings/${field.key}`);
        results[field.key] = res.value || "";
      }
      return results;
    }
  });

  useEffect(() => {
    if (settingsData && !isEditing) {
      setValues(settingsData);
    }
  }, [settingsData, isEditing]);

  const saveMutation = useMutation({
    mutationFn: async () => {
      for (const field of fields) {
        if (values[field.key]) {
          await api.patch(`/settings/${field.key}`, { value: values[field.key] });
        }
      }
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["settings", id] });
      setIsEditing(false);
    }
  });

  const removeMutation = useMutation({
    mutationFn: async () => {
      for (const field of fields) {
        await api.patch(`/settings/${field.key}`, { value: "" });
      }
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["settings", id] });
      setValues({});
      setIsEditing(false);
    }
  });

  const hasSavedValues = fields.every(f => !!settingsData?.[f.key]);
  const isConnected = hasSavedValues && !isEditing;

  return (
    <div className="card rounded-xl p-6 flex flex-col gap-4">
      <div>
        <h3 className="text-[15px] font-semibold text-on-surface">{title}</h3>
        <p className="text-xs text-on-surface-variant">{subtitle}</p>
      </div>

      <div className="flex-1 flex flex-col gap-4">
        {isConnected ? (
          <div className="flex-1 flex flex-col justify-end gap-2">
            {removeMutation.error && <p className="text-error text-xs">{removeMutation.error.message}</p>}
            <div className="flex items-end justify-between gap-4">
              <span className="h-9 inline-flex items-center gap-2 text-sm text-on-surface">
                <span className="w-2 h-2 rounded-full bg-green-500" />
                Saved
              </span>
              <div className="flex items-center gap-2">
                <ConfirmButton
                  question="Remove the saved values?"
                  confirmLabel="Remove"
                  onConfirm={() => removeMutation.mutate()}
                  disabled={removeMutation.isPending}
                >
                  Remove
                </ConfirmButton>
                <button type="button" onClick={() => setIsEditing(true)} className={BTN}>
                  Configure
                </button>
              </div>
            </div>
          </div>
        ) : (
          <>
            {fields.map(field => (
              <div key={field.key}>
                <label className="text-xs text-on-surface-variant mb-1 flex justify-between gap-2">
                  <span>{field.label}</span>
                  {field.link && (
                    <a href={field.link.url} target="_blank" rel="noreferrer" className="text-on-surface underline">
                      {field.link.text}
                    </a>
                  )}
                </label>
                <input
                  aria-label={field.label}
                  type={field.type || "text"}
                  className={`${FIELD} w-full`}
                  placeholder={field.placeholder}
                  value={values[field.key] || ""}
                  onChange={(e) => setValues(prev => ({ ...prev, [field.key]: e.target.value }))}
                />
              </div>
            ))}
            
            {saveMutation.error && <p className="text-error text-xs">{saveMutation.error.message}</p>}
            <div className="mt-auto flex items-center gap-2">
              {hasSavedValues && (
                <button
                  type="button"
                  onClick={() => {
                    setIsEditing(false);
                    if (settingsData) setValues(settingsData);
                  }}
                  className={BTN}
                >
                  Cancel
                </button>
              )}
              <button 
                onClick={() => saveMutation.mutate()}
                disabled={saveMutation.isPending || !fields.every(f => !!values[f.key])}
                className={`${BTN} flex-1`}
              >
                {saveMutation.isPending && <span className="material-symbols-outlined text-sm animate-spin">progress_activity</span>}
                {saveMutation.isPending ? 'Connecting...' : `Connect ${title}`}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

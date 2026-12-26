import { BTN, FIELD } from "../../lib/ui.js";
import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../../lib/api.js";

export function ObsidianIntegrationCard() {
  const queryClient = useQueryClient();
  const [vaultPath, setVaultPath] = useState("");
  const [editingPath, setEditingPath] = useState(false);
  const [saveError, setSaveError] = useState("");

  const { data: status, isLoading } = useQuery({
    queryKey: ["obsidian-status"],
    queryFn: async () => {
      return await api.get("/knowledge/obsidian");
    },
    refetchInterval: 30_000,
  });

  const startWatcher = useMutation({
    mutationFn: async (path: string) => {
      await api.post("/knowledge/obsidian/start", { vaultPath: path });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["obsidian-status"] });
    },
  });

  const stopWatcher = useMutation({
    mutationFn: async () => {
      await api.post("/knowledge/obsidian/stop");
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["obsidian-status"] });
    },
  });

  const handleSavePath = async () => {
    setSaveError("");
    try {
      await api.patch("/settings/obsidian.vault_path", { value: vaultPath });
      setEditingPath(false);
    } catch (e: any) {
      setSaveError(e?.message || "Failed to save vault path");
      return;
    }
    // Re-point the watcher at the new path and refresh status.
    await api.post("/knowledge/obsidian/stop").catch(() => {});
    stopWatcher.reset();
    startWatcher.mutate(vaultPath);
    queryClient.invalidateQueries({ queryKey: ["obsidian-status"] });
  };
  const watcherError = (startWatcher.error || stopWatcher.error) as Error | null;

  return (
    <div className="card rounded-xl p-6 flex flex-col gap-4">
      <div>
        <h3 className="text-[15px] font-semibold text-on-surface">Knowledge vault</h3>
        <p className="text-xs text-on-surface-variant mt-1">Shared vault from older versions. It is indexed for every project; put new notes into the vault of a project.</p>
      </div>

      <div className="flex-1 flex flex-col gap-4">
        {isLoading ? (
          <div className="flex-1 flex items-center justify-center">
            <span className="material-symbols-outlined animate-spin text-on-surface-variant/30">progress_activity</span>
          </div>
        ) : (
          <>
            <div>
              <label className="text-xs text-on-surface-variant mb-1 block">Vault path</label>
              {!editingPath && status?.vaultPath ? (
                <div className="flex items-center gap-2">
                  <span className="text-sm font-code-sm text-on-surface min-w-0 break-all">{status.vaultPath}</span>
                  <button 
                    onClick={() => { setVaultPath(status.vaultPath || ""); setEditingPath(true); }}
                    className={`${BTN} ml-auto shrink-0`}
                  >
                    Edit
                  </button>
                </div>
              ) : (
                <div className="flex gap-2">
                  <input 
                    type="text" 
                    className={`${FIELD} flex-1 min-w-0`}
                    aria-label="Vault path"
                    placeholder="Leave blank for the default ~/.vibeops/vault"
                    value={vaultPath}
                    onChange={(e) => setVaultPath(e.target.value)}
                  />
                  {editingPath && (
                    <button 
                      onClick={handleSavePath}
                      className={BTN}
                    >
                      Save
                    </button>
                  )}
                </div>
              )}
              {saveError && <span className="text-error text-xs mt-1 block">{saveError}</span>}
            </div>

            <div className="flex flex-col gap-2 border-t border-white/10 pt-4">
              <div className="flex justify-between items-center">
                <span className="text-xs text-on-surface-variant">Status</span>
                <span className="inline-flex items-center gap-1.5 text-xs text-on-surface">
                  <span className={`w-2 h-2 rounded-full ${status?.isRunning ? "bg-green-500" : "bg-outline"}`} />
                  {status?.isRunning ? "Watching" : "Not watching"}
                </span>
              </div>
              <div className="flex justify-between items-center">
                <span className="text-xs text-on-surface-variant">Indexed files</span>
                <span className="text-xs text-on-surface">{status?.indexedCount ?? 0}</span>
              </div>
              {status?.lastSync && (
                <div className="flex justify-between items-center">
                  <span className="text-xs text-on-surface-variant">Last sync</span>
                  <span className="text-xs text-on-surface">{new Date(status.lastSync).toLocaleString()}</span>
                </div>
              )}
              {status?.error && (
                <div className="text-xs text-error break-words">
                  {status.error}
                </div>
              )}
            </div>
            
            <div className="flex flex-wrap items-center gap-2 mt-auto">
              <button
                type="button"
                onClick={() => {
                  if (status?.isRunning) { startWatcher.reset(); stopWatcher.mutate(); }
                  else { stopWatcher.reset(); startWatcher.mutate(status?.vaultPath || vaultPath); }
                }}
                disabled={startWatcher.isPending || stopWatcher.isPending || (!status?.vaultPath && !vaultPath)}
                className={BTN}
              >
                {status?.isRunning ? "Stop watching" : "Start watching"}
              </button>
              {watcherError && <span className="text-error text-xs">{watcherError.message || "Watcher action failed"}</span>}
            </div>
          </>
        )}
      </div>
    </div>
  );
}

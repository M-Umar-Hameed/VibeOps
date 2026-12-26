import { BTN, FIELD } from "../../lib/ui.js";
import { useState, useEffect } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../../lib/api.js";

export function ProjectVaultCard({ projectId, projectName }: { projectId: string; projectName: string }) {
  const queryClient = useQueryClient();
  const [vaultPath, setVaultPath] = useState("");
  const [editingPath, setEditingPath] = useState(false);
  const [pending, setPending] = useState<string | null>(null);
  const [pendingSince, setPendingSince] = useState(0);

  const { data: status, isLoading, dataUpdatedAt } = useQuery({
    queryKey: ["project-vault", projectId],
    queryFn: async () => await api.get(`/projects/${projectId}/vault`),
    refetchInterval: () => (pending !== null ? 2000 : 30_000),
  });

  useEffect(() => {
    if (pending === null) return;
    const done = pending === "" ? dataUpdatedAt > pendingSince : status?.vaultPath === pending;
    if (done) setPending(null);
  }, [pending, pendingSince, dataUpdatedAt, status?.vaultPath]);

  const savePath = useMutation({
    mutationFn: async (path: string) => {
      await api.put(`/projects/${projectId}/settings/vault.path`, { value: path });
    },
    onSuccess: (_data, path) => {
      setEditingPath(false);
      setPending(path);
      setPendingSince(dataUpdatedAt);
      queryClient.invalidateQueries({ queryKey: ["project-vault", projectId] });
    },
  });

  return (
    <div className="card rounded-xl p-6 flex flex-col gap-4">
      <div>
        <h3 className="text-[15px] font-semibold text-on-surface">Knowledge vault</h3>
        <p className="text-xs text-on-surface-variant mt-1">Vault of <span className="text-on-surface">{projectName}</span></p>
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
              {!editingPath ? (
                <div className="flex items-center gap-2">
                  <span className="text-sm font-code-sm text-on-surface min-w-0 break-all">{status?.vaultPath}</span>
                  <button
                    onClick={() => { setVaultPath(status?.vaultPath || ""); setEditingPath(true); }}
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
                    placeholder="Leave blank for the default ~/.vibeops/vaults/<project>"
                    value={vaultPath}
                    onChange={(e) => setVaultPath(e.target.value)}
                  />
                  <button
                    onClick={() => savePath.mutate(vaultPath)}
                    disabled={savePath.isPending}
                    className={BTN}
                  >
                    Save
                  </button>
                </div>
              )}
              {savePath.error && (
                <div className="text-xs text-error mt-1">{(savePath.error as Error).message}</div>
              )}
            </div>

            <div className="flex flex-col gap-2 border-t border-white/10 pt-4">
              {pending !== null && (
                <div className="text-xs text-on-surface-variant">Indexing the new folder...</div>
              )}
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
          </>
        )}
      </div>
    </div>
  );
}

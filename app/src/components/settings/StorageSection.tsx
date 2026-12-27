import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { storage } from "../../api/storage.js";
import { api } from "../../lib/api.js";
import { BTN, FIELD } from "../../lib/ui.js";
import { queryClient } from "../../lib/queryClient.js";
import { useDocumentVisible } from "../../lib/visibility.js";

const KEY = ["settings", "storage"];
const TEMP_KEY = ["settings", "storage.tempDir"];

// Saves on blur, as DraftInput of AIModelsTab does; the text typed stays while the server refuses it, and the refusal shows under the field.
function TempDirField() {
  const { data, error } = useQuery({
    queryKey: TEMP_KEY,
    queryFn: async () => ((await api.get("/settings/storage.tempDir")).value as string | null) ?? "",
  }, queryClient);
  const save = useMutation({
    mutationFn: (value: string) => api.patch("/settings/storage.tempDir", { value }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: TEMP_KEY }),
  }, queryClient);
  const [draft, setDraft] = useState<string | null>(null);
  const saved = data ?? "";
  const failure = save.error ?? error;
  return (
    <div className="mt-4 flex flex-col gap-1">
      <label htmlFor="tempDir" className="text-sm text-on-surface">Folder for temporary files</label>
      <p className="text-xs text-on-surface-variant leading-relaxed">Agents and their tests write here, often gigabytes a day. Choose a drive that may wear. Empty means the folder of the system.</p>
      <input
        id="tempDir"
        className={FIELD}
        value={draft ?? saved}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => {
          if (draft !== null && draft.trim() !== saved) save.mutate(draft.trim(), { onSuccess: () => setDraft(null) });
          else { setDraft(null); save.reset(); }
        }}
        onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }}
      />
      {failure ? <p className="text-xs text-error">{failure.message}</p> : null}
    </div>
  );
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v >= 100 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

export function StorageSection() {
  const visible = useDocumentVisible();
  const { data, error } = useQuery({
    queryKey: KEY,
    queryFn: storage.usage,
    // The server counts in the background; ask again only while the window is shown.
    refetchInterval: (q) => (visible && q.state.data?.state === "counting" ? 2000 : false),
    refetchIntervalInBackground: false,
  }, queryClient);
  const cleanup = useMutation({
    mutationFn: storage.cleanUp,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: KEY }),
  }, queryClient);

  const counting = data?.state === "counting";
  const freed = cleanup.data?.freed;
  return (
    <div className="card p-6 rounded-xl">
      <h4 className="text-[15px] font-semibold text-on-surface mb-1">Storage</h4>
      <p className="text-xs text-on-surface-variant leading-relaxed mb-4">What VibeOps keeps on this computer.</p>
      {error ? <div className="text-xs text-error mb-2">{error.message}</div> : null}
      <table className="w-full text-sm">
        <tbody>
          {(data?.parts ?? []).map((p) => (
            <tr key={p.key} className="border-t border-white/10">
              <td className="py-1.5 text-on-surface-variant">{p.label}</td>
              <td className="py-1.5 text-right text-on-surface">{formatBytes(p.bytes)}</td>
            </tr>
          ))}
          {data?.freeBytes != null && (
            <tr className="border-t border-white/10">
              <td className="py-1.5 text-on-surface-variant">Free space of the drive</td>
              <td className="py-1.5 text-right text-on-surface">
                {formatBytes(data.freeBytes)}{data.totalBytes ? ` of ${formatBytes(data.totalBytes)}` : ""}
              </td>
            </tr>
          )}
        </tbody>
      </table>
      <TempDirField />
      <div className="mt-4 flex flex-wrap items-center gap-3">
        <button type="button" className={BTN} onClick={() => cleanup.mutate()} disabled={cleanup.isPending}>
          {cleanup.isPending ? "Cleaning up..." : "Clean up now"}
        </button>
        {!data && !error && <span className="text-xs text-outline">Counting</span>}
        {counting && <span className="text-xs text-outline">Counting</span>}
        {freed && (
          <span role="status" className="text-xs text-on-surface-variant">
            {`Freed ${formatBytes(cleanup.data!.totalBytes)}: leftovers ${formatBytes(freed.leftoversBytes)}, sandboxes ${formatBytes(freed.sandboxesBytes)}, copies of chats ${formatBytes(freed.chatCopiesBytes)}`}
          </span>
        )}
        {cleanup.error && <span className="text-xs text-error">{cleanup.error.message}</span>}
      </div>
    </div>
  );
}

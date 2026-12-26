import { useMutation, useQuery } from "@tanstack/react-query";
import { storage } from "../../api/storage.js";
import { BTN } from "../../lib/ui.js";
import { queryClient } from "../../lib/queryClient.js";
import { useDocumentVisible } from "../../lib/visibility.js";

const KEY = ["settings", "storage"];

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

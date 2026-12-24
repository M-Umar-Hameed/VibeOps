import { statusLabel } from "../lib/status.js";
import { BTN } from "../lib/ui.js";
import { ConfirmButton } from "./ConfirmButton.js";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { notes } from "../api/notes.js";
import { StaleVersionError } from "../api/errors.js";
import type { Note } from "../api/types.js";

const badgeClass = "text-xs text-outline shrink-0";
const inputClass = "w-full bg-surface-container-lowest border border-white/5 px-3 py-2 rounded-lg text-on-surface outline-none focus-visible:ring-1 focus-visible:ring-primary-fixed-dim text-sm";

export function NotesPanel() {
  const qc = useQueryClient();
  const listQ = useQuery({ queryKey: ["notes"], queryFn: () => notes.list() });

  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [draftTitle, setDraftTitle] = useState("");
  const [draftBody, setDraftBody] = useState("");
  const [conflict, setConflict] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const [newTitle, setNewTitle] = useState("");
  const [newBody, setNewBody] = useState("");
  const [createError, setCreateError] = useState<string | null>(null);

  const current = listQ.data?.find((n) => n.id === expandedId);

  function expand(n: Note) {
    setExpandedId(n.id);
    setDraftTitle(n.title ?? "");
    setDraftBody(n.body);
    setConflict(false);
    setActionError(null);
  }

  // A note is also a row of the knowledge source list.
  function refresh() {
    qc.invalidateQueries({ queryKey: ["notes"] });
    qc.invalidateQueries({ queryKey: ["knowledge", "sources"] });
  }

  const save = useMutation({
    mutationFn: () => notes.update(current!.id, current!.version, { title: draftTitle !== (current!.title ?? "") ? draftTitle : undefined, body: draftBody }),
    onSuccess: () => { setConflict(false); setExpandedId(null); refresh(); },
    onError: (e) => {
      if (e instanceof StaleVersionError) { setConflict(true); qc.invalidateQueries({ queryKey: ["notes"] }); }
      else setActionError(e instanceof Error ? e.message : "Failed to save note");
    },
  });

  const remove = useMutation({
    mutationFn: () => notes.remove(current!.id, current!.version),
    onSuccess: () => setExpandedId(null),
    onError: (e) => setActionError(e instanceof Error ? e.message : "Failed to delete note"),
    onSettled: refresh,
  });

  const create = useMutation({
    mutationFn: () => notes.save({ body: newBody, scope: "global", title: newTitle || undefined }),
    onSuccess: () => {
      setCreateError(null);
      setNewTitle(""); setNewBody("");
      refresh();
    },
    onError: (e) => setCreateError(e instanceof Error ? e.message : "Failed to add note"),
  });

  function saveDraft() {
    if (!current) { setActionError("note no longer exists"); return; }
    save.mutate();
  }

  function deleteNote() {
    if (!current) { setActionError("note no longer exists"); return; }
    remove.mutate();
  }

  return (
    <div className="border-t border-white/10 pt-4 space-y-3">
      <div>
        <h3 className="text-[15px] font-semibold text-on-surface">Notes</h3>
      </div>

      <div className="divide-y divide-white/5">
        {listQ.isError && <div className="text-error text-xs">Failed to load notes</div>}
        {listQ.isLoading && <div className="font-code-sm text-on-surface-variant/70 text-xs ">Loading notes</div>}
        {listQ.data?.length === 0 && <div className="font-code-sm text-on-surface-variant/50 text-xs ">No notes yet</div>}
        {listQ.data?.map((n) => (
          <div key={n.id} className="overflow-hidden">
            <button
              className="w-full flex items-center justify-between gap-3 px-3 h-11 rounded-lg hover:bg-white/5 transition-colors cursor-pointer text-left"
              onClick={() => (expandedId === n.id ? setExpandedId(null) : expand(n))}
            >
              <span className="text-sm text-on-surface truncate">{n.title || n.body.split("\n")[0].slice(0, 80)}</span>
              <span className={badgeClass}>{statusLabel(n.scope)}</span>
            </button>

            {expandedId === n.id && (
              <div className="p-4 space-y-3 border-t border-white/5">
                {conflict && (
                  <div className="bg-error-container/20 border border-error p-3 rounded-lg text-error text-xs font-code-sm">
                    Note changed elsewhere. Review it and save again.
                  </div>
                )}
                {actionError && (
                  <div className="bg-error-container/20 border border-error p-3 rounded-lg text-error text-xs font-code-sm">
                    {actionError}
                  </div>
                )}
                <input className={inputClass} value={draftTitle} onChange={(e) => setDraftTitle(e.target.value)} aria-label="Note title" placeholder="Title (optional)" />
                <textarea
                  className={`${inputClass} min-h-[100px] resize-y`}
                  aria-label="Note text" value={draftBody}
                  onChange={(e) => setDraftBody(e.target.value)}
                />
                <div className="flex flex-wrap gap-2 justify-end">
                  <ConfirmButton question="Delete this note?" confirmLabel="Delete note" onConfirm={deleteNote} className={`${BTN} text-error`}>
                    Delete
                  </ConfirmButton>
                  <button
                    className={BTN}
                    disabled={!draftBody.trim() || save.isPending}
                    onClick={saveDraft}
                  >
                    {save.isPending ? "Saving..." : "Save"}
                  </button>
                </div>
              </div>
            )}
          </div>
        ))}
      </div>

      <div className="space-y-2 pt-4 border-t border-white/5">
        <p className="text-xs text-outline">New note</p>
        {createError && (
          <div className="bg-error-container/20 border border-error p-3 rounded-lg text-error text-xs font-code-sm">
            {createError}
          </div>
        )}
        <input className={inputClass} value={newTitle} onChange={(e) => setNewTitle(e.target.value)} aria-label="Note title" placeholder="Title (optional)" />
        <textarea
          className={`${inputClass} min-h-[80px] resize-y`}
          aria-label="Note text" value={newBody}
          onChange={(e) => setNewBody(e.target.value)}
          placeholder="Note"
        />
        <button
          className={BTN}
          disabled={!newBody.trim() || create.isPending}
          onClick={() => create.mutate()}
        >
          {create.isPending ? "Saving" : "Add note"}
        </button>
      </div>
    </div>
  );
}

import { statusLabel } from "../lib/status.js";
import { BTN } from "../lib/ui.js";
import { ConfirmButton } from "./ConfirmButton.js";
import { useEffect, useRef, useState } from "react";
import { useMutation, useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { notes } from "../api/notes.js";
import { StaleVersionError } from "../api/errors.js";
import { useProject } from "../context/project.js";
import type { Note } from "../api/types.js";

const badgeClass = "text-xs text-outline shrink-0";
const inputClass = "w-full bg-surface-container-lowest border border-white/5 px-3 py-2 rounded-lg text-on-surface outline-none focus-visible:ring-1 focus-visible:ring-primary-fixed-dim text-sm";

export function NotesPanel({ seed }: { seed?: { text: string; n: number } | null } = {}) {
  const qc = useQueryClient();
  // Automatic notes come from chat turns; they stay out of the list until asked for, and only while this page is open.
  const [showAutomatic, setShowAutomatic] = useState(false);
  const { projects, activeProjectId } = useProject();
  const activeProject = projects.find((p) => p.id === activeProjectId);
  const scoped = activeProjectId ? { scope: "project", refId: activeProjectId } : {};
  const listQ = useInfiniteQuery({
    queryKey: ["notes", showAutomatic ? "all" : "manual", scoped],
    queryFn: ({ pageParam }) => notes.list({ ...scoped, limit: 50, before: pageParam, source: showAutomatic ? undefined : "manual" }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => (last.length === 50 ? last[49].createdAt : undefined),
  });
  const allNotes = listQ.data?.pages.flat() ?? [];
  const proposedQ = useQuery({
    queryKey: ["notes", "proposed"],
    queryFn: () => notes.list({ kind: "rule", status: "proposed" }),
  });
  const proposed = (proposedQ.data ?? []).filter((n) => n.kind === "rule" && n.status === "proposed");
  const [rulesOpen, setRulesOpen] = useState(false);
  const [editRuleId, setEditRuleId] = useState<string | null>(null);
  const [editRuleBody, setEditRuleBody] = useState("");
  const [ruleError, setRuleError] = useState<{ id: string; msg: string } | null>(null);
  const orderedProjects = activeProjectId
    ? [...projects].sort((a, b) => (a.id === activeProjectId ? -1 : b.id === activeProjectId ? 1 : 0))
    : projects;

  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [pendingTarget, setPendingTarget] = useState<Note | "close" | null>(null);
  const [draftTitle, setDraftTitle] = useState("");
  const [draftBody, setDraftBody] = useState("");
  const [conflict, setConflict] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const [newTitle, setNewTitle] = useState("");
  const [newBody, setNewBody] = useState("");
  const [newScope, setNewScope] = useState("global");
  const [createError, setCreateError] = useState<string | null>(null);
  const bodyRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (!seed) return;
    setNewBody((typed) => (typed.trim() ? `${typed.trimEnd()}\n${seed.text}` : seed.text));
    bodyRef.current?.focus();
    bodyRef.current?.scrollIntoView?.({ block: "center" });
  }, [seed?.n]);

  const scopeLabel = (n: Note) => (n.scope === "project" ? projects.find((p) => p.id === n.refId)?.name ?? "Project" : statusLabel(n.scope));
  const current = allNotes.find((n) => n.id === expandedId);
  const dirty = !!current && (draftBody !== current.body || draftTitle !== (current.title ?? ""));

  function expand(n: Note) {
    setExpandedId(n.id);
    setPendingTarget(null);
    setDraftTitle(n.title ?? "");
    setDraftBody(n.body);
    setConflict(false);
    setActionError(null);
  }

  function handleRowClick(n: Note) {
    if (expandedId === n.id) {
      if (dirty) setPendingTarget("close");
      else { setExpandedId(null); setPendingTarget(null); }
    } else if (dirty) {
      setPendingTarget(n);
    } else {
      expand(n);
    }
  }

  // A note is also a row of the knowledge source list.
  function refresh() {
    qc.invalidateQueries({ queryKey: ["notes"] });
    qc.invalidateQueries({ queryKey: ["knowledge", "sources"] });
  }

  const save = useMutation({
    mutationFn: () => notes.update(current!.id, current!.version, { title: draftTitle !== (current!.title ?? "") ? draftTitle : undefined, body: draftBody }),
    onSuccess: () => { setConflict(false); setExpandedId(null); setPendingTarget(null); refresh(); },
    onError: (e) => {
      if (e instanceof StaleVersionError) { setConflict(true); qc.invalidateQueries({ queryKey: ["notes"] }); }
      else setActionError(e instanceof Error ? e.message : "Failed to save note");
    },
  });

  const remove = useMutation({
    mutationFn: () => notes.remove(current!.id, current!.version),
    onSuccess: () => { setExpandedId(null); setPendingTarget(null); },
    onError: (e) => setActionError(e instanceof Error ? e.message : "Failed to delete note"),
    onSettled: refresh,
  });

  const create = useMutation({
    mutationFn: () =>
      notes.save(
        newScope === "global"
          ? { body: newBody, scope: "global", title: newTitle || undefined }
          : { body: newBody, scope: "project", refId: newScope, title: newTitle || undefined },
      ),
    onSuccess: () => {
      setCreateError(null);
      setNewTitle(""); setNewBody("");
      refresh();
    },
    onError: (e) => setCreateError(e instanceof Error ? e.message : "Failed to add note"),
  });

  const ruleAction = useMutation({
    mutationFn: ({ run }: { id: string; run: () => Promise<unknown>; fallback: string; onOk?: () => void }) => run(),
    onMutate: () => setRuleError(null),
    onSuccess: (_data, { onOk }) => onOk?.(),
    onError: (e, { id, fallback }) => setRuleError({ id, msg: e instanceof Error ? e.message : fallback }),
    onSettled: refresh,
  });

  function saveDraft() {
    if (!current) { setActionError("note no longer exists"); return; }
    save.mutate();
  }

  function deleteNote() {
    if (!current) { setActionError("note no longer exists"); return; }
    remove.mutate();
  }

  const waitingLabel = proposed.length === 1
    ? "1 rule waits for you"
    : proposed.length === 50
      ? "50 or more rules wait for you"
      : `${proposed.length} rules wait for you`;

  return (
    <div className="border-t border-white/10 pt-4 space-y-3">
      {proposed.length > 0 && (
        <div className="space-y-2 pb-3 border-b border-white/5">
          <button
            type="button"
            aria-expanded={rulesOpen}
            className="inline-flex items-center gap-1 text-xs text-on-surface-variant hover:text-on-surface transition-colors duration-150 cursor-pointer"
            onClick={() => setRulesOpen((open) => !open)}
          >
            <span className={`material-symbols-outlined text-[16px] transition-transform duration-150 ${rulesOpen ? "rotate-180" : ""}`} aria-hidden="true">expand_more</span>
            <span>{waitingLabel}</span>
          </button>
          {rulesOpen && (
            <ul className="divide-y divide-white/5">
              {proposed.map((r) => {
                const editing = editRuleId === r.id;
                const busy = ruleAction.isPending && ruleAction.variables?.id === r.id;
                const err = ruleError?.id === r.id ? ruleError.msg : null;
                return (
                  <li key={r.id} className="py-3 space-y-2">
                    {editing ? (
                      <div className="space-y-2">
                        <textarea
                          className={`${inputClass} min-h-[80px] resize-y`}
                          aria-label="Rule text"
                          value={editRuleBody}
                          onChange={(e) => setEditRuleBody(e.target.value)}
                        />
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            className={BTN}
                            disabled={!editRuleBody.trim() || busy}
                            onClick={() => ruleAction.mutate({
                              id: r.id,
                              run: () => notes.update(r.id, r.version, { body: editRuleBody }),
                              fallback: "Failed to save rule",
                              onOk: () => setEditRuleId(null),
                            })}
                          >
                            {busy ? "Saving" : "Save"}
                          </button>
                          <button
                            type="button"
                            className="text-xs text-on-surface-variant hover:text-on-surface cursor-pointer"
                            onClick={() => { setEditRuleId(null); setRuleError(null); }}
                          >
                            Cancel
                          </button>
                          {err && <span role="alert" className="text-error text-xs">{err}</span>}
                        </div>
                      </div>
                    ) : (
                      <>
                        <p className="text-sm text-on-surface whitespace-pre-wrap break-words">{r.body}</p>
                        {r.replaces && <p className="text-xs text-on-surface-variant whitespace-pre-wrap break-words">Takes the place of: {r.replaces}</p>}
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            className={BTN}
                            disabled={busy}
                            onClick={() => ruleAction.mutate({ id: r.id, run: () => notes.accept(r.id, r.version), fallback: "Failed to accept rule" })}
                          >
                            Accept
                          </button>
                          <button
                            type="button"
                            className={BTN}
                            disabled={busy}
                            onClick={() => { setEditRuleId(r.id); setEditRuleBody(r.body); setRuleError(null); }}
                          >
                            Edit
                          </button>
                          <ConfirmButton
                            question="Discard this rule?"
                            confirmLabel="Discard rule"
                            disabled={busy}
                            className={`${BTN} text-error`}
                            onConfirm={() => ruleAction.mutate({ id: r.id, run: () => notes.remove(r.id, r.version), fallback: "Failed to discard rule" })}
                          >
                            Discard
                          </ConfirmButton>
                          {err && <span role="alert" className="text-error text-xs">{err}</span>}
                        </div>
                      </>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
      <div className="flex items-baseline justify-between gap-3">
        <h3 className="text-[15px] font-semibold text-on-surface">Notes</h3>
        <button
          type="button"
          className="text-xs text-on-surface-variant hover:text-on-surface cursor-pointer"
          onClick={() => setShowAutomatic((on) => !on)}
        >
          {showAutomatic ? "Hide automatic ones" : "Show automatic ones"}
        </button>
      </div>
      {activeProject && (
        <p className="text-xs text-on-surface-variant">{`Notes of ${activeProject.name}. Global notes stand under All projects.`}</p>
      )}

      <div className="divide-y divide-white/5">
        {listQ.isError && <div className="text-error text-xs">Failed to load notes</div>}
        {listQ.isLoading && <div className="text-on-surface-variant/70 text-xs">Loading notes</div>}
        {listQ.isSuccess && allNotes.length === 0 && <div className="font-code-sm text-on-surface-variant/50 text-xs ">No notes yet</div>}
        {allNotes.map((n) => (
          <div key={n.id} className="overflow-hidden">
            <button
              className="w-full flex items-center justify-between gap-3 px-3 h-11 rounded-lg hover:bg-white/5 transition-colors cursor-pointer text-left"
              onClick={() => handleRowClick(n)}
            >
              <span className="text-sm text-on-surface truncate">{n.title || n.body.split("\n")[0]}</span>
              <span className={`${badgeClass} max-w-[40%] truncate`} title={scopeLabel(n)}>{n.source === "auto" && "automatic "}{scopeLabel(n)}</span>
            </button>

            {((pendingTarget === "close" && expandedId === n.id) || (pendingTarget !== "close" && pendingTarget?.id === n.id)) && (
              <div
                role="group"
                aria-label="Discard your changes?"
                className="flex flex-wrap items-center gap-2 px-3 pb-3"
                onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); setPendingTarget(null); } }}
              >
                <span className="text-xs text-on-surface-variant">Discard your changes?</span>
                <button
                  type="button"
                  className={`${BTN} !text-error`}
                  onClick={() => {
                    if (pendingTarget === "close") { setExpandedId(null); setPendingTarget(null); }
                    else if (pendingTarget) expand(pendingTarget);
                  }}
                >
                  Discard
                </button>
                <button type="button" autoFocus className={BTN} onClick={() => setPendingTarget(null)}>
                  Cancel
                </button>
              </div>
            )}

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
      {listQ.hasNextPage && (
        <button
          type="button"
          className="text-xs text-on-surface-variant hover:text-on-surface cursor-pointer disabled:opacity-50"
          disabled={listQ.isFetchingNextPage}
          onClick={() => listQ.fetchNextPage()}
        >
          {listQ.isFetchingNextPage ? "Loading..." : "Show older notes"}
        </button>
      )}

      <div className="space-y-2 pt-4 border-t border-white/5">
        <p className="text-xs text-outline">New note</p>
        {createError && (
          <div className="bg-error-container/20 border border-error p-3 rounded-lg text-error text-xs font-code-sm">
            {createError}
          </div>
        )}
        <label className="flex items-center gap-2 text-xs text-on-surface-variant">
          <span>Belongs to</span>
          <select
            aria-label="Belongs to"
            className="bg-surface-container-lowest border border-white/5 px-3 py-2 rounded-lg text-on-surface outline-none focus-visible:ring-1 focus-visible:ring-primary-fixed-dim text-sm cursor-pointer"
            value={newScope}
            onChange={(e) => setNewScope(e.target.value)}
          >
            <option value="global">Everywhere</option>
            {orderedProjects.map((p) => (
              <option key={p.id} value={p.id}>{p.name}</option>
            ))}
          </select>
        </label>
        <input className={inputClass} value={newTitle} onChange={(e) => setNewTitle(e.target.value)} aria-label="Note title" placeholder="Title (optional)" />
        <textarea
          ref={bodyRef}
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

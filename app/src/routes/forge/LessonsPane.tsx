import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../../lib/api.js";
import { BTN, FIELD } from "../../lib/ui.js";

export type ProposalItem = {
  index: number;
  text: string;
  seen: number;
  auto: number | null;
  remark: string | null;
};

export type InUseItem = {
  index: number;
  text: string;
  seenAgain: number;
  auto: number | null;
};

export type ProjectLessons = {
  projectId: string;
  projectName: string;
  proposals: ProposalItem[];
  inUse: InUseItem[];
};

const stripBullet = (s: string) => s.replace(/^[-*•]\s+/, "");

const remarkLabel = (r: string | null) => {
  if (!r) return null;
  if (r === "did not help") return "did not help";
  if (r === "removed") return "removed";
  if (r === "declined") return "discarded before";
  if (r === "maderoom") return "made room";
  return r;
};

type Props = {
  groups: ProjectLessons[];
  grouped: boolean;
  isLoading?: boolean;
  error?: string;
};

export function LessonsPane({ groups, grouped, isLoading, error }: Props) {
  const queryClient = useQueryClient();
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({});

  const setErr = (key: string, msg: string | null) =>
    setRowErrors((prev) => {
      if (msg === null) {
        if (!(key in prev)) return prev;
        const next = { ...prev };
        delete next[key];
        return next;
      }
      return { ...prev, [key]: msg };
    });

  const invalidate = () => queryClient.invalidateQueries({ queryKey: ["forge", "lessons"] });

  const promote = useMutation({
    mutationFn: ({ projectId, index, line, text }: { key: string; projectId: string; index: number; line: string; text?: string }) =>
      api.post("/forge/lessons/promote", text !== undefined ? { projectId, index, line, text } : { projectId, index, line }),
    onMutate: ({ key }) => setErr(key, null),
    onSuccess: (_data, { key }) => {
      if (editingKey === key) { setEditingKey(null); setDraft(""); }
      invalidate();
    },
    onError: (e: any, { key }) => setErr(key, e?.message || "Failed to use lesson"),
  });

  const discard = useMutation({
    mutationFn: ({ projectId, index, line }: { key: string; projectId: string; index: number; line: string }) =>
      api.post("/forge/lessons/reject", { projectId, index, line }),
    onMutate: ({ key }) => setErr(key, null),
    onSuccess: (_data, { key }) => {
      if (editingKey === key) { setEditingKey(null); setDraft(""); }
      invalidate();
    },
    onError: (e: any, { key }) => setErr(key, e?.message || "Failed to discard lesson"),
  });

  const remove = useMutation({
    mutationFn: ({ projectId, index, line }: { key: string; projectId: string; index: number; line: string }) =>
      api.post("/forge/lessons/remove", { projectId, index, line }),
    onMutate: ({ key }) => setErr(key, null),
    onSuccess: () => invalidate(),
    onError: (e: any, { key }) => setErr(key, e?.message || "Failed to remove lesson"),
  });

  const visibleGroups = groups.filter((g) => g.proposals.length > 0 || g.inUse.length > 0);
  const busy = promote.isPending || discard.isPending || remove.isPending;

  return (
    <div className="p-6 space-y-6 max-w-4xl mx-auto w-full">
      <div className="space-y-1 border-b border-white/10 pb-4">
        <h2 className="text-[20px] leading-7 font-semibold text-on-surface">Lessons</h2>
        <p className="text-xs text-on-surface-variant">
          Proposed lessons from refused work. Lessons in use go into the plan and review prompts.
        </p>
      </div>

      {error && <div role="alert" className="text-error text-xs">{error}</div>}
      {isLoading && <div className="text-sm text-outline">Loading lessons</div>}
      {!isLoading && !error && visibleGroups.length === 0 && (
        <div className="text-sm text-outline">No lessons yet.</div>
      )}

      {visibleGroups.map((group) => (
        <section key={group.projectId} className="space-y-6">
          {grouped && (
            <h3 className="text-[15px] font-semibold text-on-surface border-b border-white/5 pb-2">
              {group.projectName}
            </h3>
          )}

          <div className="space-y-2">
            <h4 className="text-xs font-semibold text-outline tabular-nums">
              Proposed ({group.proposals.length})
            </h4>
            {group.proposals.length === 0 ? (
              <div className="text-xs text-on-surface-variant/60">None</div>
            ) : (
              <div className="space-y-2">
                {group.proposals.map((item) => {
                  const key = `${group.projectId}:p:${item.index}`;
                  const isEditing = editingKey === key;
                  const remark = remarkLabel(item.remark);
                  const meta: string[] = [
                    `seen ${item.seen} ${item.seen === 1 ? "time" : "times"}`,
                  ];
                  if (item.auto !== null) meta.push(`learned by itself, seen ${item.auto} times`);
                  if (remark) meta.push(remark);
                  return (
                    <div key={key} className="rounded-lg border border-white/10 p-3 space-y-2">
                      {isEditing ? (
                        <textarea
                          aria-label="Edit lesson"
                          value={draft}
                          onChange={(e) => setDraft(e.target.value)}
                          rows={2}
                          className={`${FIELD} h-auto py-2 w-full`}
                        />
                      ) : (
                        <div className="text-sm text-on-surface">{stripBullet(item.text)}</div>
                      )}
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="text-xs text-on-surface-variant tabular-nums">
                          {meta.join(" · ")}
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            className={BTN}
                            disabled={busy}
                            onClick={() => promote.mutate({
                              key,
                              projectId: group.projectId,
                              index: item.index,
                              line: item.text,
                              ...(isEditing ? { text: draft } : {}),
                            })}
                          >
                            Use
                          </button>
                          {isEditing ? (
                            <button
                              type="button"
                              className="px-2 h-9 text-sm text-on-surface-variant hover:text-on-surface cursor-pointer"
                              onClick={() => { setEditingKey(null); setDraft(""); setErr(key, null); }}
                            >
                              Cancel
                            </button>
                          ) : (
                            <button
                              type="button"
                              className={BTN}
                              disabled={busy}
                              onClick={() => {
                                setEditingKey(key);
                                setDraft(stripBullet(item.text));
                                setErr(key, null);
                              }}
                            >
                              Edit
                            </button>
                          )}
                          <button
                            type="button"
                            className={BTN}
                            disabled={busy}
                            onClick={() => discard.mutate({ key, projectId: group.projectId, index: item.index, line: item.text })}
                          >
                            Discard
                          </button>
                        </div>
                      </div>
                      {rowErrors[key] && (
                        <p role="alert" className="text-error text-xs">{rowErrors[key]}</p>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <div className="space-y-2">
            <h4 className="text-xs font-semibold text-outline tabular-nums">
              In use ({group.inUse.length})
            </h4>
            {group.inUse.length === 0 ? (
              <div className="text-xs text-on-surface-variant/60">None</div>
            ) : (
              <div className="space-y-2">
                {group.inUse.map((item) => {
                  const key = `${group.projectId}:u:${item.index}`;
                  const meta: string[] = [];
                  if (item.auto !== null) meta.push(`learned by itself, seen ${item.auto} times`);
                  if (item.seenAgain > 0) meta.push(`seen again since it is used: ${item.seenAgain}`);
                  return (
                    <div key={key} className="rounded-lg border border-white/10 p-3 space-y-2">
                      <div className="text-sm text-on-surface">{stripBullet(item.text)}</div>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="text-xs text-on-surface-variant tabular-nums">
                          {meta.join(" · ")}
                        </div>
                        <button
                          type="button"
                          className={BTN}
                          disabled={busy}
                          onClick={() => remove.mutate({ key, projectId: group.projectId, index: item.index, line: item.text })}
                        >
                          Remove
                        </button>
                      </div>
                      {rowErrors[key] && (
                        <p role="alert" className="text-error text-xs">{rowErrors[key]}</p>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </section>
      ))}
    </div>
  );
}

import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { api } from "../../lib/api.js";
import { ContextMenu, type MenuItemSpec } from "../ContextMenu.js";
import { keepEffort, QUIET_SELECT } from "../EffortSelect.js";
import { splitEffort, type ChatSession, type ModelOption } from "../../api/chat.js";
import type { Project } from "../../api/types.js";

const selectClass = "h-9 min-w-0 px-3 rounded-lg bg-surface-container-high border border-white/10 text-sm text-on-surface";

export function ModelSelect({ options, value, onChange, id }: { options: ModelOption[]; value: string; onChange: (v: string) => void; id?: string }) {
  const bare = splitEffort(value).model ?? value;
  return (
    <select id={id} aria-label="Agent" value={bare} onChange={(e) => {
      const next = e.target.value;
      const nextOpt = options.find((o) => o.value === next);
      onChange(keepEffort(value, next, nextOpt?.efforts));
    }} className={QUIET_SELECT}>
      {options.map((o) => <option key={o.value} value={o.value}>{o.label}{o.tools ? "" : " (no tools)"}</option>)}
    </select>
  );
}

export type ChatActions = {
  rename: (s: ChatSession, title: string) => void;
  move: (s: ChatSession, projectId: string | null) => void;
  remove: (s: ChatSession) => Promise<void>;
};

export type Editing = { id: string; what: "rename" | "move" } | null;

export function menuItems(s: ChatSession, edit: (e: Editing) => void, remove: ChatActions["remove"]): MenuItemSpec[] {
  return [
    { key: "rename", label: "Rename", onSelect: () => edit({ id: s.id, what: "rename" }) },
    { key: "move", label: "Move to project", onSelect: () => edit({ id: s.id, what: "move" }) },
    {
      key: "delete", label: "Delete", danger: true,
      onSelect: () => remove(s),
    },
  ];
}

export function RenameInput({ session: s, onDone }: { session: ChatSession; onDone: (title: string | null) => void }) {
  const [value, setValue] = useState(s.title);
  return (
    <input autoFocus aria-label={`Rename ${s.title}`} maxLength={1000} value={value}
      onChange={(e) => setValue(e.target.value)}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter") { e.preventDefault(); onDone(value.trim()); }
        if (e.key === "Escape") { e.preventDefault(); onDone(null); }
      }}
      onBlur={() => onDone(value.trim())}
      className="w-full min-w-0 h-8 rounded-lg bg-surface-container-highest text-on-surface px-2 text-sm border border-white/20" />
  );
}

export function MoveSelect({ session: s, projects, onDone }: { session: ChatSession; projects: Project[]; onDone: (projectId: string | null | undefined) => void }) {
  return (
    <select autoFocus aria-label={`Move ${s.title} to project`} value={s.projectId ?? ""} className={`${selectClass} w-full h-8`}
      onChange={(e) => onDone(e.target.value || null)}
      onBlur={() => onDone(undefined)}
      onKeyDown={(e) => { if (e.key === "Escape") onDone(undefined); }}>
      <option value="">No project</option>
      {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
    </select>
  );
}

type PanelButton = { open: boolean; onToggle: () => void; buttonRef?: React.RefObject<HTMLButtonElement | null> };

export function ChatHeader({ session: s, projects, omitted, actions, onChats, files, graph, panelOpen }: {
  session: ChatSession | undefined;
  projects: Project[];
  omitted?: number;
  actions: ChatActions;
  onChats: () => void;
  files?: PanelButton;
  graph?: PanelButton;
  panelOpen?: boolean;
}) {
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState<Editing>(null);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [webOpen, setWebOpen] = useState(false);
  const [trustBusy, setTrustBusy] = useState(false);
  const [trustError, setTrustError] = useState("");
  const webBtnRef = useRef<HTMLButtonElement>(null);
  const wasWebOpen = useRef(false);
  const wasPanelOpen = useRef(false);

  useEffect(() => {
    setWebOpen(false);
    setTrustError("");
  }, [s?.id]);

  useEffect(() => {
    if (!webOpen && wasWebOpen.current) webBtnRef.current?.focus();
    wasWebOpen.current = webOpen;
  }, [webOpen]);

  // The buttons are not shown while the panel is open, so the focus can only go back once they are.
  useEffect(() => {
    if (wasPanelOpen.current && !panelOpen) files?.buttonRef?.current?.focus();
    wasPanelOpen.current = !!panelOpen;
  }, [panelOpen]);

  useEffect(() => {
    if (!webOpen) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); setWebOpen(false); } };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [webOpen]);

  const project = projects.find((p) => p.id === s?.projectId);
  const mine = editing && editing.id === s?.id ? editing.what : null;
  const foreign = s?.foreignRead;

  const liftTrust = async () => {
    if (!s) return;
    setTrustBusy(true);
    setTrustError("");
    try {
      await api.post(`/chat/sessions/${s.id}/trust`);
      setWebOpen(false);
      await queryClient.invalidateQueries({ queryKey: ["chat", "session", s.id] });
      void queryClient.invalidateQueries({ queryKey: ["chat", "questions", s.id] });
      void queryClient.invalidateQueries({ queryKey: ["chat", "sessions"] });
    } catch (e: any) {
      setTrustError(e?.message || "Failed to trust this chat");
    } finally {
      setTrustBusy(false);
    }
  };

  return (
    <header className={`h-14 shrink-0 flex items-center gap-3 px-4 border-b border-white/10 ${s ? "" : "min-[1100px]:hidden"}`}>
      <button type="button" onClick={onChats} className="min-[1100px]:hidden h-9 px-3 rounded-lg bg-surface-container-high border border-white/10 text-sm">Chats</button>
      <div className="flex-1 min-w-0">
        {!s ? null : mine === "rename" ? (
          <RenameInput session={s} onDone={(t) => { setEditing(null); if (t) actions.rename(s, t); }} />
        ) : mine === "move" ? (
          <MoveSelect session={s} projects={projects} onDone={(p) => { setEditing(null); if (p !== undefined) actions.move(s, p); }} />
        ) : (
          <>
            <h2 className="text-[15px] font-semibold leading-5 truncate">
              <button type="button" title="Rename" className="max-w-full truncate" onClick={() => setEditing({ id: s.id, what: "rename" })}>{s.title}</button>
            </h2>
            <p className="text-xs text-outline truncate">
              {project ? [project.name, project.repoPath].filter(Boolean).join(", ") : "No project"}
              {omitted ? <span className="ml-3">{omitted} older messages are not sent</span> : null}
            </p>
          </>
        )}
      </div>
      {s && (
        <>
          {foreign && (
            <div className="relative">
              <button
                ref={webBtnRef}
                type="button"
                aria-expanded={webOpen}
                onClick={() => { setWebOpen((v) => !v); setTrustError(""); }}
                className="inline-flex items-center gap-2 h-9 px-3 rounded-lg bg-surface-container-high border border-white/10 text-xs text-on-surface hover:bg-surface-container-highest"
              >
                <span aria-hidden="true" className="size-2 rounded-full bg-primary-fixed-dim" />
                Read from the web
              </button>
              {webOpen && (
                <div role="dialog" aria-label="Read from the web" className="absolute right-0 top-11 z-50 w-72 rounded-xl border border-white/10 bg-surface-container p-3 space-y-2">
                  <ul className="space-y-1 text-xs font-mono text-on-surface-variant">
                    {foreign.origins.map((o) => <li key={o} className="truncate">{o}</li>)}
                  </ul>
                  <button
                    type="button"
                    disabled={trustBusy}
                    onClick={() => void liftTrust()}
                    className="h-9 px-3 rounded-lg bg-surface-container-high border border-white/10 text-sm text-on-surface hover:bg-surface-container-highest disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    Trust this chat again
                  </button>
                  {trustError && <p role="alert" className="text-error text-xs">{trustError}</p>}
                </div>
              )}
            </div>
          )}
          {!panelOpen && ([["Files", files], ["Graph", graph]] as const).map(([name, b]) => b && (
            <button key={name} ref={b.buttonRef} type="button" aria-label={name} aria-expanded={b.open} onClick={b.onToggle}
              className={`h-9 px-3 shrink-0 rounded-lg border text-sm transition-colors duration-150 ${
                b.open
                  ? "bg-surface-container-highest border-white/20 text-on-surface"
                  : "bg-surface-container-high border-white/10 text-on-surface-variant hover:text-on-surface hover:bg-surface-container-highest"
              }`}>
              {name}
            </button>
          ))}
          <button type="button" aria-label="Chat actions" className="h-9 w-9 shrink-0 flex items-center justify-center rounded-lg text-outline hover:text-on-surface"
            onClick={(e) => { const r = e.currentTarget.getBoundingClientRect(); setMenu({ x: r.right - 260, y: r.bottom }); }}>
            <span aria-hidden="true" className="material-symbols-outlined text-[18px]">more_vert</span>
          </button>
          {menu && <ContextMenu items={menuItems(s, setEditing, actions.remove)} {...menu} label="Chat actions" onClose={() => setMenu(null)} />}
        </>
      )}
    </header>
  );
}

import { useEffect, useRef, useState, type RefObject } from "react";
import { keepPreviousData, useInfiniteQuery } from "@tanstack/react-query";
import { ContextMenu } from "../ContextMenu.js";
import { listSessions, splitEffort, type ListedSession, type ModelOption } from "../../api/chat.js";
import type { Project } from "../../api/types.js";
import { menuItems, MoveSelect, RenameInput, type ChatActions, type Editing } from "./ChatHeader.js";

// ponytail: what was seen lives for this app run only; store it if the dot must survive a restart.
const seen = new Map<string, string>();

const stamp = (s: ListedSession) => s.updatedAt ?? s.createdAt;

function group(date: Date, now = new Date()) {
  const day = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const age = Math.round((day(now) - day(date)) / 86_400_000);
  return age <= 0 ? "Today" : age === 1 ? "Yesterday" : age < 7 ? "Last 7 days" : "Older";
}

const shortTime = (d: Date) =>
  group(d) === "Today"
    ? d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })
    : d.toLocaleDateString("en-GB", { day: "numeric", month: "short" });

const dayLabel = (d: Date) => {
  const g = group(d);
  return g === "Today" ? `Today ${shortTime(d)}` : `${g}, ${shortTime(d)}`;
};

const stampMs = (s: ListedSession) => Date.parse(stamp(s)) || 0;
const stateRank = (s: ListedSession) => (s.state === "needs" ? 0 : s.state === "works" || s.running ? 1 : 2);

export function ChatList({ openId, activeProjectId, projects, options, actions, onOpen, open, onClose, searchRef }: {
  openId: string | null;
  activeProjectId: string | null;
  projects: Project[];
  options: ModelOption[];
  actions: ChatActions;
  onOpen: (id: string | null) => void;
  open: boolean;
  onClose: () => void;
  searchRef?: RefObject<HTMLInputElement | null>;
}) {
  const [search, setSearch] = useState("");
  const [q, setQ] = useState("");
  const [wide, setWide] = useState(false);
  const [editing, setEditing] = useState<Editing>(null);
  const [menu, setMenu] = useState<{ s: ListedSession; x: number; y: number } | null>(null);
  const [folded, setFolded] = useState<Record<string, boolean>>({});
  const nav = useRef<HTMLElement>(null);

  useEffect(() => { setWide(false); }, [activeProjectId]);

  useEffect(() => {
    const t = setTimeout(() => setQ(search.trim().length >= 2 ? search.trim() : ""), 250);
    return () => clearTimeout(t);
  }, [search]);

  useEffect(() => {
    if (!open) return;
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [open, onClose]);

  const scope = wide ? null : activeProjectId;
  const query = useInfiniteQuery({
    queryKey: ["chat", "sessions", q, scope],
    queryFn: ({ pageParam }) => listSessions(q, pageParam, scope),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => (last.more && last.sessions.length ? stamp(last.sessions[last.sessions.length - 1]) : undefined),
    placeholderData: keepPreviousData,
    refetchInterval: (state) => (state.state.data?.pages.some((p) => p.sessions.some((s) => s.running)) ? 5000 : false),
  });

  const all = query.data?.pages.flatMap((p) => p.sessions ?? []) ?? [];
  const sessions = all.filter((s) => !scope || !s.projectId || s.projectId === scope || s.id === openId);
  for (const s of all) {
    if (s.id === openId) seen.set(s.id, stamp(s));
    else if (!seen.has(s.id)) seen.set(s.id, s.running ? "" : stamp(s));
  }

  const move = (e: React.KeyboardEvent) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const rows = Array.from(nav.current!.querySelectorAll<HTMLButtonElement>("[data-row]"));
    const at = rows.indexOf(document.activeElement as HTMLButtonElement);
    const next = rows[at < 0 ? 0 : at + (e.key === "ArrowDown" ? 1 : -1)];
    if (next) { e.preventDefault(); next.focus(); }
  };

  const projectName = (pid?: string | null) => projects.find((p) => p.id === pid)?.name ?? "No project";
  const openProjectId = openId ? sessions.find((s) => s.id === openId)?.projectId ?? null : null;

  const grouped = q
    ? []
    : Array.from(
        sessions.reduce((map, s) => {
          const pid = s.projectId ?? "";
          const list = map.get(pid);
          if (list) list.push(s);
          else map.set(pid, [s]);
          return map;
        }, new Map<string, ListedSession[]>()),
      )
        .map(([pid, items]) => ({
          pid,
          name: projectName(pid || null),
          newest: Math.max(...items.map(stampMs)),
          needsAny: items.some((s) => s.state === "needs"),
          items: [...items].sort((a, b) => stateRank(a) - stateRank(b) || stampMs(b) - stampMs(a)),
        }))
        .sort((a, b) => {
          if (a.pid === "" && b.pid !== "") return 1;
          if (b.pid === "" && a.pid !== "") return -1;
          if (openProjectId && a.pid === openProjectId && b.pid !== openProjectId) return -1;
          if (openProjectId && b.pid === openProjectId && a.pid !== openProjectId) return 1;
          return b.newest - a.newest;
        });

  const renderRow = (s: ListedSession, showProject: boolean) => {
    const date = new Date(stamp(s));
    const model = splitEffort(s.model).model ?? s.model;
    const agent = (options.find((o) => o.value === model || o.value.endsWith(`::${model}`))?.value ?? model).split("::")[0];
    const meta = showProject ? `${projectName(s.projectId)}, ${agent}, ${shortTime(date)}` : `${agent}, ${dayLabel(date)}`;
    const needs = s.state === "needs"; // a turn that waits for an answer runs, too
    const works = !needs && (s.state === "works" || s.running);
    const unread = s.id !== openId && !works && !needs && s.last === "assistant" && stamp(s) > (seen.get(s.id) ?? "");
    const what = editing?.id === s.id ? editing.what : null;
    return (
      <div key={s.id} className={`group relative h-12 py-1.5 rounded-lg ${s.id === openId ? "bg-surface-container-high" : "hover:bg-surface-container"}`}
        onContextMenu={(e) => { e.preventDefault(); setMenu({ s, x: e.clientX, y: e.clientY }); }}>
        {what === "rename" ? (
          <div className="h-full flex items-center px-2"><RenameInput session={s} onDone={(t) => { setEditing(null); if (t) actions.rename(s, t); }} /></div>
        ) : what === "move" ? (
          <div className="h-full flex items-center px-2">
            <MoveSelect session={s} projects={projects} onDone={(p) => { setEditing(null); if (p !== undefined) actions.move(s, p); }} />
          </div>
        ) : (
          <>
            <button type="button" data-row aria-current={s.id === openId || undefined} onClick={() => onOpen(s.id)} title={s.title}
              className="w-full h-full text-left pl-2 pr-9 rounded-lg">
              <span className="block truncate text-sm font-medium">{s.title}</span>
              <span className="block truncate text-xs text-outline">{meta}</span>
            </button>
            {works && <span role="status" aria-label="Answer running" className="absolute right-3 bottom-2 size-3 rounded-full border border-outline border-t-transparent animate-spin motion-reduce:animate-none" />}
            {needs && <span role="status" aria-label="Needs you" className="absolute right-3 bottom-2.5 size-2 rounded-full bg-primary-fixed-dim" />}
            {unread && <span role="status" aria-label="New answer" className="absolute right-3 bottom-2.5 size-2 rounded-full bg-on-surface-variant" />}
            <button type="button" aria-label={`Actions for ${s.title}`}
              onClick={(e) => { const r = e.currentTarget.getBoundingClientRect(); setMenu({ s, x: r.right, y: r.bottom }); }}
              className="absolute top-1 right-1 h-6 w-7 flex items-center justify-center text-outline hover:text-on-surface opacity-0 group-hover:opacity-100 focus:opacity-100">
              <span aria-hidden="true" className="material-symbols-outlined text-[18px]">more_vert</span>
            </button>
          </>
        )}
      </div>
    );
  };

  return (
    <>
      {open && <div className="absolute inset-0 z-30 bg-black/50 min-[1100px]:hidden" data-testid="chat-drawer-backdrop" onClick={onClose} />}
      <nav ref={nav} aria-label="Chats" onKeyDown={move}
        className={`${open ? "flex absolute inset-y-0 left-0 z-40" : "hidden"} min-[1100px]:flex min-[1100px]:static w-[280px] shrink-0 flex-col border-r border-white/10 bg-background`}>
        <div className="p-3 space-y-2">
          <button type="button" onClick={() => onOpen(null)} className="w-full h-9 rounded-lg bg-surface-container-high border border-white/10 text-sm">New chat</button>
          <input ref={searchRef} type="search" aria-label="Search chats" placeholder="Search chats" value={search} onChange={(e) => setSearch(e.target.value)}
            className="w-full h-9 rounded-lg bg-surface-container border border-white/10 px-3 text-sm" />
        </div>
        <div className="flex-1 overflow-y-auto px-2 pb-2">
          {query.isPending && <p className="px-2 text-xs text-outline">Loading...</p>}
          {query.isError && !all.length && <p className="px-2 text-xs text-error">{(query.error as Error).message}</p>}
          {query.data && !sessions.length && (
            <div className="px-2 space-y-1">
              <p className="text-xs text-outline">
                {scope
                  ? `${q ? "No chat found" : "No chats yet"} in ${projectName(scope)}`
                  : (q ? "No chat found" : "No chats yet")}
              </p>
              {activeProjectId && !wide && (
                <button type="button" onClick={() => setWide(true)} className="text-xs text-on-surface-variant underline hover:text-on-surface">
                  Search in all projects
                </button>
              )}
            </div>
          )}
          {q ? sessions.map((s) => renderRow(s, true)) : grouped.map((g) => {
            const isFolded = !!folded[g.pid];
            return (
              <div key={g.pid || "__none__"}>
                <h3>
                  <button
                    type="button"
                    aria-expanded={!isFolded}
                    onClick={() => setFolded((prev) => ({ ...prev, [g.pid]: !prev[g.pid] }))}
                    className="w-full flex items-center justify-between gap-2 px-2 pt-3 pb-1 text-left text-xs font-semibold text-outline hover:text-on-surface"
                  >
                    <span className="truncate">{g.name}{isFolded ? ` (${g.items.length})` : ""}</span>
                    {isFolded && g.needsAny && (
                      <span role="status" aria-label="Needs you" className="size-2 shrink-0 rounded-full bg-primary-fixed-dim" />
                    )}
                  </button>
                </h3>
                {!isFolded && g.items.map((s) => renderRow(s, false))}
              </div>
            );
          })}
          {query.hasNextPage && (
            <button type="button" onClick={() => void query.fetchNextPage()} disabled={query.isFetchingNextPage}
              className="w-full h-9 mt-2 text-xs text-on-surface-variant hover:text-on-surface">Load older</button>
          )}
        </div>
        {menu && <ContextMenu items={menuItems(menu.s, setEditing, actions.remove)} x={menu.x} y={menu.y} label={`Actions for ${menu.s.title}`} onClose={() => setMenu(null)} />}
      </nav>
    </>
  );
}

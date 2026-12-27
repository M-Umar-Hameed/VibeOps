import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { api } from "../lib/api.js";
import { useProject } from "../context/project.js";
import { FilePaths, go, Markdown } from "../components/Markdown.js";
import { AgentSetupLink } from "../components/AgentSetupLink.js";
import {
  MODEL_KEY, TICKET_DRAFT_KEY, MESSAGE_MAX, modelOptions, resolveModel, splitEffort,
  type BuildRun, type ChatMessage, type ChatSession, type CopyState, type FileTree, type Freedom, type Proposal, type Question, type RosterEntry, type SessionDetail,
} from "../api/chat.js";
import { ChatList } from "../components/chat/ChatList.js";
import { ChatHeader, ModelSelect, type ChatActions } from "../components/chat/ChatHeader.js";
import { AgentMessage, UserMessage, splitImages, stepsOf } from "../components/chat/Message.js";
import { Steps } from "../components/chat/Steps.js";
import { Composer, FreedomSelect, takenBack } from "../components/chat/Composer.js";
import { NewChat } from "../components/chat/NewChat.js";
import { EffortSelect, isEffortError, QUIET_SELECT } from "../components/EffortSelect.js";
import { ContextRing } from "../components/chat/ContextRing.js";
import { SummaryLine } from "../components/chat/SummaryLine.js";
import { RunningInfoLine } from "../components/chat/InfoLine.js";
import { button, Card, done, ProposalCard } from "../components/chat/ProposalCard.js";
import { BuildResult } from "../components/chat/BuildLine.js";
import { QuestionList } from "../components/chat/QuestionCard.js";
import { AnswerChangedLine, WorkLine } from "../components/chat/WorkLine.js";
import { PrLine } from "../components/chat/PrLine.js";
import { ProgramLine } from "../components/chat/ProgramLine.js";
import { PreviewView } from "../components/chat/PreviewView.js";
import { useOwnOrigins, usePrograms } from "../components/chat/usePrograms.js";
import { previewUrl } from "../lib/preview-address.js";
import { ScheduleForm, ScheduleLine, type ScheduleSaveValues } from "../components/chat/ScheduleLine.js";
import { FilePanel, getPanelState, setPanelState } from "../components/chat/FilePanel.js";
import { TurnGraph } from "../components/chat/TurnGraph.js";
import { waitingStepIds, type GraphNode, type GraphRun } from "../components/chat/layoutGraph.js";
import { BTN } from "../lib/ui.js";
import { SELECTED_TICKET_KEY } from "./forge/types.js";
import { dropDraft, getDraft, nextKey, patchDraft, postMessage, useDraft, useDraftView, useLiveText, useTurn, startEdit, endEdit, type Outgoing } from "../components/chat/useTurn.js";

function LiveText({ turn }: { turn: string | null }) {
  const text = useLiveText(turn);
  return text ? <Markdown text={text} /> : null;
}

function ChatScheduleForm({ chat, freedom, openerRef, onCancel, onSave }: {
  chat: string;
  freedom: Freedom;
  openerRef: RefObject<HTMLButtonElement | null>;
  onCancel: () => void;
  onSave: (values: ScheduleSaveValues) => Promise<void>;
}) {
  const { text } = useDraft(chat);
  return <ScheduleForm text={text} freedom={freedom} openerRef={openerRef} onCancel={onCancel} onSave={onSave} />;
}

// The open chat is the address (/chat?s=<id>), so reload, Back and links work.
function useOpenChat() {
  const router = useRouter({ warn: false });
  const subscribe = useCallback((changed: () => void) => {
    const off = router?.history.subscribe(changed);
    window.addEventListener("popstate", changed);
    return () => { off?.(); window.removeEventListener("popstate", changed); };
  }, [router]);
  return useSyncExternalStore(subscribe, () =>
    new URLSearchParams(router ? router.history.location.search : window.location.search).get("s"));
}

const openChat = (id: string | null) => go(id ? `/chat?s=${encodeURIComponent(id)}` : "/chat");

type Decision = "once" | "chat" | "always" | "deny";
const DECIDED: Record<Decision, string> = { once: "Allowed once on", chat: "Allowed in this chat on", always: "Always allowed on", deny: "Denied on" };
const NO_EXTENSION = /no browser extension is connected/;

export function ChatScreen() {
  const queryClient = useQueryClient();
  const { activeProjectId, projects } = useProject();
  const sid = useOpenChat();
  const key = sid ?? "new";
  const draft = useDraftView(key);
  const [drawer, setDrawer] = useState(false);
  const closeDrawer = useCallback(() => setDrawer(false), []);
  const [decided, setDecided] = useState<Map<string, Decision>>(new Map());
  const [busy, setBusy] = useState(false);
  const [effortError, setEffortError] = useState("");
  const [freedomError, setFreedomError] = useState("");
  const [older, setOlder] = useState<{ sid: string; messages: ChatMessage[]; more: boolean } | null>(null);
  const [panel, setPanel] = useState(() => (sid ? getPanelState(sid) : { open: false, wide: false }));
  const [panelView, setPanelView] = useState<"files" | "changes" | "preview" | "graph">("files");
  const [previewName, setPreviewName] = useState<string | null>(null);
  const [openFile, setOpenFile] = useState<{ path: string; line?: number } | null>(null);
  const [openStep, setOpenStep] = useState<{ messageId: string; stepId: number } | null>(null);
  const [deleteAsk, setDeleteAsk] = useState<{ session: ChatSession; files: number; running: boolean; busy: boolean; error: string } | null>(null);
  const [retryAsk, setRetryAsk] = useState<{ from: string; body: string; files: number } | null>(null);
  const [scheduleOpen, setScheduleOpen] = useState(false);
  const sendLaterRef = useRef<HTMLButtonElement>(null);
  const deleteOpenerRef = useRef<HTMLElement | null>(null);
  const filesBtnRef = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const chatSearchRef = useRef<HTMLInputElement>(null);
  const liveSteps = useRef<{ sid: string | null; open: boolean; detail: number | null } | null>(null);

  useEffect(() => {
    setPanel(sid ? getPanelState(sid) : { open: false, wide: false });
    setPanelView("files");
    setPreviewName(null);
    setOpenFile(null);
    setOpenStep(null);
    liveSteps.current = null;
  }, [sid]);

  const updatePanel = useCallback((patch: Partial<{ open: boolean; wide: boolean }>) => {
    if (!sid) return;
    setPanel((prev) => {
      const next = { ...prev, ...patch };
      setPanelState(sid, next);
      return next;
    });
  }, [sid]);

  // One button per view; the one that is open closes the panel.
  const togglePanel = (view: "files" | "graph") => {
    const isSame = view === "graph" ? panelView === "graph" : panelView === "files" || panelView === "changes";
    const shown = panel.open && isSame;
    if (!shown) setPanelView(view);
    updatePanel({ open: !shown });
  };

  const openPreview = useCallback((name: string) => {
    setPreviewName(name);
    setPanelView("preview");
    updatePanel({ open: true });
  }, [updatePanel]);

  const panelClosed = useRef(false);
  const closePanel = useCallback(() => { panelClosed.current = true; updatePanel({ open: false }); }, [updatePanel]);

  const rosterQ = useQuery<RosterEntry[]>({
    queryKey: ["chat", "models"],
    queryFn: () => api.get("/chat/models") as Promise<RosterEntry[]>,
  });
  const roster = rosterQ.data ?? [];
  const options = modelOptions(roster);

  const detailQuery = useQuery<SessionDetail>({
    queryKey: ["chat", "session", sid],
    queryFn: () => api.get(`/chat/sessions/${sid}`) as Promise<SessionDetail>,
    enabled: !!sid,
    refetchOnMount: "always",
  });
  const detail = sid ? detailQuery.data : undefined;
  const session = detail?.session;

  const copyQuery = useQuery<CopyState>({
    queryKey: ["chat", "copy", sid],
    queryFn: () => api.get(`/chat/sessions/${sid}/copy`) as Promise<CopyState>,
    enabled: !!sid,
  });

  const rewindQuery = useQuery<{ files: number; restorable: boolean }>({
    queryKey: ["chat", "copy-rewind", sid, draft.replaceFrom],
    queryFn: () => api.get(`/chat/sessions/${sid}/copy/rewind?from=${encodeURIComponent(draft.replaceFrom!)}`) as Promise<{ files: number; restorable: boolean }>,
    enabled: !!sid && !!draft.replaceFrom && !!copyQuery.data?.exists,
  });

  useEffect(() => {
    if (!deleteAsk) {
      if (deleteOpenerRef.current?.isConnected && document.activeElement === document.body) {
        deleteOpenerRef.current.focus();
      }
      return;
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !deleteAsk.busy) setDeleteAsk(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [deleteAsk]);

  useEffect(() => {
    if (!retryAsk) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setRetryAsk(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [retryAsk]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || !e.shiftKey || e.altKey) return;
      const k = e.key.toLowerCase();
      if (k === "o") {
        e.preventDefault();
        openChat(null);
      } else if (k === "f") {
        e.preventDefault();
        setDrawer(true);
        requestAnimationFrame(() => chatSearchRef.current?.focus());
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const hasProject = !!sid && !!session?.projectId;
  const treeQuery = useQuery<FileTree>({
    queryKey: ["chat", "copy", sid, "tree"],
    queryFn: () => api.get(`/chat/sessions/${sid}/files`) as Promise<FileTree>,
    enabled: hasProject,
    placeholderData: (prev, prevQuery) => (prevQuery?.queryKey[2] === sid ? prev : undefined),
  });

  const fileSet = useMemo(() => new Set(treeQuery.data?.files ?? []), [treeQuery.data?.files]);
  const openFileInPanel = useCallback((path: string, line?: number) => {
    if (!sid) return;
    updatePanel({ open: true });
    setPanelView("files");
    setOpenFile({ path, line });
  }, [sid, updatePanel]);

  const filePathsCtx = useMemo(
    () => (hasProject && fileSet.size ? { files: fileSet, open: openFileInPanel } : null),
    [hasProject, fileSet, openFileInPanel],
  );

  const askAboutLines = useCallback((quote: string) => {
    patchDraft(key, (d) => ({ text: [d.text, quote].filter(Boolean).join("\n\n") }));
    document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')?.focus();
  }, [key]);

  useEffect(() => {
    if (!hasProject) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "p") {
        e.preventDefault();
        updatePanel({ open: true });
        setPanelView("files");
        requestAnimationFrame(() => searchRef.current?.focus());
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [hasProject, updatePanel]);

  const lastUsed = localStorage.getItem(MODEL_KEY);
  const model = resolveModel(options, draft.model, session?.model, lastUsed)?.value ?? "";
  const chosenOpt = options.find((o) => o.value === (splitEffort(model).model ?? model));
  const chosenLevels = chosenOpt?.levels;
  const pickAllowedLevel = (f: Freedom, levels?: Freedom[]): Freedom =>
    levels?.length && !levels.includes(f) ? levels[levels.length - 1] : f;
  const newProject = draft.project ?? activeProjectId ?? "";
  const newFreedom: Freedom = newProject ? pickAllowedLevel(draft.freedom ?? "ask", chosenLevels) : "read";

  const latestNotSent = draft.notSent.at(-1);
  useEffect(() => {
    if (latestNotSent && isEffortError(latestNotSent.error)) setEffortError(latestNotSent.error);
  }, [latestNotSent?.key]);
  useEffect(() => { setEffortError(""); setFreedomError(""); setScheduleOpen(false); setRetryAsk(null); }, [key]);

  const refresh = (id: string) =>
    queryClient.invalidateQueries({ queryKey: ["chat", "session", id], refetchType: "all" }, { throwOnError: true });
  const refreshList = () => queryClient.invalidateQueries({ queryKey: ["chat", "sessions"] });

  const turn = sid ? draft.turn ?? (detail?.running ? detail.turn ?? null : null) : null;
  const { live, lost } = useTurn(sid, turn, async (id, ended) => {
    await refresh(id);
    patchDraft(id, (d) => (d.turn === ended || !d.turn ? { turn: undefined, stopping: false } : {}));
    void queryClient.invalidateQueries({ queryKey: ["chat", "pr", id] });
    void queryClient.invalidateQueries({ queryKey: ["chat", "copy", id] });
    void queryClient.invalidateQueries({ queryKey: ["chat", "publish", id] });
    void refreshList();
  });
  const pending = !!draft.sending || !!turn;
  const prevPending = useRef(false);
  if (pending && !prevPending.current) liveSteps.current = null;
  prevPending.current = pending;

  const create = async (out: Outgoing) => {
    const chosenOptForCreate = resolveModel(options, getDraft("new").model, lastUsed);
    const chosen = chosenOptForCreate?.value ?? "";
    const projectId = getDraft("new").project ?? activeProjectId ?? "";
    const freedom = projectId ? pickAllowedLevel(getDraft("new").freedom ?? "ask", chosenOptForCreate?.levels) : undefined; // what the select shows
    patchDraft("new", { sending: out });
    let made: ChatSession;
    try {
      made = (await api.post("/chat/sessions", {
        ...(chosen ? { model: chosen } : {}),
        projectId: projectId || null,
        ...(freedom ? { freedom } : {}),
      })) as ChatSession;
    } catch (e: any) {
      const msg = e.message || "Failed to create the chat";
      if (isEffortError(msg)) setEffortError(msg);
      patchDraft("new", (d) => ({ sending: undefined, notSent: [...d.notSent, { ...out, error: msg }] }));
      return;
    }
    const waiting = getDraft("new");
    patchDraft(made.id, { sending: out, model: chosen || undefined, queue: waiting.queue, text: waiting.text, files: waiting.files });
    dropDraft("new");
    openChat(made.id);
    void postMessage(queryClient, made.id, out, chosen);
  };

  // "Plan first" is offered only where the chat can change something.
  const planable = (sid ? (session?.projectId ? session.freedom : "read") : newFreedom) !== "read";

  // Every message goes through here: typed, starter, grant answer, retry.
  const send = (body: string, replaceFrom?: string, chosen = model, plan?: boolean) => {
    const out: Outgoing = { key: nextKey(), body, replaceFrom, model: chosen || undefined, ...(plan ? { plan: true } : {}) };
    const d = getDraft(key);
    if (d.sending || (sid && (turn || d.queue.length))) patchDraft(key, { queue: [...d.queue, out] });
    else if (sid) void postMessage(queryClient, sid, out, chosen);
    else void create(out);
  };

  // A resend replaced part of the chat: the older pages on screen are stale.
  const replaced = useRef(false);
  useEffect(() => {
    if (draft.sending) replaced.current = !!draft.sending.replaceFrom;
    else if (replaced.current) { replaced.current = false; setOlder(null); }
  }, [draft.sending]);

  const submit = () => {
    const d = getDraft(key);
    const body = [d.text.trimEnd(), ...d.files.map((f) => f.markdown)].filter(Boolean).join("\n\n");
    if (!body.trim()) return;
    if (body.length > MESSAGE_MAX) {
      patchDraft(key, { fileError: `The message is ${body.length} characters long, the limit is ${MESSAGE_MAX}. Shorten it or remove a file.` });
      return;
    }
    if (d.replaceFrom) endEdit(key);
    else patchDraft(key, { text: "", files: [] });
    patchDraft(key, { fileError: undefined, plan: false });
    send(body, d.replaceFrom, model, planable && !!d.plan);
  };

  const server = detail?.messages ?? [];
  const messages = [...(older?.sid === sid && older ? older.messages : []), ...server];
  // While a turn runs, its stored row is incomplete; the live view stands in for it.
  if (pending && messages[messages.length - 1]?.role === "assistant" && !draft.sending) messages.pop();
  if (draft.sending) {
    const cut = messages.findIndex((m) => m.id === draft.sending!.replaceFrom);
    if (cut >= 0) messages.length = cut;
    if (detail?.running && messages[messages.length - 1]?.role === "assistant") messages.pop();
    const stored = detail?.running && messages[messages.length - 1]?.body === draft.sending.body;
    if (!stored) messages.push({ id: `sending-${draft.sending.key}`, role: "user", body: draft.sending.body, createdAt: "" });
  }

  const stop = async () => {
    if (!sid) return;
    patchDraft(sid, { stopping: true, error: undefined });
    try {
      const res = (await api.post(`/chat/sessions/${sid}/stop`)) as { stopped?: boolean };
      if (!res?.stopped) patchDraft(sid, { stopping: false });
    } catch (e: any) {
      patchDraft(sid, { stopping: false, stopError: true, error: e.message || "Failed to stop" });
    }
  };

  const edit = (m: ChatMessage) => {
    const { text, images } = splitImages(m.body);
    startEdit(key, m.id, text, images.map((i) => ({ id: i.markdown, name: i.name, markdown: i.markdown })), messages[messages.indexOf(m) + 1]?.meta?.plan);
  };
  const lastUser = [...messages].reverse().find((m) => m.role === "user" && m.createdAt);

  const makeTicket = (m: ChatMessage) => {
    const title = m.body.split("\n").map((l) => l.replace(/^[\s#>*`-]+|[*`]+$/g, "").trim()).find(Boolean)?.slice(0, 80) ?? "From chat";
    // Lines that give a Forge run more rights come from the owner only (stripGateDirectives in src/forge/policy.ts).
    const body = m.body.replace(/^[^\S\r\n]*(?:(?:GATE-OVERRIDE|ALLOW-PROTECTED|ALLOW-FILES|ALLOW-COMMAND|EXPORT-TO|EVIDENCE):.*|FAST-PATH[^\S\r\n]*)$/gim, "");
    sessionStorage.setItem(TICKET_DRAFT_KEY, `${title}\n\n${body}`);
    go("/create");
  };

  const answer = async (m: ChatMessage, index: number, accept: boolean, build = false) => {
    setBusy(true);
    patchDraft(key, { error: undefined });
    try {
      const p = (await api.post(`/chat/messages/${m.id}/proposals/${index}`, build ? { accept, build: true } : { accept })) as Proposal;
      queryClient.setQueryData<SessionDetail>(["chat", "session", sid], (old) => old && {
        ...old,
        messages: old.messages.map((x) => (x.id === m.id && x.meta
          ? { ...x, meta: { ...x.meta, proposals: x.meta.proposals?.map((y, i) => (i === index ? p : y)) } }
          : x)),
      });
    } catch (e: any) {
      patchDraft(key, { error: e.message || "Failed" });
      await refresh(sid!).catch(() => {});
    }
    setBusy(false);
  };

  // The origin comes from the server's refusal record, never from the reply text:
  // a page steering the agent cannot put in an origin the user did not see.
  const grant = async (mark: string, origin: string, how: Decision) => {
    patchDraft(key, { error: undefined });
    setBusy(true);
    try {
      if (how === "once") await api.post("/browser/grants/once", { origin, sessionId: sid });
      if (how === "chat") await api.post("/browser/grants/chat", { origin, sessionId: sid });
      if (how === "always") await api.post("/browser/grants", { origin });
    } catch (e: any) {
      patchDraft(key, { error: e.message || "Failed to grant" });
      setBusy(false);
      return;
    }
    setBusy(false);
    setDecided((d) => new Map(d).set(mark, how));
    send(how === "deny" ? `Denied browser actions on ${origin}. Do not retry it.` : `Allowed browser actions on ${origin} ${how === "chat" ? "in this chat" : how}. Continue.`);
  };

  const grants = (m: ChatMessage, isLast: boolean) =>
    [...new Set(stepsOf(m).map((s) => s.grantOrigin).filter(Boolean) as string[])].map((origin) => {
      const mark = `${m.id}\n${origin}`;
      const how = decided.get(mark);
      if (how) return <div key={origin}>{done(`${DECIDED[how]} ${origin}`)}</div>;
      if (!isLast) return null;
      const act = (label: string, choice: Decision) => (
        <button type="button" className={button} disabled={busy || pending} onClick={() => void grant(mark, origin, choice)}>{label}</button>
      );
      return (
        <Card key={origin} question={`Let the agent act on ${origin}?`}
          actions={<>{act("Allow once", "once")}{act("Allow in this chat", "chat")}{act("Always allow", "always")}{act("Deny", "deny")}</>} />
      );
    });

  // The extension is set up in Settings, on the tab of this computer.
  const connect = (m: ChatMessage, isLast: boolean) => isLast && stepsOf(m).some((s) => NO_EXTENSION.test(s.result ?? s.summary ?? "")) && (
    <Card key="connect" question="No browser is connected."
      actions={<button type="button" className={button} onClick={() => go("/settings?tab=node")}>Connect the browser</button>} />
  );

  const loadOlder = async () => {
    const first = messages[0];
    if (!sid || !first) return;
    try {
      const res = (await api.get(`/chat/sessions/${sid}?before=${first.id}`)) as SessionDetail;
      const have = older?.sid === sid ? older.messages : [];
      pinned.current = false;
      heightBefore.current = pane.current?.scrollHeight ?? null;
      setOlder({ sid, messages: [...res.messages, ...have], more: !!res.more });
    } catch (e: any) {
      patchDraft(sid, { error: e.message || "Failed to load" });
    }
  };

  const pane = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const [away, setAway] = useState(false);
  const toEnd = () => { pinned.current = true; setAway(false); if (pane.current) pane.current.scrollTop = pane.current.scrollHeight; };
  useEffect(() => { pinned.current = true; setAway(false); setDrawer(false); }, [sid]);
  // The pane shrinks when the input area grows, its content grows when pictures load.
  useEffect(() => {
    const el = pane.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const watch = new ResizeObserver(() => { if (pinned.current) el.scrollTop = el.scrollHeight; });
    watch.observe(el);
    if (el.firstElementChild) watch.observe(el.firstElementChild);
    return () => watch.disconnect();
  }, [sid]);
  const heightBefore = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (heightBefore.current !== null && pane.current) pane.current.scrollTop += pane.current.scrollHeight - heightBefore.current;
    heightBefore.current = null;
  }, [older]);
  useLayoutEffect(() => {
    if (pinned.current && pane.current) pane.current.scrollTop = pane.current.scrollHeight;
  }, [detail?.messages, live, pending, draft.sending, draft.notSent.length, sid]);

  const actions: ChatActions = {
    rename: async (s, title) => {
      if (title === s.title) return;
      try {
        await api.patch(`/chat/sessions/${s.id}`, { title });
      } catch (e: any) {
        patchDraft(key, { error: e.message || "Failed to rename chat" });
        return;
      }
      void refresh(s.id).catch(() => {});
      void refreshList();
    },
    move: async (s, projectId) => {
      try {
        await api.patch(`/chat/sessions/${s.id}`, { projectId });
      } catch (e: any) {
        patchDraft(key, { error: e.message || "Failed to move chat" });
        return;
      }
      void refresh(s.id).catch(() => {});
      void refreshList();
    },
    remove: async (s) => {
      deleteOpenerRef.current = document.activeElement as HTMLElement | null;
      let files = 0;
      let running = false;
      try {
        const [state, info] = await Promise.all([
          api.get(`/chat/sessions/${s.id}/copy`) as Promise<CopyState>,
          api.get(`/chat/sessions/${s.id}`) as Promise<SessionDetail>,
        ]);
        if (state?.exists) files = state.files.length;
        running = !!info?.running;
      } catch (e: any) {
        patchDraft(key, { error: e?.message || "Failed to check chat copy" });
        return;
      }
      setDeleteAsk({ session: s, files, running, busy: false, error: "" });
    },
  };

  const confirmDelete = async () => {
    if (!deleteAsk) return;
    const { session: s, files, running } = deleteAsk;
    setDeleteAsk((d) => (d ? { ...d, busy: true, error: "" } : null));
    try {
      if (running) {
        await api.post(`/chat/sessions/${s.id}/stop`);
        const deadline = Date.now() + 15_000;
        while (true) {
          const info = (await api.get(`/chat/sessions/${s.id}`)) as SessionDetail;
          if (!info?.running) break;
          if (Date.now() >= deadline) throw new Error("The answer did not stop in time");
          await new Promise((r) => setTimeout(r, 500));
        }
      }
      await api.del(files > 0 ? `/chat/sessions/${s.id}?discardCopy=1` : `/chat/sessions/${s.id}`);
      dropDraft(s.id);
      setDeleteAsk(null);
      if (sid === s.id) openChat(null);
      void refreshList();
    } catch (e: any) {
      setDeleteAsk((d) => (d ? { ...d, busy: false, error: e?.message || "Failed to delete chat" } : null));
    }
  };

  const askRetry = async (asked: ChatMessage) => {
    if (!sid || copyQuery.data?.exists === false) {
      send(asked.body, asked.id);
      return;
    }
    try {
      const rw = await queryClient.fetchQuery<{ files: number; restorable: boolean }>({
        queryKey: ["chat", "copy-rewind", sid, asked.id],
        queryFn: () => api.get(`/chat/sessions/${sid}/copy/rewind?from=${encodeURIComponent(asked.id)}`) as Promise<{ files: number; restorable: boolean }>,
      });
      if (rw?.restorable && rw.files > 0) {
        setRetryAsk({ from: asked.id, body: asked.body, files: rw.files });
        return;
      }
    } catch {
      // No rewind info available: resend immediately.
    }
    send(asked.body, asked.id);
  };

  const drop = (k: number) => patchDraft(key, (d) => ({ notSent: d.notSent.filter((x) => x.key !== k) }));
  const notSent = draft.notSent.map((n) => (
    <UserMessage key={n.key} body={n.body}>
      <div className="flex items-center gap-3 text-xs">
        <span className="text-error">Not sent: {n.error}</span>
        <button type="button" className="text-on-surface-variant hover:text-on-surface" onClick={() => {
          drop(n.key);
          send(n.body, n.replaceFrom, n.model ?? model, n.plan);
        }}>Try again</button>
        <button type="button" aria-label="Edit message" className="text-on-surface-variant hover:text-on-surface" onClick={() => {
          if (n.replaceFrom) startEdit(key, n.replaceFrom, n.body, [], n.plan);
          else patchDraft(key, (d) => ({ text: [n.body, d.text].filter(Boolean).join("\n\n"), plan: d.plan || n.plan }));
          drop(n.key);
        }}>Edit</button>
        <button type="button" aria-label="Remove message" className="text-on-surface-variant hover:text-on-surface" onClick={() => drop(n.key)}>Remove</button>
      </div>
    </UserMessage>
  ));

  const changeFreedom = async (freedom: Freedom) => {
    if (!sid) return;
    setFreedomError("");
    try {
      await api.patch(`/chat/sessions/${sid}`, { freedom });
      await queryClient.invalidateQueries({ queryKey: ["chat", "session", sid] });
      void refreshList();
    } catch (e: any) {
      setFreedomError(e?.message || "Failed to change freedom");
    }
  };

  const onModel = (v: string) => { setEffortError(""); patchDraft(key, { model: v }); };
  const newestUse = [...server]
    .reverse()
    .find((m) => m.role === "assistant" && !m.meta?.summary && m.meta?.use?.context !== undefined && m.meta?.use?.window !== undefined)
    ?.meta?.use;
  const messageCount = messages.filter((m) => !m.meta?.summary).length;
  const row = (
    <>
      {options.length > 0 ? (
        <>
          <ModelSelect options={options} value={model} onChange={onModel} />
          <EffortSelect quiet model={model} levels={chosenOpt?.efforts} onChange={onModel} error={effortError || undefined} />
        </>
      ) : rosterQ.isSuccess && (
        <span className="text-xs text-on-surface-variant">
          No agent is set up yet. <AgentSetupLink />
        </span>
      )}
      {sid ? (
        <FreedomSelect
          value={session?.freedom ?? "read"}
          hasProject={!!session?.projectId}
          levels={chosenLevels}
          levelReasons={chosenOpt?.levelReasons}
          onChange={(f) => void changeFreedom(f)}
          error={freedomError || undefined}
        />
      ) : (
        <>
          <FreedomSelect
            value={newFreedom}
            hasProject={!!newProject}
            levels={chosenLevels}
            levelReasons={chosenOpt?.levelReasons}
            onChange={(f) => patchDraft("new", { freedom: f })}
          />
          <select aria-label="Project" value={newProject} onChange={(e) => patchDraft("new", { project: e.target.value })}
            className={QUIET_SELECT}>
            <option value="">No project</option>
            {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </>
      )}
      {planable && (
        <button type="button" aria-pressed={!!draft.plan} title="The next message makes a plan and changes nothing"
          onClick={() => patchDraft(key, { plan: !draft.plan })}
          className={`h-7 px-2 rounded-md border border-white/10 text-xs ${draft.plan ? "bg-white/10 text-on-surface" : "text-on-surface-variant hover:text-on-surface"}`}>
          Plan first
        </button>
      )}
      {sid && (
        <ContextRing
          sessionId={sid}
          context={newestUse?.context}
          windowSize={newestUse?.window}
          messageCount={messageCount}
          pending={pending}
        />
      )}
    </>
  );

  const saveSchedule = async (values: ScheduleSaveValues) => {
    let targetId = sid;
    let createdId: string | undefined;
    const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const currentFreedom = sid ? (session?.freedom ?? "read") : newFreedom;
    if (!targetId) {
      const chosenOptForCreate = resolveModel(options, getDraft("new").model, lastUsed);
      const chosen = chosenOptForCreate?.value ?? "";
      const projectId = getDraft("new").project ?? activeProjectId ?? "";
      const freedom = projectId ? pickAllowedLevel(getDraft("new").freedom ?? "ask", chosenOptForCreate?.levels) : undefined;
      const made = (await api.post("/chat/sessions", {
        ...(chosen ? { model: chosen } : {}),
        projectId: projectId || null,
        ...(freedom ? { freedom } : {}),
      })) as ChatSession;
      targetId = made.id;
      createdId = made.id;
    }
    try {
      await api.post(`/chat/sessions/${targetId}/schedules`, {
        ...values,
        timezone,
        ...(model ? { model } : {}),
        freedom: currentFreedom,
        ...(planable && getDraft(key).plan ? { plan: true } : {}),
      });
    } catch (err) {
      if (createdId) await api.del(`/chat/sessions/${createdId}`).catch(() => {});
      throw err;
    }
    patchDraft(key, { text: "", plan: false });
    setScheduleOpen(false);
    await queryClient.invalidateQueries({ queryKey: ["chat", "session", targetId, "schedules"] });
    if (!sid) openChat(targetId);
  };

  const edited = draft.replaceFrom ? messages.findIndex((m) => m.id === draft.replaceFrom) : -1;
  const composer = (
    <>
      {scheduleOpen && (
        <ChatScheduleForm
          chat={key}
          freedom={sid ? (session?.freedom ?? "read") : newFreedom}
          openerRef={sendLaterRef}
          onCancel={() => setScheduleOpen(false)}
          onSave={saveSchedule}
        />
      )}
      <Composer
        chat={key}
        project={sid ? (session?.projectId ?? "") : newProject}
        later={edited >= 0 && draft.replaceFrom !== lastUser?.id ? messages.length - edited - 1 : 0}
        files={draft.replaceFrom && rewindQuery.data?.restorable ? rewindQuery.data.files : 0}
        pending={pending}
        onSend={submit}
        onStop={sid ? () => void stop() : undefined}
        onEditLast={lastUser && !pending ? () => edit(lastUser) : undefined}
        onSendLater={!draft.replaceFrom ? () => setScheduleOpen(true) : undefined}
        sendLaterRef={sendLaterRef}
        row={row}
      />
    </>
  );
  const project = projects.find((p) => p.id === session?.projectId)?.name;
  const scope = session?.projectId ? project ?? "this project" : undefined;
  const omitted = [...server].reverse().find((m) => m.role === "assistant" && !m.meta?.summary)?.meta?.omitted;
  const changedAnswersCount = messages.filter((m) => m.role === "assistant" && m.meta?.changed).length;
  const newestBuild = new Map<string, string>();
  for (const m of messages) {
    if (m.meta?.build?.ticketId) newestBuild.set(m.meta.build.ticketId, m.id);
  }
  const buildTicketIds = [...newestBuild.keys()];
  const runQueries = useQueries({
    queries: buildTicketIds.map((ticketId) => ({
      queryKey: ["chat", "graph-runs", ticketId],
      queryFn: () => api.get(`/forge/runs?ticketId=${encodeURIComponent(ticketId)}`) as Promise<BuildRun[]>,
      retry: false,
    })),
  });
  const graphRuns: GraphRun[] = runQueries.flatMap((q, i) =>
    (Array.isArray(q.data) ? q.data : []).map((r) => ({
      id: r.id,
      ticketId: r.ticketId ?? buildTicketIds[i],
      status: r.status,
      stage: r.stage,
      attempts: r.attempts,
      stageTimes: r.stageTimes,
    })),
  );
  const questionsQ = useQuery<{ questions?: Question[] }>({
    queryKey: ["chat", "questions", sid],
    queryFn: () => api.get(`/chat/sessions/${sid}/questions`) as Promise<{ questions?: Question[] }>,
    enabled: !!sid,
  });
  const waitsForPerson = !lost && !draft.stopping && !!questionsQ.data?.questions?.length;
  const lastAssistant = [...messages].reverse().find((m) => m.role === "assistant" && !m.meta?.build);
  const graphSteps = pending && live ? live.steps : lastAssistant ? stepsOf(lastAssistant) : [];
  const waitingSteps = useMemo(
    () => waitingStepIds(graphSteps, questionsQ.data?.questions ?? [], turn),
    [graphSteps, questionsQ.data?.questions, turn],
  );
  const runningPrograms = usePrograms(sid);
  const ownOrigins = useOwnOrigins();
  const hasPreview = !!ownOrigins && runningPrograms.some((p) => p.address && previewUrl(p.address, ownOrigins) !== null);
  const hasGraph = graphSteps.length > 0 || graphRuns.length > 0;
  useEffect(() => {
    if (panelView === "graph" && !hasGraph) setPanelView("files");
  }, [panelView, hasGraph]);
  const handleGraphOpen = useCallback((node: GraphNode) => {
    if (node.kind === "run" && node.ticketId) {
      localStorage.setItem(SELECTED_TICKET_KEY, node.ticketId);
      go("/forge");
      return;
    }
    if (node.kind === "step") {
      if (node.filePath) {
        openFileInPanel(node.filePath);
        return;
      }
      const messageId = pending && live ? "live" : lastAssistant?.id;
      const stepId = node.stepIds[0];
      if (messageId !== undefined && stepId !== undefined) {
        setOpenStep({ messageId, stepId });
        pane.current?.querySelector(`[data-message-id="${messageId}"]`)?.scrollIntoView?.({ block: "nearest" });
      }
    }
  }, [openFileInPanel, pending, live, lastAssistant?.id]);

  const panelShown = panel.open && (hasProject || panelView === "graph" || panelView === "preview");
  // The button is not in the page while the panel is open. Only a closing by the person moves the focus, not another chat.
  useEffect(() => {
    if (!panelShown && panelClosed.current) filesBtnRef.current?.focus();
    panelClosed.current = false;
  }, [panelShown]);

  return (
    <div className="absolute inset-0 !m-0 flex">
      <ChatList openId={sid} activeProjectId={activeProjectId} projects={projects} options={options} actions={actions}
        open={drawer} onClose={closeDrawer} searchRef={chatSearchRef} onOpen={(id) => { setDrawer(false); openChat(id); }} />
      <section className="flex-1 min-w-0 flex flex-col text-sm">
        <ChatHeader
          session={session}
          projects={projects}
          omitted={omitted}
          actions={actions}
          onChats={() => setDrawer(true)}
          files={hasProject ? { open: panel.open && (panelView === "files" || panelView === "changes"), onToggle: () => togglePanel("files"), buttonRef: filesBtnRef } : undefined}
          graph={hasGraph ? { open: panel.open && panelView === "graph", onToggle: () => togglePanel("graph") } : undefined}
          panelOpen={panelShown}
        />
        {!sid ? (
          <NewChat projects={projects} projectId={newProject} options={options} model={model} onStart={(t) => send(t)} onContinued={openChat}>
            {draft.sending && <UserMessage body={draft.sending.body}><span className="text-xs text-outline">Sending...</span></UserMessage>}
            {notSent}
            {composer}
          </NewChat>
        ) : (
          <>
            <div className="relative flex-1 min-h-0">
              <FilePaths.Provider value={filePathsCtx}>
              <div ref={pane} className="h-full overflow-y-auto p-4 [overflow-anchor:none]"
                onScroll={(e) => {
                  const el = e.currentTarget;
                  pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
                  setAway(!pinned.current);
                }}>
                <div className="max-w-[760px] mx-auto space-y-6">
                  {detailQuery.isError && !detail && (
                    <p className="text-error">This chat could not be opened: {(detailQuery.error as Error).message}</p>
                  )}
                  {(older?.sid === sid && older ? older.more : detail?.more) && (
                    <button type="button" onClick={() => void loadOlder()} className="block mx-auto text-xs text-on-surface-variant hover:text-on-surface">
                      Load older messages
                    </button>
                  )}
                  {messages.map((m, i) => {
                    if (m.role !== "assistant") {
                      return <UserMessage key={m.id} body={m.body} onEdit={m.createdAt && !pending ? () => edit(m) : undefined} />;
                    }
                    if (m.meta?.summary) {
                      return <SummaryLine key={m.id} count={m.meta.summary.count} body={m.body} from={m.meta.summary.from} />;
                    }
                    if (m.meta?.build) {
                      return <BuildResult key={m.id} message={m} newest={newestBuild.get(m.meta.build.ticketId) === m.id} />;
                    }
                    const isLast = i === messages.length - 1;
                    const asked = messages.slice(0, i).reverse().find((x) => x.role === "user");
                    const isOkChanged = !!m.meta?.changed && (!m.meta.status || m.meta.status === "ok");
                    const retry = isLast && !pending && asked
                      ? (isOkChanged ? () => void askRetry(asked) : () => send(asked.body, asked.id, model, m.meta?.plan))
                      : undefined;
                    const cont = isLast && !pending && asked ? () => send("Continue where you stopped.", undefined, model, m.meta?.plan) : undefined;
                    const stepsInitial = isLast && !pending && liveSteps.current?.sid === sid
                      ? { open: liveSteps.current.open, detail: liveSteps.current.detail }
                      : undefined;
                    return (
                      <AgentMessage key={m.id} message={m} options={options} onRetry={retry} onContinue={cont} onTicket={() => makeTicket(m)}
                        openId={openStep?.messageId === m.id ? openStep.stepId : undefined}
                        stepsInitial={stepsInitial}
                        copy={sid}
                        onOtherAgent={asked ? (v) => { patchDraft(key, { model: v }); send(asked.body, asked.id, v, m.meta?.plan); } : undefined}>
                        {sid && m.meta?.changed && (
                          <AnswerChangedLine
                            sessionId={sid}
                            changed={m.meta.changed}
                            checkpoint={m.meta.checkpoint}
                            copy={copyQuery.data}
                            pending={pending}
                          />
                        )}
                        {grants(m, isLast)}
                        {connect(m, isLast)}
                        {isLast && !pending && m.meta?.plan && m.meta.status === "ok" && (
                          <p className="flex items-center gap-2 text-xs text-on-surface-variant">
                            <button type="button" className={button} onClick={() => send("Do it as planned.")}>Do it</button>
                            <span>or write what should be different</span>
                          </p>
                        )}
                        {m.meta?.proposals?.map((p, n) => (
                          <ProposalCard key={n} proposal={p} project={scope} hasProject={!!session?.projectId} busy={busy} onAnswer={(a, b) => void answer(m, n, a, b)} />
                        ))}
                      </AgentMessage>
                    );
                  })}
                  {pending && (
                    <div data-message-id="live" className="space-y-2">
                      {live && (
                        <Steps
                          steps={live.steps}
                          live
                          openId={openStep?.messageId === "live" ? openStep.stepId : undefined}
                          copy={sid}
                          onState={(s) => { liveSteps.current = { sid, ...s }; }}
                        />
                      )}
                      <LiveText turn={turn} />
                      {live?.proposals.map((p, n) => <ProposalCard key={n} proposal={p} project={scope} />)}
                      <p data-testid="chat-pending" className="flex items-center gap-2 text-xs text-on-surface-variant">
                        {!waitsForPerson && <span className="size-3 rounded-full border border-outline border-t-transparent animate-spin motion-reduce:animate-none" />}
                        <span>{lost ? "Connection lost, trying again" : draft.stopping ? "Stopping..." : waitsForPerson ? "Waiting for your answer" : "Working..."}</span>
                        {/* Hidden and not taken out: it counts from the moment it appears. */}
                        <span className={waitsForPerson ? "hidden" : undefined}><RunningInfoLine /></span>
                      </p>
                    </div>
                  )}
                  {sid && <WorkLine sessionId={sid} pending={pending} changedAnswersCount={changedAnswersCount} />}
                  {sid && <PrLine sessionId={sid} pending={pending} onBringComments={askAboutLines} />}
                  {sid && <ScheduleLine sessionId={sid} freedom={session?.freedom ?? "read"} />}
                  {notSent}
                  {sid && <QuestionList sessionId={sid} projectName={project} pending={pending} />}
                </div>
              </div>
              </FilePaths.Provider>
              {away && (
                <button type="button" onClick={toEnd} className="absolute bottom-2 left-1/2 -translate-x-1/2 h-8 px-3 rounded-lg bg-surface-container-highest border border-white/10 text-xs">
                  Latest
                </button>
              )}
            </div>
            <div className="shrink-0 px-4 pb-4 pt-2">
              <div className="max-w-[760px] mx-auto space-y-2">
                {sid && <ProgramLine sessionId={sid} onPreview={openPreview} />}
                {retryAsk && (
                  <div className="flex items-center gap-2 text-xs text-on-surface-variant">
                    <span className="flex-1">Send again from here{takenBack(0, retryAsk.files)}</span>
                    <button type="button" className="hover:text-on-surface"
                      onClick={() => { const r = retryAsk; setRetryAsk(null); send(r.body, r.from); }}>Try again</button>
                    <button type="button" className="hover:text-on-surface"
                      onClick={() => setRetryAsk(null)}>Cancel</button>
                  </div>
                )}
                {composer}
              </div>
            </div>
          </>
        )}
      </section>
      {sid && panelShown && (
        <FilePanel
          sessionId={sid}
          pending={pending}
          wide={panel.wide}
          onToggleWide={() => updatePanel({ wide: !panel.wide })}
          onClose={closePanel}
          hasProject={hasProject}
          view={panelView}
          onViewChange={setPanelView}
          preview={hasPreview || panelView === "preview"
            ? <PreviewView sessionId={sid} name={previewName} onName={setPreviewName} />
            : undefined}
          graph={hasGraph ? <TurnGraph steps={graphSteps} runs={graphRuns} waiting={waitingSteps} onOpen={handleGraphOpen} /> : undefined}
          openFile={openFile}
          onOpenFile={setOpenFile}
          tree={treeQuery.data}
          treePending={treeQuery.isPending}
          treeError={treeQuery.isError ? (treeQuery.error as Error) : null}
          searchRef={searchRef}
          onAskLines={askAboutLines}
        />
      )}
      {deleteAsk && (() => {
        const title = deleteAsk.running
          ? "This answer is still running"
          : deleteAsk.files > 0
            ? `Delete this chat and its changes to ${deleteAsk.files} ${deleteAsk.files === 1 ? "file" : "files"}?`
            : "Delete this chat?";
        return (
          <div className="fixed inset-0 z-[70] flex items-center justify-center bg-black/50 p-4">
            <div
              role="dialog"
              aria-modal="true"
              aria-label={title}
              className="w-full max-w-sm rounded-xl border border-white/10 bg-surface-container p-4 space-y-3"
            >
              <h3 className="text-[15px] font-semibold text-on-surface">{title}</h3>
              {deleteAsk.running ? (
                <p className="text-xs text-on-surface-variant leading-snug">
                  Stop the running answer and delete this chat
                  {deleteAsk.files > 0 ? ` and its changes to ${deleteAsk.files} ${deleteAsk.files === 1 ? "file" : "files"}` : ""}?
                </p>
              ) : deleteAsk.files === 0 && (
                <p className="text-xs text-on-surface-variant leading-snug">
                  Permanently removes the conversation and its indexed transcript. This cannot be undone.
                </p>
              )}
              {deleteAsk.error && <p role="alert" className="text-xs text-error">{deleteAsk.error}</p>}
              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  autoFocus
                  disabled={deleteAsk.busy}
                  onClick={() => setDeleteAsk(null)}
                  className={BTN}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={deleteAsk.busy}
                  onClick={() => void confirmDelete()}
                  className={`${BTN} !text-error`}
                >
                  {deleteAsk.running ? "Stop and delete" : deleteAsk.files > 0 ? "Delete and throw away" : "Delete chat"}
                </button>
              </div>
            </div>
          </div>
        );
      })()}
    </div>
  );
}

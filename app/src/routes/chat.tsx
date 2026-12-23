import { useState, useEffect, useLayoutEffect, useRef } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { Markdown } from "../components/Markdown.js";
import { ContextMenu, type MenuItemSpec } from "../components/ContextMenu.js";
import { useImageAttachments } from "../components/useImageAttachments.js";
import { useProject } from "../context/project.js";
import { getKnownModelsForAgent } from "../lib/knownModels.js";

type ChatSession = {
  id: string;
  title: string;
  model: string;
  projectId?: string | null;
  createdAt: string;
};

type ChatMessage = {
  id: string;
  role: string;
  body: string;
  toolCalls?: { name: string; input: unknown; summary: string; grantOrigin?: string }[];
  createdAt: string;
};

type SessionDetail = {
  session: ChatSession;
  messages: ChatMessage[];
};

type RosterModel = { name: string; toolCapable?: boolean };
type RosterEntry = { agent: string; toolCapable: boolean; models: RosterModel[] };

export function ChatScreen() {
  const queryClient = useQueryClient();
  const { activeProjectId, projects } = useProject();
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  const [input, setInput] = useState("");
  const [model, setModel] = useState<string>("sonnet");
  const [isSending, setIsSending] = useState(false);
  const [liveChunks, setLiveChunks] = useState<string[]>([]);
  const liveOutput = liveChunks.join("");
  // True when the SERVER says a turn is running for this session. isSending
  // alone dies on remount (app restart, session switch), leaving a running
  // turn with no indicator - the original "is chat even working?" bug.
  const [serverRunning, setServerRunning] = useState(false);
  const [error, setError] = useState("");
  const [stopping, setStopping] = useState(false);
  const [sessionMenu, setSessionMenu] = useState<{ items: MenuItemSpec[]; x: number; y: number; label: string } | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [decidedOrigins, setDecidedOrigins] = useState<Map<string, "once" | "always" | "deny">>(new Map());
  const [grantingOrigin, setGrantingOrigin] = useState<string | null>(null);
  const nextOffsetRef = useRef(0);
  // A Stop that failed because the server was unreachable; the next poll that
  // reaches the server proves it back, so that error is cleared then.
  const stopErrorRef = useRef("");
  const { attachments, attachError, fileInputRef, uploadFiles, removeAttachment, clear, markdown: attachmentMarkdown } = useImageAttachments();

  const { data: sessions = [], isLoading: sessionsLoading } = useQuery<ChatSession[]>({
    queryKey: ["chat", "sessions"],
    queryFn: () => api.get("/chat/sessions") as Promise<ChatSession[]>,
  });

  const visibleSessions = sessions.filter(
    (s) => s.projectId == null || s.projectId === activeProjectId
  );

  const { data: roster = [] } = useQuery<RosterEntry[]>({
    queryKey: ["chat", "models"],
    queryFn: () => api.get("/chat/models") as Promise<RosterEntry[]>,
  });

  const { data: detail, refetch: refetchDetail } = useQuery<SessionDetail>({
    queryKey: ["chat", "session", selectedSessionId],
    queryFn: () => api.get(`/chat/sessions/${selectedSessionId}`) as Promise<SessionDetail>,
    enabled: !!selectedSessionId,
  });

  useEffect(() => {
    if (detail?.session?.model) setModel(detail.session.model);
  }, [detail?.session?.model]);

  // Keep the newest message, error or grant prompt in view unless the user scrolled up to read.
  const messagesRef = useRef<HTMLDivElement>(null);
  const pinnedRef = useRef(true);
  useEffect(() => { pinnedRef.current = true; }, [selectedSessionId]);
  const pending = isSending || serverRunning;
  useLayoutEffect(() => {
    const el = messagesRef.current;
    if (el && pinnedRef.current) el.scrollTop = el.scrollHeight;
  }, [detail?.messages, liveOutput, pending]);

  useEffect(() => {
    setLiveChunks([]);
    nextOffsetRef.current = 0;
    setServerRunning(false); // the probe below re-detects an in-flight turn
    setStopping(false);
  }, [selectedSessionId]);

  // Legacy 'sonnet'/'opus' (no '::') are the sdk lane and tool-capable. Below
  // that, tool capability is the lane's flag OR the selected model's own flag
  // (http lanes are never lane-tool-capable, but individual catalog models can be).
  const selectedToolCapable =
    !model.includes("::") ||
    roster.some((r) => r.models.some((m) => `${r.agent}::${m.name}` === model && (r.toolCapable || m.toolCapable)));

  // Poll output while a turn is active; probe once whenever a session is
  // selected so a turn started before this mount is picked up too.
  useEffect(() => {
    if (!selectedSessionId) return;
    let alive = true;
    const active = isSending || serverRunning;
    const poll = async () => {
      try {
        const res = (await api.get(
          `/chat/sessions/${selectedSessionId}/output?after=${nextOffsetRef.current}`
        )) as { chunk: string; next: number; status: string };
        if (!alive) return;
        if (stopErrorRef.current) {
          const stale = stopErrorRef.current;
          stopErrorRef.current = "";
          setError((e) => (e === stale ? "" : e));
        }
        const nowRunning = res.status === "running";
        // The server keeps a finished turn's buffer around; appending it while
        // idle painted a second, pulsing copy of the last reply next to the
        // persisted one. Live chunks exist only while a turn is running.
        if (res.chunk && nowRunning) {
          setLiveChunks((prev) => [...prev, res.chunk]);
        }
        nextOffsetRef.current = res.next;
        if (nowRunning !== serverRunning) setServerRunning(nowRunning);
        if (!nowRunning && active) {
          setIsSending(false);
          setStopping(false);
          setLiveChunks([]);
          nextOffsetRef.current = 0;
          refetchDetail();
          queryClient.invalidateQueries({ queryKey: ["chat", "sessions"] });
        }
      } catch {
        // ignore
      }
    };
    poll();
    if (!active) return; // one-shot probe; the setter re-arms the interval if running
    const interval = setInterval(() => { if (!document.hidden) poll(); }, 1000);
    return () => {
      alive = false;
      clearInterval(interval);
    };
  }, [isSending, serverRunning, selectedSessionId, refetchDetail, queryClient]);

  const handleNewChat = async () => {
    setError("");
    try {
      const sess = (await api.post("/chat/sessions", { model, projectId: activeProjectId })) as ChatSession;
      queryClient.invalidateQueries({ queryKey: ["chat", "sessions"] });
      setSelectedSessionId(sess.id);
    } catch (e: any) {
      setError(e.message || "Failed to create session");
    }
  };

  const handleDeleteSession = async (s: ChatSession) => {
    await api.del(`/chat/sessions/${s.id}`);
    if (selectedSessionId === s.id) setSelectedSessionId(null);
    queryClient.invalidateQueries({ queryKey: ["chat", "sessions"] });
  };

  const commitRename = async (s: ChatSession) => {
    const title = renameValue.trim();
    setRenamingId(null);
    if (!title || title === s.title) return;
    try {
      await api.patch(`/chat/sessions/${s.id}`, { title });
    } catch (e: any) {
      setError(e.message || "Failed to rename chat");
      return;
    }
    queryClient.invalidateQueries({ queryKey: ["chat", "sessions"] });
  };

  const openSessionMenu = (s: ChatSession, x: number, y: number) =>
    setSessionMenu({
      items: [{
        key: "rename", label: "Rename",
        onSelect: () => { setRenamingId(s.id); setRenameValue(s.title); },
      }, {
        key: "delete", label: "Delete chat", danger: true,
        confirm: {
          title: "Delete this chat?",
          message: "Permanently removes the conversation and its indexed transcript. This cannot be undone.",
          confirmLabel: "Delete chat",
        },
        onSelect: () => handleDeleteSession(s),
      }],
      x, y, label: `Actions for ${s.title}`,
    });

  // Sends a message body through the same path as typing it. Returns whether
  // the send succeeded so callers can decide what to clear.
  const sendMessage = async (body: string): Promise<boolean> => {
    if (!selectedSessionId || isSending) return false;
    setError("");
    setIsSending(true);
    setLiveChunks([]);
    nextOffsetRef.current = 0;
    // Optimistically append user message before server response arrives
    queryClient.setQueryData<SessionDetail>(
      ["chat", "session", selectedSessionId],
      (old) => old ? {
        ...old,
        messages: [
          ...old.messages,
          { id: `optimistic-${Date.now()}`, role: "user", body, createdAt: new Date().toISOString() },
        ],
      } : old,
    );
    try {
      const res = (await api.post(`/chat/sessions/${selectedSessionId}/messages`, {
        body,
        model,
      })) as { ok?: boolean; error?: string };
      if (res.error) {
        setError(res.error);
        setIsSending(false);
        await refetchDetail();
        return false;
      }
      return true;
    } catch (e: any) {
      setError(e.message || "Failed to send message");
      setIsSending(false);
      await refetchDetail();
      return false;
    }
  };

  // Origin comes verbatim from the tool-call refusal record (server-sourced), never
  // from assistant prose — a page steering the agent cannot substitute an origin the
  // user did not see. Explicit click only; no auto-approve, no remembered default.
  const handleAllowOnce = async (key: string, origin: string) => {
    setError("");
    setGrantingOrigin(origin);
    try {
      await api.post("/browser/grants/once", { origin, sessionId: selectedSessionId });
    } catch (e: any) {
      setError(e.message || "Failed to grant");
      setGrantingOrigin(null);
      return;
    }
    setGrantingOrigin(null);
    setDecidedOrigins((m) => new Map(m).set(key, "once"));
    await sendMessage(`Allowed browser actions on ${origin} once. Continue.`);
  };

  const handleAlwaysAllow = async (key: string, origin: string) => {
    setError("");
    setGrantingOrigin(origin);
    try {
      await api.post("/browser/grants", { origin });
    } catch (e: any) {
      setError(e.message || "Failed to grant");
      setGrantingOrigin(null);
      return;
    }
    setGrantingOrigin(null);
    setDecidedOrigins((m) => new Map(m).set(key, "always"));
    await sendMessage(`Allowed browser actions on ${origin} always. Continue.`);
  };

  const handleDeny = async (key: string, origin: string) => {
    setDecidedOrigins((m) => new Map(m).set(key, "deny"));
    await sendMessage(`Denied browser actions on ${origin}. Do not retry it.`);
  };

  const handleSend = async () => {
    if (!selectedSessionId || (!input.trim() && attachments.length === 0) || isSending) return;
    const body = attachments.length ? `${input}\n\n${attachmentMarkdown()}` : input;
    if (await sendMessage(body)) {
      setInput("");
      clear();
    }
  };

  const handleStop = async () => {
    if (!selectedSessionId) return;
    setError("");
    setStopping(true);
    try {
      const res = (await api.post(`/chat/sessions/${selectedSessionId}/stop`)) as { stopped?: boolean };
      if (!res?.stopped) setStopping(false);
    } catch (e: any) {
      stopErrorRef.current = e.message || "Failed to stop";
      setError(stopErrorRef.current);
      setStopping(false);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  };

  return (
    <div className="flex h-full gap-4">
      {/* Session list */}
      <div className="w-64 shrink-0 flex flex-col bg-surface-container rounded-lg p-4">
        <button
          onClick={handleNewChat}
          className="w-full mb-4 py-2 px-4 bg-primary text-on-primary rounded hover:opacity-90 font-medium"
        >
          New Chat
        </button>
        {sessionsLoading && <p className="text-on-surface-variant text-sm">Loading...</p>}
        <div className="flex-1 overflow-y-auto space-y-1">
          {visibleSessions.map((s) => (
            <div
              key={s.id}
              onContextMenu={(e) => { e.preventDefault(); openSessionMenu(s, e.clientX, e.clientY); }}
              className="relative"
            >
              <button
                onClick={() => setSelectedSessionId(s.id)}
                className={`w-full text-left px-3 py-2 pr-8 rounded transition-colors ${
                  selectedSessionId === s.id
                    ? "bg-primary-fixed-dim/10 text-primary-fixed-dim"
                    : "hover:bg-white/5 text-on-surface-variant"
                }`}
              >
                {renamingId === s.id ? (
                  <input
                    autoFocus
                    aria-label={`Rename ${s.title}`}
                    maxLength={1000}
                    value={renameValue}
                    onChange={(e) => setRenameValue(e.target.value)}
                    onClick={(e) => e.stopPropagation()}
                    onKeyDown={(e) => {
                      e.stopPropagation();
                      if (e.key === "Enter") { e.preventDefault(); commitRename(s); }
                      if (e.key === "Escape") { e.preventDefault(); setRenamingId(null); }
                    }}
                    onBlur={() => commitRename(s)}
                    className="w-full bg-surface-container-highest text-on-surface rounded px-1 py-0.5 text-sm border border-primary/40 focus:outline-none focus-visible:ring-1 focus-visible:ring-primary-fixed-dim"
                  />
                ) : (
                  <div className="truncate text-sm font-medium">{s.title}</div>
                )}
                <div className="text-xs opacity-60">
                  {projects.find((p) => p.id === s.projectId)?.name ?? "All projects"}
                </div>
                <div className="text-xs opacity-60">
                  {new Date(s.createdAt).toLocaleString()}
                </div>
              </button>
              <button
                type="button"
                aria-label={`Actions for ${s.title}`}
                onClick={(e) => { const r = e.currentTarget.getBoundingClientRect(); openSessionMenu(s, r.right, r.bottom); }}
                className="absolute top-1 right-1 px-1 text-on-surface-variant hover:text-on-surface"
              >
                <span className="material-symbols-outlined text-lg">more_vert</span>
              </button>
            </div>
          ))}
        </div>
        {sessionMenu && <ContextMenu {...sessionMenu} onClose={() => setSessionMenu(null)} />}
      </div>

      {/* Chat area */}
      <div className="flex-1 flex flex-col bg-surface-container rounded-lg overflow-hidden">
        {selectedSessionId ? (
          <>
            {/* Header */}
            <div className="p-4 border-b border-white/10 flex items-center justify-between">
              <h2 className="font-headline-sm text-on-surface">
                {detail?.session?.title || "Chat"}
              </h2>
              <select
                value={model}
                onChange={(e) => setModel(e.target.value)}
                className="bg-surface-container-highest text-on-surface rounded px-2 py-1 text-sm border border-white/10"
              >
                {roster.length === 0 && (
                  <>
                    <option value="sonnet">Sonnet</option>
                    <option value="opus">Opus</option>
                  </>
                )}
                {roster.map((r) => {
                  const models = (r.models && r.models.length > 0)
                    ? r.models
                    : getKnownModelsForAgent(r.agent).map(k => ({ name: k.id || k.name, toolCapable: r.toolCapable }));
                  return (
                    <optgroup key={r.agent} label={r.toolCapable ? `${r.agent} · tools` : r.agent}>
                      {models.length > 0 ? (
                        models.map((m) => {
                          const toolCapable = m.toolCapable ?? r.toolCapable;
                          return (
                            <option key={`${r.agent}::${m.name}`} value={`${r.agent}::${m.name}`}>
                              {m.name}{toolCapable ? " · tools" : ""}
                            </option>
                          );
                        })
                      ) : (
                        <option key={`${r.agent}::`} value={`${r.agent}::`}>
                          {r.agent} (default)
                        </option>
                      )}
                    </optgroup>
                  );
                })}
              </select>
            </div>

            {/* Messages */}
            <div
              ref={messagesRef}
              onScroll={(e) => { const el = e.currentTarget; pinnedRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40; }}
              className="flex-1 overflow-y-auto p-4 space-y-4"
            >
              {detail?.messages?.map((m, mi) => (
                <div
                  key={m.id}
                  className={`${
                    m.role === "user"
                      ? "ml-auto bg-primary/10 max-w-[80%]"
                      : "mr-auto bg-surface-container-highest max-w-[90%]"
                  } rounded-lg p-3`}
                >
                  {m.role === "assistant" ? (
                    <Markdown text={m.body} />
                  ) : (
                    <p className="whitespace-pre-wrap">{m.body}</p>
                  )}
                  {m.toolCalls && m.toolCalls.length > 0 && (
                    <div data-testid="tool-trace" className="mt-2 space-y-1">
                      {m.toolCalls.map((tc, i) => (
                        <div key={i} data-testid="tool-trace-entry">
                          <div className="text-xs text-on-surface-variant">
                            <span className="font-mono">{tc.name}</span> — {tc.summary}
                          </div>
                          {tc.grantOrigin && (
                            decidedOrigins.has(`${m.id}\n${tc.grantOrigin}`) ? (
                              <p className="mt-1 text-xs text-primary">
                                {decidedOrigins.get(`${m.id}\n${tc.grantOrigin}`) === "once" && `Allowed once on ${tc.grantOrigin}`}
                                {decidedOrigins.get(`${m.id}\n${tc.grantOrigin}`) === "always" && `Always allowed on ${tc.grantOrigin}`}
                                {decidedOrigins.get(`${m.id}\n${tc.grantOrigin}`) === "deny" && `Denied on ${tc.grantOrigin}`}
                              </p>
                            ) : mi === detail.messages.length - 1 && (
                              <div className="mt-1 flex gap-2">
                                <button
                                  onClick={() => handleAllowOnce(`${m.id}\n${tc.grantOrigin}`, tc.grantOrigin!)}
                                  disabled={grantingOrigin === tc.grantOrigin || isSending || serverRunning}
                                  className="px-3 py-1 rounded bg-primary text-on-primary text-xs font-medium disabled:opacity-50"
                                >
                                  Allow once
                                </button>
                                <button
                                  onClick={() => handleAlwaysAllow(`${m.id}\n${tc.grantOrigin}`, tc.grantOrigin!)}
                                  disabled={grantingOrigin === tc.grantOrigin || isSending || serverRunning}
                                  className="px-3 py-1 rounded bg-primary text-on-primary text-xs font-medium disabled:opacity-50"
                                >
                                  Always allow
                                </button>
                                <button
                                  onClick={() => handleDeny(`${m.id}\n${tc.grantOrigin}`, tc.grantOrigin!)}
                                  disabled={grantingOrigin === tc.grantOrigin || isSending || serverRunning}
                                  className="px-3 py-1 rounded bg-surface-container-highest text-on-surface text-xs font-medium disabled:opacity-50"
                                >
                                  Deny
                                </button>
                              </div>
                            )
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              ))}
              {(isSending || serverRunning) && !liveOutput && (
                <div
                  data-testid="chat-pending"
                  className="mr-auto bg-surface-container-highest max-w-[90%] rounded-lg p-3 flex items-center gap-2 text-on-surface-variant"
                >
                  <span className="material-symbols-outlined animate-spin text-sm">sync</span>
                  <span className="text-sm">Working...</span>
                </div>
              )}
              {liveOutput && (
                <div className="mr-auto bg-surface-container-highest max-w-[90%] rounded-lg p-3">
                  <Markdown text={liveOutput} />
                </div>
              )}
            </div>

            {/* Input */}
            <div className="p-4 border-t border-white/10">
              {error && (
                <div className="mb-2 text-error text-sm">{error}</div>
              )}
              {!selectedToolCapable && (
                <div className="mb-2 text-xs text-on-surface-variant">
                  Tools (knowledge search, browser) are unavailable on this model.
                </div>
              )}
              {attachments.length > 0 && (
                <div className="flex flex-wrap gap-2 mb-2">
                  {attachments.map((a) => (
                    <div key={a.id} className="relative">
                      <img src={a.previewUrl} alt={a.name} className="w-12 h-12 object-cover rounded border border-white/10" />
                      <button
                        onClick={() => removeAttachment(a.id)}
                        className="absolute -top-1 -right-1 w-4 h-4 rounded-full bg-error text-white text-[10px] leading-none flex items-center justify-center cursor-pointer"
                        aria-label={`Remove ${a.name}`}
                      >×</button>
                    </div>
                  ))}
                </div>
              )}
              {attachError && <div className="mb-2 text-error text-xs">{attachError}</div>}
              <div className="flex gap-2">
                <textarea
                  value={input}
                  onChange={(e) => setInput(e.target.value)}
                  onKeyDown={handleKeyDown}
                  onPaste={(e) => {
                    const imgs = Array.from(e.clipboardData.files).filter((f) => f.type.startsWith("image/"));
                    if (imgs.length) { e.preventDefault(); uploadFiles(imgs); }
                  }}
                  placeholder="Type a message..."
                  disabled={isSending || serverRunning}
                  rows={2}
                  className="flex-1 bg-surface-container-highest text-on-surface rounded px-3 py-2 resize-none focus:outline-none focus:ring-1 focus:ring-primary disabled:opacity-50"
                />
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  disabled={isSending || serverRunning}
                  aria-label="Attach image"
                  title="Attach image"
                  className="px-3 py-2 rounded border border-white/10 hover:bg-white/5 text-on-surface-variant disabled:opacity-50"
                >
                  <span className="material-symbols-outlined text-lg">attach_file</span>
                </button>
                {(isSending || serverRunning) && (
                  <button
                    type="button"
                    onClick={handleStop}
                    disabled={stopping}
                    aria-label="Stop reply"
                    title={stopping ? "Stopping the reply" : "Stop the reply"}
                    className="px-3 py-2 rounded border border-white/10 text-on-surface hover:bg-white/5 disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    <span className={`material-symbols-outlined text-lg ${stopping ? "animate-spin" : ""}`}>{stopping ? "sync" : "stop"}</span>
                  </button>
                )}
                <button
                  onClick={handleSend}
                  disabled={isSending || serverRunning || (!input.trim() && attachments.length === 0)}
                  className="px-4 py-2 bg-primary text-on-primary rounded font-medium hover:opacity-90 disabled:opacity-50"
                >
                  {isSending || serverRunning ? "..." : "Send"}
                </button>
                <input
                  ref={fileInputRef}
                  type="file"
                  aria-label="Attach images" accept="image/png,image/jpeg,image/gif,image/webp"
                  multiple
                  className="hidden"
                  onChange={(e) => { uploadFiles(Array.from(e.target.files ?? [])); e.target.value = ""; }}
                />
              </div>
            </div>
          </>
        ) : (
          <div className="flex-1 flex items-center justify-center text-on-surface-variant">
            Select a chat or create a new one
          </div>
        )}
      </div>
    </div>
  );
}

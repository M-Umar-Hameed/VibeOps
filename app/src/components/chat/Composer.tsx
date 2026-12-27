import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "../../lib/api.js";
import { FREEDOM, type Freedom } from "../../api/chat.js";
import { QUIET_SELECT } from "../EffortSelect.js";
import { patchDraft, getDraft, useDraft, endEdit, settleFile, type Attached } from "./useTurn.js";
import { SkillMenu, filterSkills, slashMatch, type SkillItem } from "./SkillMenu.js";
import { FileMenu, atInsert, atMatch, rankFiles } from "./FileMenu.js";

const NO_PROJECT_REASON = "Pick a project to let the agent change files";

export function FreedomSelect({ value, hasProject, levels, levelReasons, onChange, error }: {
  value: Freedom;
  hasProject: boolean;
  levels?: Freedom[];
  levelReasons?: Partial<Record<Freedom, string>>;
  onChange?: (f: Freedom) => void;
  error?: string;
}) {
  const allowed = levels?.length ? FREEDOM.filter(([v]) => levels.includes(v)) : FREEDOM;
  const allowedValues = allowed.map(([v]) => v);
  const fallback: Freedom = allowedValues.at(-1) ?? "read";
  const effective: Freedom = !hasProject
    ? (allowedValues.includes("read") ? "read" : fallback)
    : allowedValues.includes(value) ? value : fallback;
  const missingReasons = levels?.length
    ? FREEDOM
        .filter(([v]) => !levels.includes(v))
        .map(([v, label]) => levelReasons?.[v] ?? `${label} is not available for this agent.`)
    : [];
  const currentDesc = FREEDOM.find(([v]) => v === effective)?.[2];
  const currentTitle = !hasProject
    ? NO_PROJECT_REASON
    : missingReasons.length
      ? [currentDesc, ...missingReasons].filter(Boolean).join(" ")
      : currentDesc;
  const onlyRead = allowedValues.length === 1 && allowedValues[0] === "read";
  return (
    <>
      <select
        aria-label="Freedom"
        value={effective}
        disabled={!hasProject || !onChange || onlyRead}
        title={currentTitle}
        onChange={(e) => onChange?.(e.target.value as Freedom)}
        className={QUIET_SELECT}
      >
        {allowed.map(([v, label, title]) => (
          <option key={v} value={v} title={title}>{label}</option>
        ))}
      </select>
      {error && <span role="alert" className="text-error text-xs">{error}</span>}
    </>
  );
}

const TEXT_LIMIT = 200 * 1024;
const TEXT_NAME = /\.(txt|log|md|csv|json)$/i;

const read = (file: File, how: "readAsText" | "readAsDataURL") =>
  new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(new Error(`${file.name} could not be read.`));
    r[how](file);
  });

async function attach(chat: string, files: File[]) {
  // All entries at once, so a held message waits for the last of them.
  const entries = files.map((file) => ({ file, id: `${file.name}:${Date.now()}:${Math.random()}` }));
  patchDraft(chat, (d) => ({ fileError: undefined, files: [...d.files, ...entries.map(({ file, id }) => ({ id, name: file.name, markdown: "", loading: true }))] }));
  for (const { file, id } of entries) {
    try {
      let added: Attached;
      if (file.type.startsWith("image/")) {
        const dataBase64 = (await read(file, "readAsDataURL")).split(",")[1] ?? "";
        const res = (await api.post("/forge/attachments", { dataBase64, name: file.name })) as { path: string; markdown: string };
        added = { id, name: file.name, markdown: res.markdown, previewUrl: URL.createObjectURL(file) };
      } else if (file.type.startsWith("text/") || TEXT_NAME.test(file.name)) {
        if (file.size > TEXT_LIMIT) throw new Error(`${file.name} is larger than 200 KB.`);
        const text = (await read(file, "readAsText")).replace(/\n$/, "");
        const longest = Math.max(2, ...Array.from(text.matchAll(/`{3,}/g), (m) => m[0].length));
        const fence = "`".repeat(longest + 1);
        added = { id, name: file.name, markdown: `${file.name}\n${fence}\n${text}\n${fence}` };
      } else {
        throw new Error(`${file.name}: only images, text and log files can be attached.`);
      }
      settleFile(id, added);
    } catch (e: any) {
      patchDraft(chat, { fileError: e.message || "Attachment upload failed" });
      settleFile(id);
    }
  }
}

export function takenBack(later: number, files: number): string {
  if (later) {
    return `, ${later} later ${later === 1 ? "message" : "messages"} will be deleted${files ? `, and their changes to ${files} ${files === 1 ? "file" : "files"} are taken back.` : ""}`;
  }
  return files ? `, and changes to ${files} ${files === 1 ? "file" : "files"} are taken back.` : "";
}

export function Composer({ chat, project, later, files, pending, onSend, onStop, onEditLast, onSendLater, sendLaterRef, placeholder, row }: {
  chat: string;
  project?: string;
  later?: number;
  files?: number;
  pending: boolean;
  onSend: () => void;
  onStop?: () => void;
  onEditLast?: () => void;
  onSendLater?: () => void;
  sendLaterRef?: RefObject<HTMLButtonElement | null>;
  placeholder?: string;
  row?: ReactNode;
}) {
  const draft = useDraft(chat);
  const box = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const empty = !draft.text.trim() && !draft.files.length;

  const uploading = draft.files.some((f) => f.loading);
  // The chat whose message waits for its uploads.
  const [heldFor, setHeldFor] = useState<string>();
  const held = heldFor === chat;
  const [caret, setCaret] = useState<number>(draft.text.length);
  const [activeIdx, setActiveIdx] = useState(0);
  const [moved, setMoved] = useState(false);
  const [dismissed, setDismissed] = useState<string>();
  const [armed, setArmed] = useState(false);
  const armTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => () => { clearTimeout(armTimer.current); }, []);
  useEffect(() => {
    if (!pending || !empty) {
      clearTimeout(armTimer.current);
      armTimer.current = undefined;
      setArmed(false);
    }
  }, [pending, empty, chat]);

  const skillsQuery = useQuery<SkillItem[]>({
    queryKey: ["chat", "skills", chat],
    queryFn: () => api.get(chat === "new" ? "/chat/skills" : `/chat/skills?session=${encodeURIComponent(chat)}`) as Promise<SkillItem[]>,
    staleTime: 60_000,
  });
  const skills = Array.isArray(skillsQuery.data) ? skillsQuery.data : [];
  const skillMatch = useMemo(() => slashMatch(draft.text, caret), [draft.text, caret]);
  const filteredSkills = useMemo(() => (skillMatch ? filterSkills(skills, skillMatch.query) : []), [skillMatch, skills]);
  const skillKey = skillMatch ? `/:${skillMatch.start}:${skillMatch.query}` : undefined;
  const skillMenuOpen = !!skillMatch && filteredSkills.length > 0 && dismissed !== skillKey;

  const fileMatch = useMemo(() => atMatch(draft.text, caret), [draft.text, caret]);
  const filesUrl = chat === "new"
    ? (project ? `/projects/${encodeURIComponent(project)}/files` : null)
    : project === "" ? null : `/chat/sessions/${encodeURIComponent(chat)}/files`;
  const filesCacheId = chat === "new" ? `p:${project}` : chat;
  const atTriggered = !!fileMatch && !!filesUrl;
  const [askedFiles, setAskedFiles] = useState<string[]>([]);
  useEffect(() => {
    if (!atTriggered) return;
    setAskedFiles((prev) => (prev.includes(filesCacheId) ? prev : [...prev, filesCacheId]));
  }, [atTriggered, filesCacheId]);
  const filesQuery = useQuery<{ files: string[] }>({
    queryKey: ["chat", "files", filesCacheId],
    queryFn: () => api.get(filesUrl!) as Promise<{ files: string[] }>,
    enabled: !!filesUrl && (atTriggered || askedFiles.includes(filesCacheId)),
    staleTime: 30_000,
  });
  const projectFiles = Array.isArray(filesQuery.data?.files) ? filesQuery.data.files : [];
  const filteredFiles = useMemo(() => (fileMatch && filesUrl ? rankFiles(projectFiles, fileMatch.query, 8) : []), [fileMatch, filesUrl, projectFiles]);
  const fileKey = fileMatch ? `@:${fileMatch.start}:${fileMatch.query}` : undefined;
  const fileMenuOpen = !!fileMatch && !!filesUrl && filteredFiles.length > 0 && dismissed !== fileKey;

  const activeKind = skillMenuOpen ? "skill" : fileMenuOpen ? "file" : null;
  const activeMatch = activeKind === "skill" ? skillMatch : activeKind === "file" ? fileMatch : null;
  const matchKey = activeKind === "skill" ? skillKey : activeKind === "file" ? fileKey : undefined;
  const itemCount = activeKind === "skill" ? filteredSkills.length : activeKind === "file" ? filteredFiles.length : 0;
  const menuOpen = activeKind !== null;
  const safeActive = itemCount ? Math.min(activeIdx, itemCount - 1) : 0;

  useEffect(() => { setActiveIdx(0); setMoved(false); }, [matchKey]);
  useEffect(() => { setDismissed(undefined); setCaret(getDraft(chat).text.length); }, [chat]);

  const applyInsert = (m: { start: number; end: number }, insert: string) => {
    const text = getDraft(chat).text;
    const next = text.slice(0, m.start) + insert + text.slice(m.end);
    const nextCaret = m.start + insert.length;
    patchDraft(chat, { text: next });
    setCaret(nextCaret);
    setActiveIdx(0);
    setDismissed(undefined);
    requestAnimationFrame(() => {
      box.current?.focus();
      box.current?.setSelectionRange(nextCaret, nextCaret);
    });
  };
  const pickSkill = (skill: SkillItem) => { if (skillMatch) applyInsert(skillMatch, `/${skill.name} `); };
  const pickFile = (filePath: string) => { if (fileMatch) applyInsert(fileMatch, atInsert(filePath)); };

  useEffect(() => { box.current?.focus(); }, [chat, draft.replaceFrom]);
  // An answer that starts or ends must not pull the owner out of another field or dialog.
  useEffect(() => {
    const at = document.activeElement;
    if (!at || at === document.body || root.current?.contains(at)) box.current?.focus();
  }, [pending]);
  useLayoutEffect(() => {
    const el = box.current!, area = root.current!;
    // The input area keeps its height while measuring, so the pane above does not change.
    area.style.minHeight = `${area.offsetHeight}px`;
    el.style.height = "auto";
    // With its border: two pixels less showed a scrollbar in a field of one line.
    el.style.height = `${el.scrollHeight + el.offsetHeight - el.clientHeight}px`;
    area.style.minHeight = "";
  }, [chat, draft.text]);

  const send = () => {
    if (empty) return;
    if (uploading) { patchDraft(chat, { fileError: undefined }); setHeldFor(chat); return; }
    onSend();
    box.current?.focus();
  };

  useEffect(() => { setHeldFor(undefined); }, [chat]);
  // A failed upload drops the held message: it must not go out without the file.
  useEffect(() => {
    if (!held || (uploading && !draft.fileError)) return;
    setHeldFor(undefined);
    if (!draft.fileError) send();
  }, [held, uploading, draft.fileError]);

  return (
    <div
      ref={root}
      className="space-y-2"
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => { e.preventDefault(); void attach(chat, Array.from(e.dataTransfer.files)); }}
    >
      {draft.queue.map((q) => (
        <div key={q.key} className="flex items-center gap-2 text-xs text-on-surface-variant">
          <span className="truncate flex-1">Next: {q.body}</span>
          <button type="button" aria-label={`Remove ${q.body}`} className="hover:text-on-surface"
            onClick={() => patchDraft(chat, (d) => ({ queue: d.queue.filter((x) => x.key !== q.key) }))}>Remove</button>
        </div>
      ))}
      {draft.replaceFrom && (
        <div className="flex items-center gap-2 text-xs text-on-surface-variant">
          <span className="flex-1">
            Send again from here{takenBack(later ?? 0, files ?? 0)}
          </span>
          <button type="button" className="hover:text-on-surface"
            onClick={() => endEdit(chat)}>Cancel</button>
        </div>
      )}
      {draft.error && <p className="text-error text-xs">{draft.error}</p>}
      {draft.fileError && <p className="text-error text-xs">{draft.fileError}</p>}
      {draft.files.length > 0 && (
        <div className="flex flex-wrap gap-3">
          {draft.files.map((a) => (
            <div key={a.id} className="flex items-center gap-2 text-xs">
              {a.previewUrl && <img src={a.previewUrl} alt={a.name} className="w-12 h-12 object-cover rounded-lg border border-white/10" />}
              <span className="text-on-surface-variant">{a.loading ? `Uploading ${a.name}` : a.name}</span>
              <button type="button" aria-label={`Remove ${a.name}`} className="text-outline hover:text-on-surface"
                onClick={() => patchDraft(chat, (d) => ({ files: d.files.filter((x) => x.id !== a.id) }))}>Remove</button>
            </div>
          ))}
        </div>
      )}
      {activeKind === "skill" && (
        <SkillMenu
          items={filteredSkills}
          active={safeActive}
          onPick={pickSkill}
          onHover={setActiveIdx}
        />
      )}
      {activeKind === "file" && (
        <FileMenu
          items={filteredFiles}
          active={safeActive}
          onPick={pickFile}
          onHover={setActiveIdx}
        />
      )}
      <div className="rounded-xl border border-white/10 bg-surface-container-high focus-within:ring-2 focus-within:ring-primary-fixed-dim/70">
        <textarea
          ref={box}
          aria-label="Message"
          placeholder={placeholder ?? "Ask, or say what should be done"}
          rows={1}
          value={draft.text}
          onChange={(e) => {
            const val = e.target.value;
            const pos = e.target.selectionStart ?? val.length;
            setCaret(pos);
            setDismissed(undefined);
            patchDraft(chat, { text: val });
          }}
          onClick={(e) => setCaret(e.currentTarget.selectionStart ?? e.currentTarget.value.length)}
          onKeyUp={(e) => {
            if (e.key === "ArrowLeft" || e.key === "ArrowRight" || e.key === "Home" || e.key === "End") {
              setCaret(e.currentTarget.selectionStart ?? e.currentTarget.value.length);
            }
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (menuOpen) {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setMoved(true);
                setActiveIdx((safeActive + 1) % itemCount);
                return;
              }
              if (e.key === "ArrowUp") {
                e.preventDefault();
                setMoved(true);
                setActiveIdx((safeActive - 1 + itemCount) % itemCount);
                return;
              }
              if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey && (activeMatch!.start === 0 || moved))) {
                e.preventDefault();
                if (activeKind === "skill") pickSkill(filteredSkills[safeActive]);
                else pickFile(filteredFiles[safeActive]);
                return;
              }
              if (e.key === "Escape") {
                e.preventDefault();
                setDismissed(matchKey);
                return;
              }
            }
            if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); }
            else if (e.key === "Escape" && draft.replaceFrom) { e.preventDefault(); endEdit(chat); }
            else if (e.key === "Escape" && pending && empty && !draft.stopping && onStop) {
              e.preventDefault();
              if (armed) {
                clearTimeout(armTimer.current);
                armTimer.current = undefined;
                setArmed(false);
                onStop();
              } else {
                setArmed(true);
                clearTimeout(armTimer.current);
                armTimer.current = setTimeout(() => { setArmed(false); armTimer.current = undefined; }, 2000);
              }
            }
            else if (e.key === "ArrowUp" && !getDraft(chat).text && onEditLast) { e.preventDefault(); onEditLast(); }
          }}
          onPaste={(e) => {
            const files = Array.from(e.clipboardData.files);
            if (files.length) { e.preventDefault(); void attach(chat, files); }
          }}
          className="block w-full resize-none overflow-y-auto bg-transparent px-3 pt-3 pb-1 text-sm leading-5 max-h-[218px] outline-transparent"
        />
        <div className="flex items-end gap-1 px-2 pb-2">
          <div className="flex flex-1 min-w-0 flex-wrap items-center gap-1">
            <button
              type="button"
              aria-label="Attach a file"
              title="Attach a file"
              onClick={() => picker.current?.click()}
              className="h-7 w-7 shrink-0 flex items-center justify-center rounded-md text-outline hover:text-on-surface hover:bg-surface-container-highest transition-colors duration-150"
            >
              <span aria-hidden="true" className="material-symbols-outlined text-[18px]">attach_file</span>
            </button>
            {onSendLater && draft.text.trim().length > 0 && !pending && (
              <button
                ref={sendLaterRef}
                type="button"
                aria-label="Send later"
                title="Send later"
                onClick={onSendLater}
                className="h-7 w-7 shrink-0 flex items-center justify-center rounded-md text-outline hover:text-on-surface hover:bg-surface-container-highest transition-colors duration-150"
              >
                <span aria-hidden="true" className="material-symbols-outlined text-[18px]">schedule</span>
              </button>
            )}
            {row}
          </div>
          {pending && onStop ? (
            <>
              {armed && <span className="text-xs text-on-surface-variant">Press Esc again to stop</span>}
              <button
                key="stop"
                type="button"
                disabled={draft.stopping}
                onClick={onStop}
                title={draft.stopping ? "Stopping the reply" : "Stop the reply"}
                className="h-7 px-3 shrink-0 rounded-lg bg-surface-container-highest text-on-surface text-xs font-medium hover:brightness-110 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                Stop
              </button>
            </>
          ) : (
            <button
              key="send"
              type="button"
              disabled={empty}
              onClick={send}
              title={held ? "Sends when the upload is done" : "Enter sends, Shift+Enter new line"}
              className="h-7 px-3 shrink-0 rounded-lg bg-primary-fixed-dim text-on-primary-fixed font-medium text-xs disabled:opacity-50 disabled:cursor-not-allowed"
            >
              Send
            </button>
          )}
          <input ref={picker} type="file" multiple aria-label="Attach files" className="hidden"
            accept="image/png,image/jpeg,image/gif,image/webp,text/*,.log,.txt,.md,.csv,.json"
            onChange={(e) => { void attach(chat, Array.from(e.target.files ?? [])); e.target.value = ""; }} />
        </div>
      </div>
    </div>
  );
}

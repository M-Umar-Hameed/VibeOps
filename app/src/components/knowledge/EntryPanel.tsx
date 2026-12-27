import { useState, type ReactNode } from "react";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { continueChat, handoverText, MODEL_KEY } from "../../api/chat.js";
import { knowledge, type Entry, type MapKind } from "../../api/knowledge.js";
import { BTN } from "../../lib/ui.js";
import { Markdown } from "../Markdown.js";
import { ForgetSession } from "./ForgetSession.js";
import { KIND_NAME } from "./layoutPoints.js";

const when = (iso: string) => new Date(iso).toLocaleDateString();
const count = (n: number, one: string) => `${n.toLocaleString("en-US")} ${n === 1 ? one : `${one}s`}`;
function ago(iso: string): string {
  const minutes = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 60000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${count(minutes, "minute")} ago`;
  if (minutes < 2880) return `${count(Math.floor(minutes / 60), "hour")} ago`;
  return `${count(Math.floor(minutes / 1440), "day")} ago`;
}

const Part = ({ title, children }: { title?: string; children: ReactNode }) => (
  <section className="space-y-1 border-t border-white/10 pt-3">
    {title && <h4 className="text-xs text-on-surface-variant">{title}</h4>}
    {children}
  </section>
);
const Line = ({ label, children }: { label: string; children: ReactNode }) => (
  <p className="text-sm text-on-surface break-words"><span className="text-on-surface-variant">{label}: </span>{children}</p>
);
const Text = ({ children }: { children: string }) => <p className="text-sm text-on-surface whitespace-pre-wrap break-words">{children}</p>;

function HandoverActions({ e, onOpenChat, onClose }: { e: Entry; onOpenChat: (chatId: string) => void; onClose: () => void }) {
  const qc = useQueryClient();
  const [copied, setCopied] = useState(false);
  const goMut = useMutation({
    mutationFn: () => continueChat(e.ref, {
      projectId: e.projectId,
      model: localStorage.getItem(MODEL_KEY) || undefined,
    }),
    onSuccess: (made) => {
      void qc.invalidateQueries({ queryKey: ["chat", "sessions"] });
      onOpenChat(made.id);
    },
  });
  const copyMut = useMutation({
    mutationFn: async () => {
      const text = await handoverText(e.ref);
      await navigator.clipboard.writeText(text);
    },
    onSuccess: () => setCopied(true),
  });
  const err = (goMut.error ?? copyMut.error) as Error | null;
  return (
    <div className="flex flex-wrap items-center gap-2 pt-1">
      {e.kind === "session" && (
        <button
          type="button"
          className={BTN}
          disabled={goMut.isPending}
          title={goMut.isPending ? "Starting the chat" : undefined}
          onClick={() => goMut.mutate()}
        >
          Go on in the chat
        </button>
      )}
      {e.kind === "session" && <ForgetSession sessionRef={e.ref} onDone={onClose} />}
      <button
        type="button"
        className={BTN}
        disabled={copyMut.isPending}
        title={copyMut.isPending ? "Loading the hand-over" : undefined}
        onClick={() => { setCopied(false); copyMut.mutate(); }}
      >
        Copy hand-over
      </button>
      {copied && <span role="status" className="text-xs text-on-surface-variant">Copied</span>}
      {err && <span role="alert" className="text-error text-xs">{err.message}</span>}
    </div>
  );
}

function About({ e, onOpenChat, onOpenTicket, onClose }: { e: Entry; onOpenChat: (chatId: string) => void; onOpenTicket: (ref: string) => void; onClose: () => void }) {
  const a = e.about;
  const span = (
    <p className="text-xs text-on-surface-variant">{when(e.date)}{e.until && when(e.until) !== when(e.date) ? ` to ${when(e.until)}` : ""}</p>
  );
  if ("reason" in a) {
    return (
      <Part>
        <Text>{a.text}</Text>
        {a.reason && <Line label="Reason">{a.reason}</Line>}
        {a.domain && <Line label="Domain">{a.domain}</Line>}
        {a.replaced && <p className="text-sm text-on-surface-variant">Replaced on {when(a.replaced.date)} by {a.replaced.by}</p>}
      </Part>
    );
  }
  if ("program" in a) {
    return (
      <Part>
        <Line label="Program">{a.program}</Line>
        {span}
        {a.first && <Line label="Asked first">{a.first}</Line>}
        {a.last && <Line label="What came out">{a.last}</Line>}
        <HandoverActions key={e.ref} e={e} onOpenChat={onOpenChat} onClose={onClose} />
      </Part>
    );
  }
  if ("chatId" in a) {
    return (
      <Part>
        <Line label="Model">{a.model}</Line>
        {span}
        <p className="text-sm text-on-surface">{count(a.messages, "message")}</p>
        {a.first && <Line label="First question">{a.first}</Line>}
        {a.last && <Line label="Last answer">{a.last}</Line>}
        <button type="button" className={BTN} onClick={() => onOpenChat(a.chatId)}>Open the chat</button>
        <HandoverActions key={e.ref} e={e} onOpenChat={onOpenChat} onClose={onClose} />
      </Part>
    );
  }
  if ("comments" in a) {
    return (
      <Part>
        <p className="text-sm text-on-surface">{a.status}, priority {a.priority}</p>
        <Markdown text={a.text} />
        {a.comments.slice(-5).map((c, i) => (
          <p key={i} className="text-sm text-on-surface break-words"><span className="text-on-surface-variant">{c.by}, {when(c.date)}: </span>{c.text}</p>
        ))}
        {a.runs.map((r, i) => (
          <p key={i} className="text-sm text-on-surface-variant">Forge run, {r.stage}: {r.status}, {when(r.date)}</p>
        ))}
        <button type="button" className={BTN} onClick={() => onOpenTicket(e.ref)}>Open the ticket</button>
      </Part>
    );
  }
  return (
    <Part>
      {(e.kind === "vault" || e.kind === "repo") && <p className="font-code-sm text-xs text-on-surface-variant break-all">{e.ref.replace(/^[0-9a-f-]{36}:/, "")}</p>}
      {a.markdown ? <Markdown text={a.text} /> : <pre className="font-code-sm text-xs text-on-surface whitespace-pre-wrap break-words">{a.text}</pre>}
    </Part>
  );
}

// The stored pieces, as they are stored and as text, 20 at a time.
function Pieces({ kind, entryRef }: { kind: MapKind; entryRef: string }) {
  const q = useInfiniteQuery({
    queryKey: ["knowledge", "content", kind, entryRef],
    queryFn: ({ pageParam }) => knowledge.content(kind, entryRef, pageParam),
    initialPageParam: 0,
    getNextPageParam: (last) => last.next ?? undefined,
  });
  return (
    <div className="space-y-2">
      {q.isPending && <p role="status" className="text-sm text-on-surface-variant/70">Loading</p>}
      {q.isError && <div className="text-error text-xs">{q.error.message}</div>}
      {q.data?.pages.flatMap((p) => p.pieces).map((p) => (
        <div key={p.index} className="text-sm text-on-surface">
          {p.role && <span className="block text-xs text-on-surface-variant">{p.role}</span>}
          <span className="block whitespace-pre-wrap break-words">{p.text}</span>
        </div>
      ))}
      {q.hasNextPage && <button type="button" className={BTN} disabled={q.isFetchingNextPage} onClick={() => q.fetchNextPage()}>Show more</button>}
    </div>
  );
}

type Props = {
  entry: { kind: MapKind; ref: string };
  nameOf?: (kind: MapKind, ref: string, title: string | null, date: string) => string;
  onClose: () => void;
  onBack?: () => void;
  onOpenEntry: (kind: MapKind, ref: string) => void;
  onOpenBrain: (projectId: string) => void;
  onOpenChat: (chatId: string) => void;
  onOpenTicket: (ref: string) => void;
};

export function EntryPanel({ entry, nameOf = (_k, r, t) => t ?? r, onClose, onBack, onOpenEntry, onOpenBrain, onOpenChat, onOpenTicket }: Props) {
  const q = useQuery({ queryKey: ["knowledge", "entry", entry.kind, entry.ref], queryFn: () => knowledge.entry(entry.kind, entry.ref) });
  const [open, setOpen] = useState<string | null>(null);
  const e = q.data;
  const key = `${entry.kind}:${entry.ref}`;
  const by = e && [e.by, e.origin === "agent" && "written by an agent", e.origin === "session" && "taken from a session"].filter(Boolean).join(", ");

  return (
    <aside aria-label="Entry" className="min-w-0 space-y-3">
      <div className="flex items-center gap-2">
        {onBack && <button type="button" className={BTN} onClick={onBack}>Back</button>}
        <button type="button" className={`${BTN} ml-auto`} onClick={onClose}>Close</button>
      </div>
      {q.isPending && <p role="status" className="text-sm text-on-surface-variant/70">Loading</p>}
      {q.isError && <div role="alert" className="text-error text-xs">{q.error.message || "Not found"}</div>}
      {e && (
        <>
          <header className="space-y-1">
            <h3 className="text-[15px] font-semibold text-on-surface break-words">{e.title ?? nameOf(e.kind, e.ref, null, e.date)}</h3>
            <p className="text-xs text-on-surface-variant">
              {KIND_NAME[e.kind]}, {when(e.date)}{by ? `, ${by}` : ""}, <button type="button" className="text-primary hover:underline cursor-pointer" onClick={() => onOpenBrain(e.projectId ?? "main")}>{e.project}</button>
            </p>
          </header>
          <About e={e} onOpenChat={onOpenChat} onOpenTicket={onOpenTicket} onClose={onClose} />
          <Part title="What it holds">
            <button type="button" aria-expanded={open === key} className="text-sm text-primary hover:underline cursor-pointer" onClick={() => setOpen(open === key ? null : key)}>
              {`${count(e.holds.pieces, "piece")}, ${count(e.holds.words, "word")}`}
            </button>
            {open === key && <Pieces kind={e.kind} entryRef={e.ref} />}
          </Part>
          <Part title="Use">
            <p className="text-sm text-on-surface">
              {e.use.found > 0 ? `Found ${count(e.use.found, "time")} in 30 days${e.use.last ? `, last ${ago(e.use.last)}` : ""}` : "Not found by any search in 30 days"}
            </p>
          </Part>
          {e.near.length > 0 && (
            <Part title="Near it">
              {e.near.map((n) => (
                <button key={`${n.kind}:${n.ref}`} type="button" className="flex w-full items-center gap-3 text-left text-sm rounded px-1 py-1 hover:bg-white/5 cursor-pointer"
                  onClick={() => onOpenEntry(n.kind, n.ref)}>
                  <span className="flex-1 min-w-0 truncate text-primary">{nameOf(n.kind, n.ref, n.title, "")}</span>
                  <span className="text-xs text-on-surface-variant">{n.project}</span>
                  <span className="text-xs text-on-surface-variant/70">{Math.round(n.score * 100)}%</span>
                </button>
              ))}
            </Part>
          )}
        </>
      )}
    </aside>
  );
}

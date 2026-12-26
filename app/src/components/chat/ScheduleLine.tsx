import { useEffect, useRef, useState, type RefObject } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../../lib/api.js";
import { statusLabel } from "../../lib/status.js";
import { BTN, BTN_MAIN, FIELD } from "../../lib/ui.js";
import { ConfirmButton } from "../ConfirmButton.js";
import { go } from "../Markdown.js";
import type { ChatSchedule, Freedom, ScheduleKind } from "../../api/chat.js";

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const;
const FREE_WARNING = "It changes files in the chat's copy and runs commands without asking. The project itself changes only when you take it over.";

type WhenChoice = "today" | "tomorrow" | "daily" | "weekdays" | "weekly";

function localDateInZone(date: Date, timeZone: string): string {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(date);
    const map: Record<string, string> = {};
    for (const p of parts) {
      if (p.type !== "literal") map[p.type] = p.value;
    }
    return `${map.year}-${map.month}-${map.day}`;
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

function onceDayLabel(iso: string | null, timeZone: string): string {
  if (!iso) return "Once";
  const target = localDateInZone(new Date(iso), timeZone);
  const now = new Date();
  const today = localDateInZone(now, timeZone);
  const tomorrow = localDateInZone(new Date(now.getTime() + 24 * 60 * 60_000), timeZone);
  if (target === today) return "Today";
  if (target === tomorrow) return "Tomorrow";
  return target;
}

function scheduleLabel(s: ChatSchedule): string {
  if (s.kind === "daily") return `Every day at ${s.timeOfDay}: ${s.body}`;
  if (s.kind === "weekdays") return `On weekdays at ${s.timeOfDay}: ${s.body}`;
  if (s.kind === "weekly") return `Every ${WEEKDAYS[s.weekday ?? 0]} at ${s.timeOfDay}: ${s.body}`;
  return `${onceDayLabel(s.nextAt ?? s.lastRunAt, s.timezone)} at ${s.timeOfDay}: ${s.body}`;
}

function initialWhen(initial?: ChatSchedule): WhenChoice {
  if (!initial) return "today";
  if (initial.kind !== "once") return initial.kind;
  const label = onceDayLabel(initial.nextAt ?? initial.lastRunAt, initial.timezone);
  return label === "Tomorrow" ? "tomorrow" : "today";
}

export type ScheduleSaveValues = {
  body: string;
  kind?: ScheduleKind;
  day?: "today" | "tomorrow";
  timeOfDay?: string;
  weekday?: number | null;
};

const runStatusLabel = (status: string) => (status === "needs" ? "Needs you" : statusLabel(status));

export function ScheduleForm({ initial, text, freedom, onSave, onCancel, openerRef }: {
  initial?: ChatSchedule;
  text: string;
  freedom: Freedom;
  onSave: (values: ScheduleSaveValues) => Promise<void>;
  onCancel: () => void;
  openerRef?: RefObject<HTMLElement | null>;
}) {
  const initRef = useRef({
    when: initialWhen(initial),
    weekday: initial?.weekday ?? 1,
    timeOfDay: initial?.timeOfDay ?? "08:00",
  });
  const [when, setWhen] = useState<WhenChoice>(initRef.current.when);
  const [weekday, setWeekday] = useState<number>(initRef.current.weekday);
  const [timeOfDay, setTimeOfDay] = useState<string>(initRef.current.timeOfDay);
  const [body, setBody] = useState<string>(() => initial?.body ?? text);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const closedByUser = useRef(false);

  const close = () => {
    closedByUser.current = true;
    onCancel();
    openerRef?.current?.focus();
  };

  useEffect(() => {
    return () => {
      if (closedByUser.current) openerRef?.current?.focus();
    };
  }, [openerRef]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    if (!body.trim()) {
      setError("Message text is required");
      return;
    }
    const kind: ScheduleKind = when === "today" || when === "tomorrow" ? "once" : when;
    const day = when === "today" || when === "tomorrow" ? when : undefined;
    const payload: ScheduleSaveValues = { body: body.trimEnd() };
    if (!initial) {
      payload.kind = kind;
      payload.day = day;
      payload.timeOfDay = timeOfDay;
      payload.weekday = kind === "weekly" ? weekday : null;
    } else {
      const init = initRef.current;
      if (when !== init.when) {
        payload.kind = kind;
        if (kind === "once") payload.day = day;
        else payload.weekday = kind === "weekly" ? weekday : null;
      }
      if (timeOfDay !== init.timeOfDay) payload.timeOfDay = timeOfDay;
      if (kind === "weekly" && weekday !== init.weekday) payload.weekday = weekday;
    }
    setBusy(true);
    try {
      await onSave(payload);
      closedByUser.current = true;
    } catch (err: any) {
      setError(err?.message || "Failed to save planned message");
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      aria-label={initial ? "Change planned message" : "Send later"}
      onSubmit={(e) => void submit(e)}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          close();
        }
      }}
      className="rounded-xl border border-white/10 bg-surface-container p-3 space-y-2 text-xs"
    >
      <div className="flex flex-wrap items-center gap-2">
        <select
          aria-label="When"
          value={when}
          disabled={busy}
          onChange={(e) => setWhen(e.target.value as WhenChoice)}
          className={FIELD}
        >
          <option value="today">Today</option>
          <option value="tomorrow">Tomorrow</option>
          <option value="daily">Every day</option>
          <option value="weekdays">On weekdays</option>
          <option value="weekly">Every week</option>
        </select>
        {when === "weekly" && (
          <select
            aria-label="Day"
            value={weekday}
            disabled={busy}
            onChange={(e) => setWeekday(Number(e.target.value))}
            className={FIELD}
          >
            {WEEKDAYS.map((name, i) => (
              <option key={name} value={i}>{name}</option>
            ))}
          </select>
        )}
        <input
          type="time"
          aria-label="Time"
          value={timeOfDay}
          disabled={busy}
          onChange={(e) => setTimeOfDay(e.target.value)}
          className={FIELD}
        />
      </div>
      <textarea
        aria-label="Message text"
        rows={2}
        value={body}
        disabled={busy}
        onChange={(e) => setBody(e.target.value)}
        className={`${FIELD} w-full h-auto py-2 resize-y`}
      />
      {freedom === "free" && (
        <p className="text-on-surface-variant">{FREE_WARNING}</p>
      )}
      {error && <p role="alert" className="text-error text-xs">{error}</p>}
      <div className="flex items-center gap-2">
        <button type="submit" disabled={busy} className={BTN_MAIN}>Save</button>
        <button type="button" disabled={busy} onClick={close} className={BTN}>Cancel</button>
      </div>
    </form>
  );
}

export function ScheduleLine({ sessionId, freedom }: { sessionId: string; freedom: Freedom }) {
  const queryClient = useQueryClient();
  const [editingId, setEditingId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const changeRefs = useRef<Map<string, HTMLButtonElement | null>>(new Map());
  const refocusIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (editingId === null && refocusIdRef.current) {
      const id = refocusIdRef.current;
      refocusIdRef.current = null;
      changeRefs.current.get(id)?.focus();
    }
  }, [editingId]);

  const q = useQuery<{ schedules: ChatSchedule[] }>({
    queryKey: ["chat", "session", sessionId, "schedules"],
    queryFn: () => api.get(`/chat/sessions/${sessionId}/schedules`) as Promise<{ schedules: ChatSchedule[] }>,
  });
  const schedules = q.data?.schedules ?? [];
  if (!schedules.length) return null;

  const invalidate = () =>
    queryClient.invalidateQueries({ queryKey: ["chat", "session", sessionId, "schedules"] });

  const remove = async (id: string) => {
    setError("");
    try {
      await api.del(`/chat/schedules/${id}`);
      await invalidate();
    } catch (err: any) {
      setError(err?.message || "Failed to delete planned message");
    }
  };

  return (
    <div className="space-y-2 text-xs text-on-surface-variant">
      {error && <p role="alert" className="text-error text-xs">{error}</p>}
      {schedules.map((s) => {
        if (editingId === s.id) {
          return (
            <ScheduleForm
              key={s.id}
              initial={s}
              text={s.body}
              freedom={s.freedom ?? freedom}
              onCancel={() => {
                refocusIdRef.current = s.id;
                setEditingId(null);
              }}
              onSave={async (values) => {
                await api.patch(`/chat/schedules/${s.id}`, values);
                setEditingId(null);
                await invalidate();
              }}
            />
          );
        }
        return (
          <div key={s.id} className="space-y-1">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <span className="min-w-0 truncate">{scheduleLabel(s)}</span>
              {s.waitingForTrust && <span>waits until you trust this chat again</span>}
              {!s.waitingForTrust && s.missedNote && <span>{s.missedNote}</span>}
              {!s.waitingForTrust && !s.missedNote && !s.enabled && s.lastRunAt && <span>Sent</span>}
              <button
                ref={(el) => { changeRefs.current.set(s.id, el); }}
                type="button"
                className="text-on-surface-variant hover:text-on-surface transition-colors duration-150"
                onClick={() => setEditingId(s.id)}
              >
                Change
              </button>
              <ConfirmButton
                question="Delete this planned message?"
                confirmLabel="Delete"
                onConfirm={() => void remove(s.id)}
                className="text-on-surface-variant hover:text-error transition-colors duration-150"
              >
                Delete
              </ConfirmButton>
            </div>
            {s.runs.length > 0 && (
              <ul className="pl-3 space-y-0.5 text-outline">
                {s.runs.slice(-3).map((r, idx) => {
                  const canOpen = !!r.sessionId && r.status !== "skipped" && r.status !== "deleted";
                  return (
                    <li key={`${r.at}-${r.sessionId ?? idx}`} className="flex flex-wrap items-center gap-x-2">
                      {canOpen ? (
                        <button
                          type="button"
                          onClick={() => go(`/chat?s=${encodeURIComponent(r.sessionId!)}`)}
                          className="hover:text-on-surface underline-offset-2 hover:underline"
                        >
                          {r.title ?? "Run"}
                        </button>
                      ) : (
                        r.title && <span>{r.title}</span>
                      )}
                      <span>{runStatusLabel(r.status)}</span>
                      {r.note && <span>{r.note}</span>}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        );
      })}
    </div>
  );
}

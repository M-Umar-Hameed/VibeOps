import { and, asc, desc, eq, inArray, lte } from "drizzle-orm";
import { db } from "../db/client.js";
import {
  actors,
  chatMessages,
  chatQuestions,
  chatSchedules,
  chatSessions,
  type Actor,
  type ChatFreedom,
  type ChatSchedule,
  type ChatScheduleKind,
  type ChatScheduleRun,
} from "../db/schema.js";
import { emitEvent } from "../api/events.js";
import { errorReason, NotFoundError, ValidationError } from "../services/errors.js";
import { isRunning } from "./live.js";
import * as store from "./store.js";
import { runTurn } from "./turns.js";

const TICK_MS = 60_000;
const MISSED_MAX_MS = 12 * 60 * 60_000;
const RUNS_CAP = 3;
const MESSAGE_MAX = 200_000;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const KINDS: readonly ChatScheduleKind[] = ["once", "daily", "weekdays", "weekly"];
const WEEKDAY_MAP: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

const isKind = (v: unknown): v is ChatScheduleKind => typeof v === "string" && (KINDS as readonly string[]).includes(v);

export type ZonedParts = { year: number; month: number; day: number; hour: number; minute: number; second: number; weekday: number };

export function validateTimezone(tz: string): string {
  if (!tz || typeof tz !== "string") throw new ValidationError("invalid time zone");
  try {
    new Intl.DateTimeFormat(undefined, { timeZone: tz });
  } catch {
    throw new ValidationError("invalid time zone");
  }
  return tz;
}

function parseTime(timeOfDay: string): { hour: number; minute: number } {
  const m = TIME_RE.exec(timeOfDay);
  if (!m) throw new ValidationError("time must be HH:MM");
  return { hour: Number(m[1]), minute: Number(m[2]) };
}

export function zonedParts(date: Date, timeZone: string): ZonedParts {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    weekday: "short",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const map: Record<string, string> = {};
  for (const p of fmt.formatToParts(date)) {
    if (p.type !== "literal") map[p.type] = p.value;
  }
  return {
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day),
    hour: Number(map.hour) % 24,
    minute: Number(map.minute),
    second: Number(map.second),
    weekday: WEEKDAY_MAP[map.weekday] ?? 0,
  };
}

function offsetMs(utcMs: number, timeZone: string): number {
  const whole = Math.floor(utcMs / 1000) * 1000;
  const p = zonedParts(new Date(whole), timeZone);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - whole;
}

const matchesLocal = (p: ZonedParts, y: number, m: number, d: number, h: number, min: number) =>
  p.year === y && p.month === m && p.day === d && p.hour === h && p.minute === min;

export function localToUtc(year: number, month: number, day: number, hour: number, minute: number, timeZone: string): Date {
  const guess = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  // Probe a full day before/after so both samples sit on opposite sides of any DST jump.
  const tBefore = guess - offsetMs(guess - 24 * 3_600_000, timeZone);
  if (matchesLocal(zonedParts(new Date(tBefore), timeZone), year, month, day, hour, minute)) {
    return new Date(tBefore);
  }
  const tAfter = guess - offsetMs(guess + 24 * 3_600_000, timeZone);
  if (matchesLocal(zonedParts(new Date(tAfter), timeZone), year, month, day, hour, minute)) {
    return new Date(tAfter);
  }
  // Spring-forward gap: lands strictly after the jump.
  return new Date(tBefore);
}

const pad2 = (n: number) => String(n).padStart(2, "0");

export function formatLocalTime(date: Date, timeZone: string): string {
  const p = zonedParts(date, timeZone);
  return `${pad2(p.hour)}:${pad2(p.minute)}`;
}

export function formatLocalDate(date: Date, timeZone: string): string {
  const p = zonedParts(date, timeZone);
  return `${p.year}-${pad2(p.month)}-${pad2(p.day)}`;
}

export function childTitle(body: string, dateStr: string): string {
  const line = body.split(/\r?\n/).map((l) => l.replace(/\s+/g, " ").trim()).find(Boolean) ?? "";
  const short = line.length > 60 ? line.slice(0, 60).trimEnd() : line;
  return `${short}, ${dateStr}`;
}

function addLocalDays(year: number, month: number, day: number, days: number) {
  const d = new Date(Date.UTC(year, month - 1, day + days));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

export type ScheduleSpec = {
  kind: ChatScheduleKind;
  timeOfDay: string;
  weekday?: number | null;
  timezone: string;
  day?: "today" | "tomorrow";
};

export function computeNextAt(spec: ScheduleSpec, afterDate: Date): Date {
  validateTimezone(spec.timezone);
  const { hour, minute } = parseTime(spec.timeOfDay);
  const base = zonedParts(afterDate, spec.timezone);
  const afterMs = afterDate.getTime();

  if (spec.kind === "once") {
    const offset = spec.day === "tomorrow" ? 1 : 0;
    const d = addLocalDays(base.year, base.month, base.day, offset);
    const target = localToUtc(d.year, d.month, d.day, hour, minute, spec.timezone);
    if (offset === 0 && target.getTime() <= afterMs) {
      throw new ValidationError("that time has already passed today");
    }
    return target;
  }

  if (spec.kind === "daily") {
    for (let offset = 0; offset <= 7; offset++) {
      const d = addLocalDays(base.year, base.month, base.day, offset);
      const t = localToUtc(d.year, d.month, d.day, hour, minute, spec.timezone);
      if (t.getTime() > afterMs) return t;
    }
  }

  if (spec.kind === "weekdays") {
    for (let offset = 0; offset <= 10; offset++) {
      const d = addLocalDays(base.year, base.month, base.day, offset);
      const t = localToUtc(d.year, d.month, d.day, hour, minute, spec.timezone);
      const wd = zonedParts(t, spec.timezone).weekday;
      if (wd !== 0 && wd !== 6 && t.getTime() > afterMs) return t;
    }
  }

  if (spec.kind === "weekly") {
    if (typeof spec.weekday !== "number" || !Number.isInteger(spec.weekday) || spec.weekday < 0 || spec.weekday > 6) {
      throw new ValidationError("weekday must be an integer from 0 to 6");
    }
    for (let offset = 0; offset <= 14; offset++) {
      const d = addLocalDays(base.year, base.month, base.day, offset);
      const t = localToUtc(d.year, d.month, d.day, hour, minute, spec.timezone);
      if (zonedParts(t, spec.timezone).weekday === spec.weekday && t.getTime() > afterMs) return t;
    }
  }

  throw new ValidationError("could not compute next run time");
}

export type ScheduleView = ChatSchedule & { waitingForTrust: boolean };

function validateBody(body: unknown): string {
  if (typeof body !== "string" || !body.trim()) throw new ValidationError("body required");
  if (body.length > MESSAGE_MAX) throw new ValidationError(`message must be at most ${MESSAGE_MAX} characters`);
  return body;
}

function validateDay(day: unknown): "today" | "tomorrow" | undefined {
  if (day === undefined || day === null) return undefined;
  if (day !== "today" && day !== "tomorrow") throw new ValidationError("day must be today or tomorrow");
  return day;
}

async function refreshRuns(rows: ChatSchedule[]): Promise<Map<string, ChatScheduleRun[]>> {
  const childIds = [...new Set(
    rows.flatMap((r) => (r.runs ?? []).map((e) => e.sessionId).filter((id): id is string => typeof id === "string" && store.UUID_RE.test(id))),
  )];
  const result = new Map<string, ChatScheduleRun[]>();
  if (!childIds.length) return result;

  const existingRows = await db.select({ id: chatSessions.id }).from(chatSessions).where(inArray(chatSessions.id, childIds));
  const existing = new Set(existingRows.map((r) => r.id));

  const openRows = await db.select({ sessionId: chatQuestions.sessionId }).from(chatQuestions)
    .where(and(inArray(chatQuestions.sessionId, childIds), eq(chatQuestions.status, "open")));
  const openQuestions = new Set(openRows.map((r) => r.sessionId));

  const assistantRows = await db.select({ sessionId: chatMessages.sessionId, meta: chatMessages.meta })
    .from(chatMessages)
    .where(and(inArray(chatMessages.sessionId, childIds), eq(chatMessages.role, "assistant")))
    .orderBy(desc(chatMessages.createdAt), desc(chatMessages.id));
  const latestStatus = new Map<string, ChatScheduleRun["status"]>();
  for (const m of assistantRows) {
    if (!latestStatus.has(m.sessionId)) {
      latestStatus.set(m.sessionId, m.meta?.status ?? "ok");
    }
  }

  for (const row of rows) {
    const updated = (row.runs ?? []).map((entry): ChatScheduleRun => {
      if (!entry.sessionId) return entry;
      if (!existing.has(entry.sessionId)) return { ...entry, status: "deleted" };
      if (openQuestions.has(entry.sessionId)) return { ...entry, status: "needs" };
      if (isRunning(entry.sessionId)) return { ...entry, status: "running" };
      const st = latestStatus.get(entry.sessionId);
      return st ? { ...entry, status: st } : entry;
    });
    result.set(row.id, updated);
  }
  return result;
}

export async function listSchedules(sessionId: string): Promise<ScheduleView[]> {
  const session = await store.getSession(sessionId);
  if (!session) return [];
  const rows = await db.select().from(chatSchedules)
    .where(eq(chatSchedules.sessionId, sessionId))
    .orderBy(asc(chatSchedules.createdAt), asc(chatSchedules.id));
  const refreshed = await refreshRuns(rows);
  const waitingForTrust = !!session.foreignRead;
  return rows.map((r) => ({
    ...r,
    runs: refreshed.get(r.id) ?? r.runs ?? [],
    waitingForTrust,
  }));
}

export type CreateScheduleInput = {
  body?: unknown;
  kind?: unknown;
  timeOfDay?: unknown;
  day?: unknown;
  weekday?: unknown;
  timezone?: unknown;
  model?: unknown;
  freedom?: unknown;
  plan?: unknown;
};

export async function createSchedule(sessionId: string, input: CreateScheduleInput, now = new Date()): Promise<ChatSchedule> {
  const session = await store.getSession(sessionId);
  if (!session) throw new NotFoundError("session not found");

  const body = validateBody(input.body);
  if (!isKind(input.kind)) throw new ValidationError("invalid schedule kind");
  if (typeof input.timeOfDay !== "string") throw new ValidationError("time must be HH:MM");
  const day = validateDay(input.day);
  const timezone = validateTimezone(
    typeof input.timezone === "string" && input.timezone
      ? input.timezone
      : Intl.DateTimeFormat().resolvedOptions().timeZone,
  );
  const weekday = input.kind === "weekly" ? input.weekday : null;
  if (input.kind === "weekly" && (typeof weekday !== "number" || !Number.isInteger(weekday) || weekday < 0 || weekday > 6)) {
    throw new ValidationError("weekday must be an integer from 0 to 6");
  }
  const model = typeof input.model === "string" && input.model ? input.model : session.model;
  let freedom: ChatFreedom = session.freedom;
  if (input.freedom !== undefined) {
    if (!store.isFreedom(input.freedom)) throw new ValidationError("invalid freedom level");
    freedom = input.freedom;
  }
  if (freedom !== "read" && !session.projectId) {
    throw new ValidationError("a chat without a project must stay at read");
  }
  if (input.plan !== undefined && typeof input.plan !== "boolean") throw new ValidationError("plan must be true or false");

  const nextAt = computeNextAt({ kind: input.kind, timeOfDay: input.timeOfDay, weekday: weekday as number | null, timezone, day }, now);
  const [row] = await db.insert(chatSchedules).values({
    sessionId,
    projectId: session.projectId,
    model,
    freedom,
    plan: input.plan === true,
    body,
    kind: input.kind,
    timeOfDay: input.timeOfDay,
    weekday: weekday as number | null,
    timezone,
    nextAt,
    enabled: true,
    runs: [],
    createdAt: now,
    updatedAt: now,
  }).returning();
  emitEvent("chat.changed", { id: sessionId });
  return row;
}

export type UpdateScheduleInput = {
  body?: unknown;
  kind?: unknown;
  timeOfDay?: unknown;
  day?: unknown;
  weekday?: unknown;
  timezone?: unknown;
  model?: unknown;
  freedom?: unknown;
  plan?: unknown;
  enabled?: unknown;
};

export async function updateSchedule(id: string, patch: UpdateScheduleInput, now = new Date()): Promise<ChatSchedule> {
  if (!store.UUID_RE.test(id)) throw new NotFoundError("schedule not found");
  const [existing] = await db.select().from(chatSchedules).where(eq(chatSchedules.id, id)).limit(1);
  if (!existing) throw new NotFoundError("schedule not found");
  const session = await store.getSession(existing.sessionId);
  if (!session) throw new NotFoundError("session not found");

  const body = patch.body !== undefined ? validateBody(patch.body) : existing.body;
  const kind = patch.kind !== undefined ? patch.kind : existing.kind;
  if (!isKind(kind)) throw new ValidationError("invalid schedule kind");
  const timeOfDay = patch.timeOfDay !== undefined ? patch.timeOfDay : existing.timeOfDay;
  if (typeof timeOfDay !== "string") throw new ValidationError("time must be HH:MM");
  const day = validateDay(patch.day);
  const timezone = patch.timezone !== undefined
    ? validateTimezone(typeof patch.timezone === "string" ? patch.timezone : "")
    : existing.timezone;
  const weekday = kind === "weekly"
    ? (patch.weekday !== undefined ? patch.weekday : existing.weekday)
    : null;
  if (kind === "weekly" && (typeof weekday !== "number" || !Number.isInteger(weekday) || weekday < 0 || weekday > 6)) {
    throw new ValidationError("weekday must be an integer from 0 to 6");
  }
  const model = patch.model !== undefined
    ? (typeof patch.model === "string" && patch.model ? patch.model : existing.model)
    : existing.model;
  let freedom = existing.freedom;
  if (patch.freedom !== undefined) {
    if (!store.isFreedom(patch.freedom)) throw new ValidationError("invalid freedom level");
    freedom = patch.freedom;
  }
  if (freedom !== "read" && !session.projectId) {
    throw new ValidationError("a chat without a project must stay at read");
  }
  if (patch.enabled !== undefined && typeof patch.enabled !== "boolean") {
    throw new ValidationError("enabled must be true or false");
  }
  if (patch.plan !== undefined && typeof patch.plan !== "boolean") throw new ValidationError("plan must be true or false");
  const plan = patch.plan !== undefined ? patch.plan === true : existing.plan;
  const enabled = patch.enabled !== undefined ? patch.enabled : existing.enabled;

  const timingChanged =
    patch.kind !== undefined ||
    patch.day !== undefined ||
    patch.timeOfDay !== undefined ||
    patch.weekday !== undefined ||
    patch.timezone !== undefined;
  const reEnabled = !existing.enabled && enabled;

  let nextAt = existing.nextAt;
  let missedNote = existing.missedNote;
  if (!enabled) {
    nextAt = null;
  } else if (timingChanged || reEnabled || !existing.nextAt) {
    nextAt = computeNextAt({ kind, timeOfDay, weekday: weekday as number | null, timezone, day }, now);
    missedNote = null;
  }

  const [row] = await db.update(chatSchedules).set({
    body,
    kind,
    timeOfDay,
    weekday: weekday as number | null,
    timezone,
    model,
    freedom,
    plan,
    enabled,
    nextAt,
    missedNote,
    updatedAt: now,
  }).where(eq(chatSchedules.id, id)).returning();
  emitEvent("chat.changed", { id: existing.sessionId });
  return row;
}

export async function deleteSchedule(id: string): Promise<void> {
  if (!store.UUID_RE.test(id)) throw new NotFoundError("schedule not found");
  const [deleted] = await db.delete(chatSchedules).where(eq(chatSchedules.id, id)).returning({ sessionId: chatSchedules.sessionId });
  if (!deleted) throw new NotFoundError("schedule not found");
  emitEvent("chat.changed", { id: deleted.sessionId });
}

async function ownerActor(): Promise<Actor | undefined> {
  const [human] = await db.select().from(actors)
    .where(and(eq(actors.kind, "human"), eq(actors.role, "admin"), eq(actors.revoked, false)))
    .orderBy(asc(actors.createdAt))
    .limit(1);
  if (human) return human;
  const [anyAdmin] = await db.select().from(actors)
    .where(and(eq(actors.role, "admin"), eq(actors.revoked, false)))
    .orderBy(asc(actors.createdAt))
    .limit(1);
  return anyAdmin;
}

async function latestAssistantStatus(sessionId: string): Promise<ChatScheduleRun["status"]> {
  const [open] = await db.select({ id: chatQuestions.id }).from(chatQuestions)
    .where(and(eq(chatQuestions.sessionId, sessionId), eq(chatQuestions.status, "open")))
    .limit(1);
  if (open) return "needs";
  const [last] = await db.select({ meta: chatMessages.meta }).from(chatMessages)
    .where(and(eq(chatMessages.sessionId, sessionId), eq(chatMessages.role, "assistant")))
    .orderBy(desc(chatMessages.createdAt), desc(chatMessages.id))
    .limit(1);
  return last?.meta?.status ?? "ok";
}

function appendRun(runs: ChatScheduleRun[] | null | undefined, entry: ChatScheduleRun): ChatScheduleRun[] {
  return [...(runs ?? []), entry].slice(-RUNS_CAP);
}

async function patchRunStatus(
  scheduleId: string,
  match: { at: string; sessionId?: string },
  status: ChatScheduleRun["status"],
): Promise<void> {
  const [cur] = await db.select({ runs: chatSchedules.runs }).from(chatSchedules).where(eq(chatSchedules.id, scheduleId)).limit(1);
  if (!cur) return;
  const runs = (cur.runs ?? []).map((r) =>
    r.at === match.at && r.sessionId === match.sessionId ? { ...r, status } : r,
  );
  await db.update(chatSchedules).set({ runs, updatedAt: new Date() }).where(eq(chatSchedules.id, scheduleId));
}

const ANSWER_POLL_MS = 1000;

async function hasOpenQuestion(sessionId: string): Promise<boolean> {
  const [open] = await db.select({ id: chatQuestions.id }).from(chatQuestions)
    .where(and(eq(chatQuestions.sessionId, sessionId), eq(chatQuestions.status, "open")))
    .limit(1);
  return !!open;
}

function waitsForAnswer(sessionId: string): { promise: Promise<void>; stop: () => void } {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  const promise = new Promise<void>((resolve) => {
    const check = () => {
      if (stopped) return;
      void hasOpenQuestion(sessionId).then((open) => {
        if (stopped) return;
        if (open) resolve();
        else {
          timer = setTimeout(check, ANSWER_POLL_MS);
          timer.unref();
        }
      }).catch(() => {
        if (stopped) return;
        timer = setTimeout(check, ANSWER_POLL_MS);
        timer.unref();
      });
    };
    timer = setTimeout(check, ANSWER_POLL_MS);
    timer.unref();
  });
  return { promise, stop: () => { stopped = true; if (timer) clearTimeout(timer); } };
}

let plannedChain: Promise<void> = Promise.resolve();
const claimed = new Set<string>();

export async function tickSchedules(opts: {
  now?: Date;
  startup?: boolean;
  actor?: Actor;
  run?: typeof runTurn;
} = {}): Promise<void> {
  const now = opts.now ?? new Date();
  const run = opts.run ?? runTurn;

  const dueRows = await db.select().from(chatSchedules)
    .where(and(eq(chatSchedules.enabled, true), lte(chatSchedules.nextAt, now)))
    .orderBy(asc(chatSchedules.nextAt), asc(chatSchedules.createdAt));

  const tasks: Promise<void>[] = [];

  for (const row of dueRows) {
    if (claimed.has(row.id) || !row.nextAt) continue;
    const session = await store.getSession(row.sessionId);
    if (!session) continue;
    if (session.foreignRead) continue;

    const due = row.nextAt;
    const ageMs = now.getTime() - due.getTime();
    const dueTime = formatLocalTime(due, row.timezone);
    const dueDate = formatLocalDate(due, row.timezone);

    if (ageMs >= MISSED_MAX_MS) {
      const nextAt = row.kind === "once" ? null : computeNextAt(row, now);
      const missedNote = `Missed ${dueTime} on ${dueDate} (older than 12 hours)`;
      const runs = appendRun(row.runs, { at: now.toISOString(), status: "skipped", note: missedNote });
      await db.update(chatSchedules).set({
        nextAt,
        enabled: row.kind !== "once",
        missedNote,
        runs,
        updatedAt: now,
      }).where(eq(chatSchedules.id, row.id));
      emitEvent("chat.changed", { id: row.sessionId });
      continue;
    }

    if (row.kind === "once" && isRunning(row.sessionId)) continue;

    const nextAt = row.kind === "once" ? null : computeNextAt(row, now);
    const lateNote = ageMs >= TICK_MS ? `was due at ${dueTime}` : undefined;
    const msgBody = lateNote ? `${row.body}\n\n[${lateNote}]` : row.body;
    const runAt = now.toISOString();

    claimed.add(row.id);

    const job = plannedChain.then(async () => {
      let targetId = row.sessionId;
      let runEntry: ChatScheduleRun = { at: runAt, status: "running", ...(lateNote ? { note: lateNote } : {}) };
      let recorded = false;
      let handoff = false;
      try {
        const [fresh] = await db.select().from(chatSchedules).where(eq(chatSchedules.id, row.id)).limit(1);
        if (!fresh || !fresh.enabled) return;
        const freshSession = await store.getSession(fresh.sessionId);
        if (!freshSession || freshSession.foreignRead) return;

        const actor = opts.actor ?? await ownerActor();
        if (!actor) return;

        if (fresh.kind !== "once") {
          const baseFreedom: ChatFreedom = row.projectId ? row.freedom : "read";
          const child = await store.createSession(
            childTitle(row.body, dueDate),
            row.model,
            row.projectId,
            store.lowerFreedom(baseFreedom, freshSession.freedom),
          );
          targetId = child.id;
          runEntry = {
            sessionId: child.id,
            title: child.title,
            at: runAt,
            status: "running",
            ...(lateNote ? { note: lateNote } : {}),
          };
        }

        await db.update(chatSchedules).set({
          nextAt,
          ...(fresh.kind === "once" ? { enabled: false } : {}),
          lastRunAt: now,
          missedNote: null,
          runs: appendRun(fresh.runs, runEntry),
          updatedAt: now,
        }).where(eq(chatSchedules.id, row.id));
        recorded = true;
        emitEvent("chat.changed", { id: row.sessionId });
        if (targetId !== row.sessionId) emitEvent("chat.changed", { id: targetId });

        const wait = waitsForAnswer(targetId);
        const onceCapped = fresh.kind === "once";
        const done = (async () => {
          if (onceCapped) store.setCap(targetId, fresh.freedom);
          try {
            await (row.plan ? run(actor, targetId, msgBody, row.model, { plan: true }) : run(actor, targetId, msgBody, row.model));
            const status = await latestAssistantStatus(targetId);
            if (recorded) await patchRunStatus(row.id, { at: runAt, sessionId: runEntry.sessionId }, status);
          } catch (e) {
            console.warn(`chat schedule ${row.id} failed: ${errorReason(e)}`);
            if (recorded) await patchRunStatus(row.id, { at: runAt, sessionId: runEntry.sessionId }, "failed").catch(() => {});
          } finally {
            if (onceCapped) store.clearCap(targetId);
            wait.stop();
            claimed.delete(row.id);
            emitEvent("chat.changed", { id: row.sessionId });
            if (targetId !== row.sessionId) emitEvent("chat.changed", { id: targetId });
          }
        })();
        handoff = true;
        await Promise.race([done, wait.promise]);
      } catch (e) {
        console.warn(`chat schedule ${row.id} failed: ${errorReason(e)}`);
        if (recorded) await patchRunStatus(row.id, { at: runAt, sessionId: runEntry.sessionId }, "failed").catch(() => {});
      } finally {
        if (!handoff) {
          claimed.delete(row.id);
          emitEvent("chat.changed", { id: row.sessionId });
          if (targetId !== row.sessionId) emitEvent("chat.changed", { id: targetId });
        }
      }
    });

    plannedChain = job;
    tasks.push(job);
  }

  await Promise.all(tasks);
}

let timer: NodeJS.Timeout | undefined;

export function startScheduler(): void {
  if (timer) return;
  void tickSchedules({ startup: true }).catch((e) => console.warn(`chat scheduler startup failed: ${errorReason(e)}`));
  timer = setInterval(() => {
    void tickSchedules().catch((e) => console.warn(`chat scheduler tick failed: ${errorReason(e)}`));
  }, TICK_MS);
  timer.unref();
}

export function stopScheduler(): void {
  if (!timer) return;
  clearInterval(timer);
  timer = undefined;
}

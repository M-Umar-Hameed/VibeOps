import { describe, it, expect, afterEach } from "vitest";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite/vector";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { app } from "../src/api/app.js";
import { db } from "../src/db/client.js";
import { chatQuestions, chatSchedules, chatSessions, projects } from "../src/db/schema.js";
import { createActor } from "../src/services/actors.js";
import { createProject } from "../src/services/projects.js";
import * as store from "../src/chat/store.js";
import { setChatAgent } from "../src/chat/turns.js";
import {
  computeNextAt,
  createSchedule,
  listSchedules,
  localToUtc,
  tickSchedules,
  updateSchedule,
} from "../src/chat/schedule.js";
import { ValidationError } from "../src/services/errors.js";

process.env.EMBED_PROVIDER = "fake";

const uniq = (p: string) => `${p}-${Date.now()}-${Math.random().toString(36).slice(2)}`;

async function makeAdmin() {
  const { actor, apiKey } = await createActor({ name: uniq("sched-admin"), kind: "human", role: "admin" });
  return { actor, headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" } };
}

describe("chat schedule", () => {
  afterEach(() => {
    setChatAgent(async () => ({ ok: true, text: "ok" }));
  });

  it("computes nextAt for every kind and rejects past time today", () => {
    // 2026-06-05 is a Friday, 10:00 in Europe/Berlin (CEST = UTC+2 -> 08:00Z).
    const now = new Date("2026-06-05T08:00:00Z");
    const tz = "Europe/Berlin";

    const onceToday = computeNextAt({ kind: "once", day: "today", timeOfDay: "12:00", timezone: tz }, now);
    expect(onceToday.toISOString()).toBe("2026-06-05T10:00:00.000Z");

    const onceTomorrow = computeNextAt({ kind: "once", day: "tomorrow", timeOfDay: "08:00", timezone: tz }, now);
    expect(onceTomorrow.toISOString()).toBe("2026-06-06T06:00:00.000Z");

    expect(() => computeNextAt({ kind: "once", day: "today", timeOfDay: "09:00", timezone: tz }, now))
      .toThrow(ValidationError);

    const daily = computeNextAt({ kind: "daily", timeOfDay: "08:00", timezone: tz }, now);
    expect(daily.toISOString()).toBe("2026-06-06T06:00:00.000Z");

    // Friday 10:00 -> next weekday at 08:00 is Monday 2026-06-08 08:00 CEST (06:00Z).
    const weekdays = computeNextAt({ kind: "weekdays", timeOfDay: "08:00", timezone: tz }, now);
    expect(weekdays.toISOString()).toBe("2026-06-08T06:00:00.000Z");

    // Weekly on Wednesday (3) at 09:00 -> 2026-06-10 09:00 CEST (07:00Z).
    const weekly = computeNextAt({ kind: "weekly", weekday: 3, timeOfDay: "09:00", timezone: tz }, now);
    expect(weekly.toISOString()).toBe("2026-06-10T07:00:00.000Z");
  });

  it("handles summer time transitions in Europe/Berlin", () => {
    const tz = "Europe/Berlin";
    // 2026-03-28 08:00 CET (UTC+1) -> 2026-03-29 08:00 CEST (UTC+2), 23 hours apart.
    const before = computeNextAt({ kind: "daily", timeOfDay: "08:00", timezone: tz }, new Date("2026-03-28T06:00:00Z"));
    expect(before.toISOString()).toBe("2026-03-28T07:00:00.000Z");
    const after = computeNextAt({ kind: "daily", timeOfDay: "08:00", timezone: tz }, before);
    expect(after.toISOString()).toBe("2026-03-29T06:00:00.000Z");
    expect((after.getTime() - before.getTime()) / 3_600_000).toBe(23);

    // Spring-forward gap: 2026-03-29 02:30 does not exist -> lands at 03:30 CEST (01:30Z).
    const gap = localToUtc(2026, 3, 29, 2, 30, tz);
    expect(gap.toISOString()).toBe("2026-03-29T01:30:00.000Z");

    // Fall-back fold: 2026-10-25 02:30 exists twice -> picks first occurrence (CEST = 00:30Z).
    const fold = localToUtc(2026, 10, 25, 2, 30, tz);
    expect(fold.toISOString()).toBe("2026-10-25T00:30:00.000Z");

    // Negative-UTC zones and zones beyond UTC+3 on DST transition days.
    expect(localToUtc(2026, 3, 8, 8, 0, "America/Los_Angeles").toISOString()).toBe("2026-03-08T15:00:00.000Z");
    expect(localToUtc(2026, 3, 8, 4, 0, "America/Los_Angeles").toISOString()).toBe("2026-03-08T11:00:00.000Z");
    expect(localToUtc(2026, 11, 1, 8, 0, "America/Los_Angeles").toISOString()).toBe("2026-11-01T16:00:00.000Z");
    expect(localToUtc(2026, 3, 8, 4, 0, "America/New_York").toISOString()).toBe("2026-03-08T08:00:00.000Z");
    expect(localToUtc(2026, 4, 5, 2, 30, "Pacific/Auckland").toISOString()).toBe("2026-04-04T13:30:00.000Z");
  });

  it("runs a once schedule in the same chat and disables it", async () => {
    const { actor } = await makeAdmin();
    const s = await store.createSession("once chat", "model-a");
    const row = await createSchedule(s.id, {
      body: "one shot",
      kind: "once",
      day: "today",
      timeOfDay: "08:00",
      timezone: "UTC",
    }, new Date("2026-06-05T07:00:00Z"));

    const seen: string[] = [];
    await tickSchedules({
      now: new Date("2026-06-05T08:00:00Z"),
      actor,
      run: async (_actor, targetId, body) => {
        seen.push(`${targetId}:${body}`);
        await store.appendMessage({ sessionId: targetId, role: "assistant", body: "done", meta: { status: "ok" } });
      },
    });

    expect(seen).toEqual([`${s.id}:one shot`]);
    const [updated] = await db.select().from(chatSchedules).where(eq(chatSchedules.id, row.id));
    expect(updated.enabled).toBe(false);
    expect(updated.nextAt).toBeNull();
    expect(updated.runs).toHaveLength(1);
    expect(updated.runs[0]?.status).toBe("ok");
  });

  it("queued schedules re-check foreignRead, disabled, and deleted state before running", async () => {
    const { actor } = await makeAdmin();
    const base = new Date("2026-06-05T07:00:00Z");
    const sA = await store.createSession("blocker", "model-a");
    const sForeign = await store.createSession("turns foreign", "model-a");
    const sDisabled = await store.createSession("turns disabled", "model-a");
    const sDeleted = await store.createSession("turns deleted", "model-a");

    await createSchedule(sA.id, { body: "first", kind: "daily", timeOfDay: "08:00", timezone: "UTC" }, base);
    const foreignRow = await createSchedule(sForeign.id, { body: "foreign", kind: "daily", timeOfDay: "08:00", timezone: "UTC" }, base);
    const disabledRow = await createSchedule(sDisabled.id, { body: "disabled", kind: "daily", timeOfDay: "08:00", timezone: "UTC" }, base);
    const deletedRow = await createSchedule(sDeleted.id, { body: "deleted", kind: "daily", timeOfDay: "08:00", timezone: "UTC" }, base);

    const ran: string[] = [];
    await tickSchedules({
      now: new Date("2026-06-05T08:00:00Z"),
      actor,
      run: async (_actor, targetId, body) => {
        ran.push(body);
        if (body === "first") {
          await store.markForeign(sForeign.id, "https://example.invalid");
          await db.update(chatSchedules).set({ enabled: false }).where(eq(chatSchedules.id, disabledRow.id));
          await db.delete(chatSchedules).where(eq(chatSchedules.id, deletedRow.id));
        }
        await store.appendMessage({ sessionId: targetId, role: "assistant", body: "ok", meta: { status: "ok" } });
      },
    });

    expect(ran).toEqual(["first"]);
    const [foreignAfter] = await db.select().from(chatSchedules).where(eq(chatSchedules.id, foreignRow.id));
    expect(foreignAfter.runs).toHaveLength(0);
    expect(foreignAfter.nextAt?.toISOString()).toBe("2026-06-05T08:00:00.000Z");
    const [disabledAfter] = await db.select().from(chatSchedules).where(eq(chatSchedules.id, disabledRow.id));
    expect(disabledAfter.runs).toHaveLength(0);
  });

  it("rejects past time today with HTTP 400 on POST /chat/sessions/:id/schedules", async () => {
    const { headers } = await makeAdmin();
    const s = await store.createSession("past check", "model-a");
    const res = await app.request(`/chat/sessions/${s.id}/schedules`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        body: "check",
        kind: "once",
        day: "today",
        timeOfDay: "00:00",
        timezone: "UTC",
      }),
    });
    expect(res.status).toBe(400);
  });

  it("makes up a missed schedule younger than 12 hours once with note", async () => {
    const { actor } = await makeAdmin();
    const s = await store.createSession("late check", "model-a");
    const created = new Date("2026-06-05T00:00:00Z");
    const row = await createSchedule(s.id, {
      body: "run checks",
      kind: "daily",
      timeOfDay: "02:00",
      timezone: "UTC",
    }, created);

    const seen: string[] = [];
    const startupNow = new Date("2026-06-05T05:00:00Z"); // 3h late (< 12h)
    await tickSchedules({
      now: startupNow,
      startup: true,
      actor,
      run: async (_actor, targetId, body) => {
        seen.push(`${targetId}:${body}`);
        await store.appendMessage({ sessionId: targetId, role: "assistant", body: "done", meta: { status: "ok" } });
      },
    });

    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain("was due at 02:00");

    // Second startup tick at the same time must not run it again.
    await tickSchedules({
      now: startupNow,
      startup: true,
      actor,
      run: async (_actor, targetId, body) => {
        seen.push(`${targetId}:${body}`);
      },
    });
    expect(seen).toHaveLength(1);

    const [updated] = await db.select().from(chatSchedules).where(eq(chatSchedules.id, row.id));
    expect(updated.nextAt?.toISOString()).toBe("2026-06-06T02:00:00.000Z");
    expect(updated.runs[0]?.note).toBe("was due at 02:00");
  });

  it("skips a missed schedule older than 12 hours and records it", async () => {
    const { actor } = await makeAdmin();
    const s = await store.createSession("too old", "model-a");
    const row = await createSchedule(s.id, {
      body: "night run",
      kind: "daily",
      timeOfDay: "02:00",
      timezone: "UTC",
    }, new Date("2026-06-05T00:00:00Z"));

    let ran = 0;
    await tickSchedules({
      now: new Date("2026-06-05T15:00:00Z"), // 13h late (>= 12h)
      startup: true,
      actor,
      run: async () => { ran++; },
    });

    expect(ran).toBe(0);
    const [updated] = await db.select().from(chatSchedules).where(eq(chatSchedules.id, row.id));
    expect(updated.missedNote).toContain("02:00");
    expect(updated.missedNote).toContain("older than 12 hours");
    expect(updated.runs).toHaveLength(1);
    expect(updated.runs[0]?.status).toBe("skipped");
    expect(updated.nextAt?.toISOString()).toBe("2026-06-06T02:00:00.000Z");
  });

  it("two schedules due at the same minute run one after the other", async () => {
    const { actor } = await makeAdmin();
    const s1 = await store.createSession("first", "model-a");
    const s2 = await store.createSession("second", "model-a");
    const base = new Date("2026-06-05T07:00:00Z");
    await createSchedule(s1.id, { body: "job one", kind: "daily", timeOfDay: "08:00", timezone: "UTC" }, base);
    await createSchedule(s2.id, { body: "job two", kind: "daily", timeOfDay: "08:00", timezone: "UTC" }, base);

    let active = 0;
    let maxActive = 0;
    const order: string[] = [];

    await tickSchedules({
      now: new Date("2026-06-05T08:00:00Z"),
      actor,
      run: async (_actor, targetId, body) => {
        active++;
        maxActive = Math.max(maxActive, active);
        order.push(`start:${body}`);
        await new Promise((r) => setTimeout(r, 30));
        await store.appendMessage({ sessionId: targetId, role: "assistant", body: "done", meta: { status: "ok" } });
        order.push(`end:${body}`);
        active--;
      },
    });

    expect(maxActive).toBe(1);
    expect(order).toEqual([
      "start:job one",
      "end:job one",
      "start:job two",
      "end:job two",
    ]);
  });

  it("does not run a schedule for a chat marked foreignRead", async () => {
    const { actor } = await makeAdmin();
    const s = await store.createSession("marked", "model-a");
    await store.markForeign(s.id, "https://example.invalid");
    await createSchedule(s.id, { body: "auto check", kind: "daily", timeOfDay: "08:00", timezone: "UTC" }, new Date("2026-06-05T07:00:00Z"));

    let ran = 0;
    await tickSchedules({
      now: new Date("2026-06-05T08:00:00Z"),
      actor,
      run: async () => { ran++; },
    });

    expect(ran).toBe(0);
    const list = await listSchedules(s.id);
    expect(list).toHaveLength(1);
    expect(list[0].waitingForTrust).toBe(true);
    expect(list[0].runs).toHaveLength(0);
  });

  it("does not run a schedule when enabled is false", async () => {
    const { actor } = await makeAdmin();
    const s = await store.createSession("disabled", "model-a");
    const row = await createSchedule(s.id, { body: "off job", kind: "daily", timeOfDay: "08:00", timezone: "UTC" }, new Date("2026-06-05T07:00:00Z"));
    await updateSchedule(row.id, { enabled: false }, new Date("2026-06-05T07:30:00Z"));

    let ran = 0;
    await tickSchedules({
      now: new Date("2026-06-05T08:00:00Z"),
      actor,
      run: async () => { ran++; },
    });
    expect(ran).toBe(0);
  });

  it("repeated schedule creates child chats with project/model/level and keeps last 3 runs", async () => {
    const { actor } = await makeAdmin();
    const proj = await createProject({ key: uniq("schedp").toLowerCase(), name: "Sched project" });
    const s = await store.createSession("daily parent", "model-a", proj.id, "edit");
    const row = await createSchedule(s.id, {
      body: "check failed checks",
      kind: "daily",
      timeOfDay: "08:00",
      timezone: "UTC",
      model: "model-a",
      freedom: "edit",
    }, new Date("2026-06-01T07:00:00Z"));

    const childIds: string[] = [];
    for (let day = 1; day <= 4; day++) {
      await tickSchedules({
        now: new Date(`2026-06-0${day}T08:00:00Z`),
        actor,
        run: async (_actor, targetId) => {
          childIds.push(targetId);
          await store.appendMessage({ sessionId: targetId, role: "assistant", body: "ok", meta: { status: "ok" } });
        },
      });
    }

    expect(childIds).toHaveLength(4);
    for (let i = 0; i < 4; i++) {
      const child = await store.getSession(childIds[i]);
      expect(child?.projectId).toBe(proj.id);
      expect(child?.model).toBe("model-a");
      expect(child?.freedom).toBe("edit");
      expect(child?.title).toBe(`check failed checks, 2026-06-0${i + 1}`);
    }

    const [updated] = await db.select().from(chatSchedules).where(eq(chatSchedules.id, row.id));
    expect(updated.runs).toHaveLength(3);
    expect(updated.runs.map((r) => r.sessionId)).toEqual(childIds.slice(1));
    expect(updated.runs.every((r) => r.status === "ok")).toBe(true);
  });

  it("deleting a chat deletes its schedules via API and via SQL cascade", async () => {
    const { headers } = await makeAdmin();
    const s1 = await store.createSession("del api", "model-a");
    const row1 = await createSchedule(s1.id, { body: "bye", kind: "daily", timeOfDay: "08:00", timezone: "UTC" }, new Date("2026-06-05T07:00:00Z"));

    const del = await app.request(`/chat/sessions/${s1.id}`, { method: "DELETE", headers });
    expect(del.status).toBe(200);
    expect(await db.select().from(chatSchedules).where(eq(chatSchedules.id, row1.id))).toHaveLength(0);

    const s2 = await store.createSession("del sql", "model-a");
    const row2 = await createSchedule(s2.id, { body: "bye sql", kind: "daily", timeOfDay: "08:00", timezone: "UTC" }, new Date("2026-06-05T07:00:00Z"));
    await db.delete(chatSessions).where(eq(chatSessions.id, s2.id));
    expect(await db.select().from(chatSchedules).where(eq(chatSchedules.id, row2.id))).toHaveLength(0);
  });

  it("migration 0040 runs on an empty database and on a filled pre-0040 database", async () => {
    const empty = new PGlite({ extensions: { vector } });
    try {
      await empty.exec("CREATE EXTENSION IF NOT EXISTS vector");
      const emptyDb = drizzlePglite(empty as never);
      await migrate(emptyDb as never, { migrationsFolder: "drizzle" });
      const res = await empty.query<{ t: string | null }>("SELECT to_regclass('chat_schedules') AS t");
      expect(res.rows[0]?.t).toBe("chat_schedules");
    } finally {
      await empty.close();
    }

    const tmp = mkdtempSync(path.join(tmpdir(), "mig-0040-"));
    const filled = new PGlite({ extensions: { vector } });
    try {
      await filled.exec("CREATE EXTENSION IF NOT EXISTS vector");
      cpSync("drizzle", tmp, { recursive: true });
      const journalPath = path.join(tmp, "meta", "_journal.json");
      const journal = JSON.parse(readFileSync(journalPath, "utf-8"));
      journal.entries = journal.entries.filter((e: { idx: number }) => e.idx < 40);
      writeFileSync(journalPath, JSON.stringify(journal, null, 2));
      rmSync(path.join(tmp, "0040_chat_schedules.sql"), { force: true });

      const filledDb = drizzlePglite(filled as never);
      await migrate(filledDb as never, { migrationsFolder: tmp });

      const p = await filled.query<{ id: string }>(
        "INSERT INTO projects (key, name) VALUES ('migp', 'Mig Project') RETURNING id",
      );
      const pid = p.rows[0].id;
      const s = await filled.query<{ id: string }>(
        "INSERT INTO chat_sessions (title, model, project_id, freedom) VALUES ('Existing', 'model-a', $1, 'ask') RETURNING id",
        [pid],
      );
      const sid = s.rows[0].id;

      await migrate(filledDb as never, { migrationsFolder: "drizzle" });

      const kept = await filled.query<{ title: string }>("SELECT title FROM chat_sessions WHERE id = $1", [sid]);
      expect(kept.rows[0]?.title).toBe("Existing");

      await filled.query(
        "INSERT INTO chat_schedules (session_id, project_id, model, freedom, body, kind, time_of_day, timezone) VALUES ($1, $2, 'model-a', 'ask', 'hello', 'daily', '08:00', 'UTC')",
        [sid, pid],
      );
      await filled.query("DELETE FROM chat_sessions WHERE id = $1", [sid]);
      const left = await filled.query("SELECT id FROM chat_schedules WHERE session_id = $1", [sid]);
      expect(left.rows).toHaveLength(0);
    } finally {
      await filled.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  it("keeps a planned row due until its turn begins", async () => {
    const { actor } = await makeAdmin();
    const s1 = await store.createSession("first due", "model-a");
    const s2 = await store.createSession("second due", "model-a");
    const base = new Date("2026-06-05T07:00:00Z");
    const due = new Date("2026-06-05T08:00:00Z");
    const r1 = await createSchedule(s1.id, { body: "first job", kind: "daily", timeOfDay: "08:00", timezone: "UTC" }, base);
    const r2 = await createSchedule(s2.id, { body: "second job", kind: "daily", timeOfDay: "08:00", timezone: "UTC" }, base);

    let enteredFirst!: () => void;
    let releaseFirst!: () => void;
    const firstEntered = new Promise<void>((r) => { enteredFirst = r; });
    const firstGate = new Promise<void>((r) => { releaseFirst = r; });

    const tick = tickSchedules({
      now: due,
      actor,
      run: async (_actor, targetId, body) => {
        if (body === "first job") {
          enteredFirst();
          await firstGate;
        }
        await store.appendMessage({ sessionId: targetId, role: "assistant", body: "ok", meta: { status: "ok" } });
      },
    });

    try {
      await firstEntered;
      const [row1Mid] = await db.select().from(chatSchedules).where(eq(chatSchedules.id, r1.id));
      const [row2Mid] = await db.select().from(chatSchedules).where(eq(chatSchedules.id, r2.id));
      expect(row1Mid.nextAt?.toISOString()).toBe("2026-06-06T08:00:00.000Z");
      expect(row2Mid.nextAt?.toISOString()).toBe("2026-06-05T08:00:00.000Z");
      expect(row2Mid.lastRunAt).toBeNull();
      expect(row2Mid.runs).toHaveLength(0);
    } finally {
      releaseFirst();
      await tick.catch(() => {});
    }
    const [row2After] = await db.select().from(chatSchedules).where(eq(chatSchedules.id, r2.id));
    expect(row2After.nextAt?.toISOString()).toBe("2026-06-06T08:00:00.000Z");
    expect(row2After.runs).toHaveLength(1);
    expect(row2After.runs[0]?.status).toBe("ok");
  });

  it("starts the next planned turn while one waits for an answer", async () => {
    const { actor } = await makeAdmin();
    const s1 = await store.createSession("asks question", "model-a");
    const s2 = await store.createSession("runs anyway", "model-a");
    const base = new Date("2026-06-05T07:00:00Z");
    const due = new Date("2026-06-05T08:00:00Z");
    await createSchedule(s1.id, { body: "ask job", kind: "daily", timeOfDay: "08:00", timezone: "UTC" }, base);
    await createSchedule(s2.id, { body: "next job", kind: "daily", timeOfDay: "08:00", timezone: "UTC" }, base);

    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => { releaseFirst = r; });
    const started: string[] = [];

    const tick = tickSchedules({
      now: due,
      actor,
      run: async (_actor, targetId, body) => {
        started.push(body);
        if (body === "ask job") {
          await db.insert(chatQuestions).values({
            sessionId: targetId,
            turnId: "00000000-0000-0000-0000-000000000001",
            tool: "Bash",
            summary: "ok?",
            status: "open",
          });
          await firstGate;
        }
        await store.appendMessage({ sessionId: targetId, role: "assistant", body: "done", meta: { status: "ok" } });
      },
    });

    try {
      await Promise.race([
        tick,
        new Promise((_r, rej) => setTimeout(() => rej(new Error("second schedule stayed blocked behind open question")), 3_000)),
      ]);
      expect(started).toEqual(["ask job", "next job"]);
    } finally {
      releaseFirst();
      await tick.catch(() => {});
    }
  });

  it("skips a row older than 12 hours on a tick without startup", async () => {
    const { actor } = await makeAdmin();
    const s = await store.createSession("sleep old", "model-a");
    const row = await createSchedule(s.id, {
      body: "sleep night run",
      kind: "daily",
      timeOfDay: "02:00",
      timezone: "UTC",
    }, new Date("2026-06-05T00:00:00Z"));

    let ran = 0;
    await tickSchedules({
      now: new Date("2026-06-05T22:00:00Z"), // 20h late, no startup flag
      actor,
      run: async () => { ran++; },
    });

    expect(ran).toBe(0);
    const [updated] = await db.select().from(chatSchedules).where(eq(chatSchedules.id, row.id));
    expect(updated.missedNote).toContain("02:00");
    expect(updated.missedNote).toContain("older than 12 hours");
    expect(updated.runs[0]?.status).toBe("skipped");
  });

  it("adds the was due note on a late tick without startup", async () => {
    const { actor } = await makeAdmin();
    const s = await store.createSession("sleep late", "model-a");
    const row = await createSchedule(s.id, {
      body: "morning check",
      kind: "daily",
      timeOfDay: "08:00",
      timezone: "UTC",
    }, new Date("2026-06-05T00:00:00Z"));

    const seen: string[] = [];
    await tickSchedules({
      now: new Date("2026-06-05T09:30:00Z"), // 90m late, no startup flag
      actor,
      run: async (_actor, targetId, body) => {
        seen.push(body);
        await store.appendMessage({ sessionId: targetId, role: "assistant", body: "done", meta: { status: "ok" } });
      },
    });

    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain("was due at 08:00");
    const [updated] = await db.select().from(chatSchedules).where(eq(chatSchedules.id, row.id));
    expect(updated.runs[0]?.note).toBe("was due at 08:00");
  });
});

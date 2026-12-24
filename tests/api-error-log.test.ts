import { beforeEach, expect, test, vi } from "vitest";
import { app } from "../src/api/app.js";
import { createActor } from "../src/services/actors.js";
import { resetMetrics, snapshot } from "../src/services/metrics.js";
import { getSystemLogs } from "../src/services/system.js";
import { errorReason } from "../src/services/errors.js";
import { db } from "../src/db/client.js";
import { DrizzleQueryError, sql } from "drizzle-orm";

const TOKEN = ["sk", "abcdefghij0123456789"].join("-");
app.get("/__test/boom", () => { throw new Error("boom " + TOKEN); });
app.get("/__test/db", async (c) => c.json(await db.execute(sql`select ${"private text"}::text from no_such_table`)));

beforeEach(() => resetMetrics());

test("unhandled error returns 500 with errorId and logs it redacted", async () => {
  const { apiKey } = await createActor({ name: "err-log", kind: "human", role: "admin" });
  const spy = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const res = await app.request("/__test/boom?q=secretquery", { headers: { Authorization: `Bearer ${apiKey}` } });
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.error).toBe("internal error");
    expect(body.errorId).toMatch(/^[0-9a-f]{8}$/);
    expect(JSON.stringify(body)).not.toContain("boom");

    expect(spy).toHaveBeenCalledTimes(1);
    const line = String(spy.mock.calls[0][0]);
    expect(line).toContain(body.errorId);
    expect(line).toContain("GET /__test/boom");
    expect(line).toContain("[redacted]");
    expect(line).not.toContain(TOKEN);
    expect(line).not.toContain("secretquery");
    expect(line).not.toContain(apiKey);

    expect(snapshot().counters["err.500"]).toBe(1);

    const logs = await getSystemLogs();
    const entry = logs.find((l) => l.level === "error" && l.message.includes(body.errorId));
    expect(entry).toBeDefined();
    expect(entry!.message).not.toContain(TOKEN);
  } finally {
    spy.mockRestore();
  }
});

test("a failed query is logged with the database's reason and the stack, not its parameters", async () => {
  const { apiKey } = await createActor({ name: "err-log-db", kind: "human", role: "admin" });
  const spy = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const res = await app.request("/__test/db", { headers: { Authorization: `Bearer ${apiKey}` } });
    expect(res.status).toBe(500);
    const line = String(spy.mock.calls[0][0]);
    expect(line).toContain('GET /__test/db Error: relation "no_such_table" does not exist\n    at ');
    expect(line).not.toMatch(/private text|Failed query|params:/);
  } finally {
    spy.mockRestore();
  }
});

test("errorReason names the cause, or its code when it has no message, and stays short", () => {
  const failed = (cause?: Error) => errorReason(new DrizzleQueryError("select $1", ["private text"], cause));
  expect(failed(new Error("PGlite is closed"))).toBe("PGlite is closed");
  // What node gives for localhost when no database listens there.
  expect(failed(Object.assign(new AggregateError([]), { code: "ECONNREFUSED" }))).toBe("ECONNREFUSED");
  expect(failed()).toBe("query failed");
  expect(failed(new Error(`invalid input syntax for type vector: "[${"0.5,".repeat(1024)}"`))).toHaveLength(300);
  expect(errorReason(new Error("no such file"))).toBe("no such file");
});

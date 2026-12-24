import { expect, test } from "vitest";
import { mkdtempSync, rmSync, existsSync, writeFileSync, readFileSync, mkdirSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openEmbedded, EmbeddedDbOpenError, EmbeddedDbLockedError, closeEmbedded, lockAddress, yieldBetweenStatements, reopenOnWasmFault } from "../src/db/lifecycle.js";
import { DatabaseDownError } from "../src/services/errors.js";

test("openEmbedded happy path returns a usable client", { timeout: 60_000 }, async () => {
  const { PGlite } = await import("@electric-sql/pglite");
  const { vector } = await import("@electric-sql/pglite/vector");
  const dir = mkdtempSync(join(tmpdir(), "vibeops-ok-"));
  const { client } = await openEmbedded(dir, {
    makeClient: (d) => new PGlite(d, { extensions: { vector } }),
    now: () => "unused",
  });
  const r = await client.query("select 1 as n");
  expect((r.rows as { n: number }[])[0].n).toBe(1);
  await closeEmbedded(client, dir);
  rmSync(dir, { recursive: true, force: true });
});

test("openEmbedded on open failure makes NO copy, preserves original, points at latest good snapshot", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vibeops-bad-"));
  writeFileSync(join(dir, "original"), "data");
  const good = `${dir}.good-2026-08-03T00-00-00-000Z`;
  mkdirSync(good);
  writeFileSync(join(good, "marker"), "ok");

  const fakeClient = {
    exec: async () => { throw new Error("PANIC:  could not locate a valid checkpoint record"); },
    close: async () => {},
  };

  let err: EmbeddedDbOpenError | undefined;
  try {
    await openEmbedded(dir, { makeClient: () => fakeClient as never, now: () => "2026-08-03T00-00-00-000Z" });
  } catch (e) {
    err = e as EmbeddedDbOpenError;
  }
  expect(err).toBeInstanceOf(EmbeddedDbOpenError);
  expect(existsSync(`${dir}.broken-2026-08-03T00-00-00-000Z`)).toBe(false); // NO failure copy
  expect(existsSync(join(dir, "original"))).toBe(true);                     // original untouched
  expect(readFileSync(join(dir, "original"), "utf-8")).toBe("data");
  expect(err!.dataDir).toBe(dir);
  expect(err!.backupPath).toBe(good);                                       // points at known-good snapshot

  rmSync(dir, { recursive: true, force: true });
  rmSync(good, { recursive: true, force: true });
});

const mk = async (dir: string) => {
  const { PGlite } = await import("@electric-sql/pglite");
  const { vector } = await import("@electric-sql/pglite/vector");
  return openEmbedded(dir, {
    makeClient: (d) => new PGlite(d, { extensions: { vector } }),
    now: () => "x",
  });
};

test("second open in the same process refuses, naming the holder pid", { timeout: 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "vibeops-lock2-"));
  const { client } = await mk(dir);
  let err: EmbeddedDbLockedError | undefined;
  try { await mk(dir); } catch (e) { err = e as EmbeddedDbLockedError; }
  expect(err).toBeInstanceOf(EmbeddedDbLockedError);
  expect(err!.message).toContain(String(process.pid));
  await closeEmbedded(client, dir);
  rmSync(dir, { recursive: true, force: true });
});

test("an old .vibeops-lock from a previous version does not block startup and is removed", { timeout: 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "vibeops-legacy-"));
  writeFileSync(join(dir, ".vibeops-lock"), `${process.pid} ${Date.now()}`); // a live pid
  const { client } = await mk(dir);
  expect(existsSync(join(dir, ".vibeops-lock"))).toBe(false);
  await closeEmbedded(client, dir);
  rmSync(dir, { recursive: true, force: true });
});

test("closeEmbedded releases the lock and is idempotent", { timeout: 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "vibeops-rel-"));
  const { client } = await mk(dir);
  await closeEmbedded(client, dir);
  await closeEmbedded(client, dir);
  const again = await mk(dir);
  await closeEmbedded(again.client, dir);
  rmSync(dir, { recursive: true, force: true });
});

test("a failed open releases the lock", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vibeops-failrel-"));
  const bad = { exec: async () => { throw new Error("boom"); }, close: async () => {} };
  await expect(openEmbedded(dir, { makeClient: () => bad as never, now: () => "x" })).rejects.toBeInstanceOf(EmbeddedDbOpenError);
  const good = { closed: false, exec: async () => {}, async close() { this.closed = true; } };
  const { client } = await openEmbedded(dir, { makeClient: () => good as never, now: () => "x" });
  await closeEmbedded(client, dir);
  rmSync(dir, { recursive: true, force: true });
});

test("lockAddress is stable per dir and case-insensitive on Windows", () => {
  const dir = join(tmpdir(), "vibeops-addr");
  expect(lockAddress(dir)).toBe(lockAddress(dir + "/"));
  expect(lockAddress(dir)).not.toBe(lockAddress(join(tmpdir(), "vibeops-addr-other")));
  if (process.platform === "win32") {
    expect(lockAddress(dir.toUpperCase())).toBe(lockAddress(dir));
    expect(lockAddress(dir).startsWith("\\\\.\\pipe\\vibeops-db-")).toBe(true);
  }
});

test("yieldBetweenStatements gives the event loop a turn before each statement", async () => {
  const seen: unknown[][] = [];
  const reply = new Uint8Array([7]);
  const fake = { execProtocolRaw: async (...args: unknown[]) => { seen.push(args); return reply; } };
  const client = yieldBetweenStatements(fake as never) as unknown as typeof fake;
  let turned = false;
  setImmediate(() => { turned = true; });
  const message = new Uint8Array([1]);
  const options = { syncToFs: false };
  const out = await client.execProtocolRaw(message, options);
  expect(turned).toBe(true);
  expect(out).toBe(reply);
  expect(seen).toEqual([[message, options]]);
});

test("a transaction of embedded statements no longer starves the event loop", { timeout: 60_000 }, async () => {
  const { PGlite } = await import("@electric-sql/pglite");
  const client = yieldBetweenStatements(new PGlite());
  await client.exec("create table t (n int)");
  let turns = 0;
  const probe = setInterval(() => { turns++; }, 1);
  await client.transaction(async (tx) => {
    for (let i = 0; i < 200; i++) await tx.query("insert into t values ($1)", [i]);
  });
  const r = await client.query("select count(*)::int as n from t");
  clearInterval(probe);
  expect((r.rows as { n: number }[])[0].n).toBe(200);
  expect(turns).toBeGreaterThan(0);
  await client.close();
});

// Embedded lane: fails unless client.ts wraps its PGlite. On the Postgres lane
// every query is real network I/O, so it holds there trivially.
test("the server's own database client yields between statements", { timeout: 60_000 }, async () => {
  const { db } = await import("../src/db/client.js");
  const { sql } = await import("drizzle-orm");
  let turns = 0;
  const probe = setInterval(() => { turns++; }, 1);
  for (let i = 0; i < 200; i++) await db.execute(sql`select 1`);
  clearInterval(probe);
  expect(turns).toBeGreaterThan(0);
});

const OVERSIZED = "select repeat('x', 20 * 1024 * 1024) as big";

test("reopenOnWasmFault: an oversized result fails once, then the same dir serves committed data", { timeout: 120_000 }, async () => {
  const { PGlite } = await import("@electric-sql/pglite");
  const { vector } = await import("@electric-sql/pglite/vector");
  const { drizzle } = await import("drizzle-orm/pglite");
  const { sql } = await import("drizzle-orm");
  const dir = mkdtempSync(join(tmpdir(), "vibeops-fault-"));
  const make = () => new PGlite(dir, { extensions: { vector } });
  let reopens = 0;
  const client = reopenOnWasmFault(make(), async () => { reopens++; return make(); });
  const d = drizzle(client as never);
  await d.execute(sql`create table kv (k text primary key, v text)`);
  await d.transaction(async (tx) => { await tx.execute(sql`insert into kv values ('a', '1')`); });

  await expect(client.query(OVERSIZED)).rejects.toThrow();
  expect(reopens).toBe(1);
  const rows = (await d.execute(sql`select v from kv where k = 'a'`)) as unknown as { rows: { v: string }[] };
  expect(rows.rows).toEqual([{ v: "1" }]);
  await d.transaction(async (tx) => { await tx.execute(sql`insert into kv values ('b', '2')`); });
  expect((await client.query("select count(*)::int n from kv")).rows).toEqual([{ n: 2 }]);
  expect(reopens).toBe(1);
  await client.close();
  rmSync(dir, { recursive: true, force: true });
});

test("the server's own database client recovers from an oversized result", { timeout: 120_000 }, async () => {
  const { db, isEmbedded } = await import("../src/db/client.js");
  if (!isEmbedded) return;
  const { sql } = await import("drizzle-orm");
  await expect(db.execute(sql.raw(OVERSIZED))).rejects.toThrow();
  const r = (await db.execute(sql`select 1 as n`)) as unknown as { rows: { n: number }[] };
  expect(r.rows).toEqual([{ n: 1 }]);
});

test("reopenOnWasmFault heals a corrupted index once per 10 minutes", async () => {
  const MSG = 'right sibling\'s left-link doesn\'t match: block 41 links to 75 instead of expected 21 in index "events_pkey"';
  const calls: string[] = [];
  let failuresLeft = 1;
  const fake = {
    closed: false,
    query: async (sql: string) => {
      calls.push(sql);
      if (sql.startsWith("REINDEX")) return { rows: [] };
      if (failuresLeft-- > 0) throw Object.assign(new Error(MSG), { code: "XX002" });
      return { rows: [{ ok: 1 }] };
    },
    exec: async () => [],
    transaction: async () => undefined,
  };
  const client = reopenOnWasmFault(fake as never, async () => { throw new Error("no reopen"); });

  await expect(client.query("insert into events ...")).resolves.toEqual({ rows: [{ ok: 1 }] });
  expect(calls.filter((c) => c.startsWith("REINDEX"))).toEqual(['REINDEX INDEX "events_pkey"']);

  failuresLeft = 1;
  await expect(client.query("insert into events ...")).rejects.toThrow(/events_pkey/);
  expect(calls.filter((c) => c.startsWith("REINDEX"))).toHaveLength(1);
});

test("reopenOnWasmFault index heal handles cause-wrapped errors, exec, transaction, and REINDEX failures", async () => {
  const MSG = 'block 41 in index "events_pkey"';
  const calls: string[] = [];
  let execFails = 1;
  let txCalls = 0;
  let reindexFails = false;
  const fake = {
    closed: false,
    query: async (sql: string) => {
      calls.push(sql);
      if (sql.startsWith("REINDEX")) {
        if (reindexFails) throw new Error("reindex boom");
        return { rows: [] };
      }
      throw Object.assign(new Error("original query failure"), { code: "XX001", message: 'bad page in index "bad_idx"' });
    },
    exec: async (sql: string) => {
      calls.push(`exec:${sql}`);
      if (execFails-- > 0) {
        throw Object.assign(new Error("Failed query"), { cause: { code: "XX002", message: MSG } });
      }
      return [];
    },
    transaction: async (cb: () => Promise<unknown>) => {
      txCalls++;
      return cb();
    },
  };
  const client = reopenOnWasmFault(fake as never, async () => { throw new Error("no reopen"); });

  await expect(client.exec("insert into events ...")).resolves.toEqual([]);
  expect(calls.filter((c) => c.startsWith("REINDEX"))).toEqual(['REINDEX INDEX "events_pkey"']);

  await expect(
    client.transaction(async () => {
      throw Object.assign(new Error('corrupt in index "tx_idx"'), { code: "XX002" });
    }),
  ).rejects.toThrow(/tx_idx/);
  expect(txCalls).toBe(1);
  expect(calls.filter((c) => c.startsWith("REINDEX"))).toEqual([
    'REINDEX INDEX "events_pkey"',
    'REINDEX INDEX "tx_idx"',
  ]);

  reindexFails = true;
  await expect(client.query("select 1")).rejects.toThrow(/bad_idx/);
});

function fakeEngine(query: () => Promise<unknown>) {
  return { closed: false, query, exec: async () => [], transaction: async () => undefined, close: async () => {} };
}

test("reopenOnWasmFault: when the reopen fails, the stopped engine never answers again", async () => {
  let faulted = false;
  const fake = fakeEngine(async () => {
    if (faulted) return { rows: [] }; // what a stopped engine really does
    faulted = true;
    throw new WebAssembly.RuntimeError("Aborted()");
  });
  let gaveUp = 0;
  const client = reopenOnWasmFault(fake as never, async () => { throw new Error("no space left"); }, () => { gaveUp++; });

  await expect(client.query("select 1")).rejects.toBeInstanceOf(DatabaseDownError);
  await expect(client.query("select 1")).rejects.toThrow(/could not be opened again: no space left/);
  await expect(client.exec("select 1")).rejects.toBeInstanceOf(DatabaseDownError);
  await expect(client.transaction(async () => 1)).rejects.toBeInstanceOf(DatabaseDownError);
  await expect(client.close()).rejects.toBeInstanceOf(DatabaseDownError);
  expect(client.closed).toBe(false);
  expect(gaveUp).toBe(1);
});

test("reopenOnWasmFault: a call that was running on the faulted instance is refused although it came back", async () => {
  let release!: () => void;
  const slow = new Promise<void>((r) => (release = r));
  let n = 0;
  const first = fakeEngine(async () => {
    if (n++ === 0) { await slow; return { rows: [] }; }
    throw new WebAssembly.RuntimeError("Aborted()");
  });
  const second = fakeEngine(async () => ({ rows: [{ ok: 1 }] }));
  const client = reopenOnWasmFault(first as never, async () => second as never, () => {});

  const running = client.query("select 1");
  const fault = client.query("select 2");
  await expect(fault).rejects.toThrow(/Aborted/);
  release();
  await expect(running).rejects.toThrow(/opened again during this call/);
  await expect(client.query("select 3")).resolves.toEqual({ rows: [{ ok: 1 }] });
});

test("a link to the data folder is the same lock, also for a folder that did not exist yet", { timeout: 60_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "vibeops-link-"));
  const dir = join(root, "data");
  const link = join(root, "link");
  const good = { closed: false, exec: async () => {}, async close() { this.closed = true; } };
  const open = (d: string) => openEmbedded(d, { makeClient: () => good as never, now: () => "x" });

  const first = await open(dir);
  symlinkSync(dir, link, "junction");
  expect(lockAddress(link)).toBe(lockAddress(dir));
  await expect(open(link)).rejects.toBeInstanceOf(EmbeddedDbLockedError);
  await closeEmbedded(first.client, dir);
  good.closed = false;
  await closeEmbedded((await open(link)).client, link);
  rmSync(root, { recursive: true, force: true });
});

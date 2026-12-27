import { afterAll, expect, test } from "vitest";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import { PG_BASE } from "../src/runtime/slice.js";
import { ensureSharedSchema } from "./global-setup.js";
import { EMBEDDED } from "./helpers/embedded.js";

const admin = postgres(`${PG_BASE}/postgres`, { max: 1 });
const created: string[] = [];

async function freshDb(): Promise<ReturnType<typeof postgres>> {
  const name = `migdrift_${randomUUID().replace(/-/g, "")}`;
  await admin.unsafe(`CREATE DATABASE ${name}`);
  created.push(name);
  return postgres(`${PG_BASE}/${name}`, { max: 1 });
}

afterAll(async () => {
  for (const name of created) {
    await admin.unsafe(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${name}' AND pid <> pg_backend_pid()`,
    );
    await admin.unsafe(`DROP DATABASE IF EXISTS ${name}`);
  }
  await admin.end();
}, 60_000);

test.skipIf(EMBEDDED)("empty database is provisioned from scratch", async () => {
  const sql = await freshDb();
  try {
    await ensureSharedSchema(sql);
    const [a] = await sql`SELECT to_regclass('public.actors') IS NOT NULL AS ok`;
    const [m] = await sql`SELECT to_regclass('drizzle.__drizzle_migrations') IS NOT NULL AS ok`;
    expect(a.ok).toBe(true);
    expect(m.ok).toBe(true);
  } finally {
    await sql.end();
  }
});

test.skipIf(EMBEDDED)("up-to-date database is untouched and does not replay 0000", async () => {
  const sql = await freshDb();
  try {
    await ensureSharedSchema(sql);
    const [{ count: before }] = await sql`SELECT count(*)::int AS count FROM drizzle.__drizzle_migrations`;
    await ensureSharedSchema(sql); // must not throw; a 0000 replay would raise 42710
    const [{ count: after }] = await sql`SELECT count(*)::int AS count FROM drizzle.__drizzle_migrations`;
    expect(after).toBe(before);
  } finally {
    await sql.end();
  }
});

test.skipIf(EMBEDDED)("a tracked database behind the migration folder is brought current", async () => {
  const sql = await freshDb();
  // The folder as it was before its last entry.
  const older = mkdtempSync(join(tmpdir(), "drizzle-older-"));
  const applied = async () => (await sql`SELECT count(*)::int AS count FROM drizzle.__drizzle_migrations`)[0].count;
  try {
    cpSync("drizzle", older, { recursive: true });
    const file = join(older, "meta", "_journal.json");
    const journal = JSON.parse(readFileSync(file, "utf-8"));
    const all = journal.entries.length;
    journal.entries.pop();
    writeFileSync(file, JSON.stringify(journal));
    await sql`CREATE EXTENSION IF NOT EXISTS vector`;
    await migrate(drizzle(sql), { migrationsFolder: older });
    expect(await applied()).toBe(all - 1);
    await ensureSharedSchema(sql);
    expect(await applied()).toBe(all);
  } finally {
    await sql.end();
    rmSync(older, { recursive: true, force: true });
  }
});

test.skipIf(EMBEDDED)("a provisioned database with no migration history fails loudly", async () => {
  const sql = await freshDb();
  try {
    await ensureSharedSchema(sql);         // provision + bookkeeping
    await sql`DROP SCHEMA drizzle CASCADE`; // simulate a pre-bookkeeping legacy DB
    await expect(ensureSharedSchema(sql)).rejects.toThrow(/npm run db:rebuild/);
  } finally {
    await sql.end();
  }
});

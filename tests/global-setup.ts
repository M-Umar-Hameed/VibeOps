import "./isolate-home.js";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { PG_BASE, ensureTemplate } from "../src/runtime/slice.js";

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

// The databases of this run, and those that a killed run left behind.
async function dropRunDatabases(admin: ReturnType<typeof postgres>): Promise<void> {
  for (const { datname } of await admin`SELECT datname FROM pg_database WHERE datname ~ '^vibeops_test_[0-9]+'`) {
    const pid = Number(datname.split("_")[2]);
    if (pid === process.pid || !alive(pid)) await admin.unsafe(`DROP DATABASE IF EXISTS ${datname} WITH (FORCE)`);
  }
}

export default async function setup() {
  if (process.env.VIBEOPS_TEST_EMBEDDED === "1") {
    // Serial embedded lane: no Postgres. The import opens the throwaway folder with its lock and migrates it;
    // closed again before the workers open it. A folder that a running server holds ends the run here.
    const { closeDb, embeddedDbError, embeddedDbLockError } = await import("../src/db/client.js");
    if (embeddedDbError || embeddedDbLockError) throw embeddedDbError ?? embeddedDbLockError;
    await closeDb();
    return;
  }
  // Files that run at the same time must not see each other's rows: one empty database per run, and every worker
  // copies it for itself (worker-db.ts).
  const name = `vibeops_test_${process.pid}`;
  const admin = postgres(`${PG_BASE}/postgres`, { max: 1 });
  await dropRunDatabases(admin);
  await admin.unsafe(`CREATE DATABASE ${name}`);
  const sql = postgres(`${PG_BASE}/${name}`, { max: 1 });
  try {
    await sql`CREATE EXTENSION IF NOT EXISTS vector`;
    await migrate(drizzle(sql), { migrationsFolder: "drizzle" });
  } finally {
    await sql.end();
  }
  process.env.VIBEOPS_TEST_DB = `${PG_BASE}/${name}`;

  // Build the slice test-template database once for the whole suite. Individual
  // test files calling allocateSlice() will see it already exists and skip the
  // expensive migration. This avoids timeouts when many files run in parallel.
  await ensureTemplate(admin);
  return async () => {
    await dropRunDatabases(admin);
    await admin.end();
  };
}

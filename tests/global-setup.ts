import "./isolate-home.js";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { PG_BASE, ensureTemplate } from "../src/runtime/slice.js";

// The databases of a run carry the time of its start.
async function dropRuns(admin: ReturnType<typeof postgres>, which: (started: number) => boolean): Promise<void> {
  for (const { datname } of await admin`SELECT datname FROM pg_database WHERE datname ~ '^vibeops_test_[0-9]+'`) {
    if (which(Number(datname.split("_")[2]))) await admin.unsafe(`DROP DATABASE IF EXISTS ${datname} WITH (FORCE)`);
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
  const started = Date.now();
  const name = `vibeops_test_${started}`;
  const admin = postgres(`${PG_BASE}/postgres`, { max: 1 });
  // A run that was killed cannot clean up after itself: what it left goes a day later.
  await dropRuns(admin, (t) => started - t > 86_400_000);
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
    await dropRuns(admin, (t) => t === started);
    await admin.end();
  };
}

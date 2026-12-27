import postgres from "postgres";

// In the Postgres lane every test file begins with an empty, current database: the one of the run (global-setup.ts) is
// copied into the place of this worker, over what the file before left there. Import nothing of src/ here: it connects
// when it is imported.
const run = process.env.VIBEOPS_TEST_DB;
if (run) {
  const own = `${run}_${process.env.VITEST_POOL_ID}`;
  const name = (url: string) => url.slice(url.lastIndexOf("/") + 1);
  const admin = postgres(run.slice(0, -name(run).length) + "postgres", { max: 1 });
  try {
    await admin.unsafe(`DROP DATABASE IF EXISTS ${name(own)} WITH (FORCE)`);
    await admin.unsafe(`CREATE DATABASE ${name(own)} TEMPLATE ${name(run)}`);
  } finally {
    await admin.end();
  }
  // Without table statistics Postgres compiles nearly every larger query: a third of the time of the Forge tests.
  process.env.DATABASE_URL = `${own}?jit=off`;
}

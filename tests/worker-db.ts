import postgres from "postgres";

// Each worker of the Postgres lane has its own copy of the run's database (global-setup.ts). It runs its files one
// after the other, as the embedded lane does. Import nothing of src/ here: it connects when it is imported.
const run = process.env.VIBEOPS_TEST_DB;
if (run) {
  const own = `${run}_${process.env.VITEST_POOL_ID}`;
  const name = (url: string) => url.slice(url.lastIndexOf("/") + 1);
  const admin = postgres(run.slice(0, -name(run).length) + "postgres", { max: 1 });
  try {
    const [made] = await admin`SELECT 1 FROM pg_database WHERE datname = ${name(own)}`;
    if (!made) await admin.unsafe(`CREATE DATABASE ${name(own)} TEMPLATE ${name(run)}`);
  } finally {
    await admin.end();
  }
  process.env.DATABASE_URL = own;
}

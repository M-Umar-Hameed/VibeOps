import { expect, test } from "vitest";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { migrationsPending } from "../src/db/client.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const migrations = join(root, "drizzle");
const COUNT = "select count(*)::int as n from drizzle.__drizzle_migrations";

async function open(dir: string) {
  const { PGlite } = await import("@electric-sql/pglite");
  const { vector } = await import("@electric-sql/pglite/vector");
  const client = new PGlite(dir, { extensions: { vector } });
  await client.exec("CREATE EXTENSION IF NOT EXISTS vector");
  return client;
}
const count = async (dir: string) => {
  const client = await open(dir);
  const n = (await client.query<{ n: number }>(COUNT)).rows[0].n;
  await client.close();
  return n;
};

// A real start in a process of its own, as client.ts opens the database on import.
function start(home: string, more: Record<string, string> = {}, code = `const c = await import("./src/db/client.ts"); await c.snapshotKnownGood(); await c.closeDb(); process.exit(0);`) {
  const env: Record<string, string | undefined> = { ...process.env, VIBEOPS_HOME: home, ...more };
  delete env.DATABASE_URL;
  delete env.VITEST;
  return spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code], { cwd: root, env, encoding: "utf-8", timeout: 90_000 });
}
const copies = (home: string) => readdirSync(join(home, ".vibeops")).filter((f) => f.startsWith("data.good-"));

test("a pending upgrade is copied before it runs, once", { timeout: 180_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), "vibeops-upgrade-"));
  const dataDir = join(home, ".vibeops", "data");
  mkdirSync(join(home, ".vibeops"), { recursive: true });
  const old = join(home, "drizzle-old");
  cpSync(migrations, old, { recursive: true });
  const journal = JSON.parse(readFileSync(join(old, "meta", "_journal.json"), "utf-8"));
  journal.entries.pop();
  writeFileSync(join(old, "meta", "_journal.json"), JSON.stringify(journal));

  const client = await open(dataDir);
  expect(await migrationsPending(client, migrations)).toBe(false); // a new database
  const { drizzle } = await import("drizzle-orm/pglite");
  const { migrate } = await import("drizzle-orm/pglite/migrator");
  await migrate(drizzle(client), { migrationsFolder: old });
  expect(await migrationsPending(client, old)).toBe(false);
  expect(await migrationsPending(client, migrations)).toBe(true);
  await client.close();

  const res = start(home);
  expect(res.status, res.stderr).toBe(0);
  const made = copies(home);
  expect(made).toHaveLength(1);
  expect(await count(join(home, ".vibeops", made[0]))).toBe(journal.entries.length);

  // The next upgrade fails: the reason and the copy are named, the database stays as it was.
  const broken = join(home, "drizzle-broken");
  cpSync(migrations, broken, { recursive: true });
  const next = JSON.parse(readFileSync(join(migrations, "meta", "_journal.json"), "utf-8"));
  next.entries.push({ ...next.entries.at(-1), idx: next.entries.length, when: next.entries.at(-1).when + 1, tag: "9999_broken" });
  writeFileSync(join(broken, "meta", "_journal.json"), JSON.stringify(next));
  writeFileSync(join(broken, "9999_broken.sql"), "create table half (id int);\n--> statement-breakpoint\nselect nothing_like_this();");
  const failed = start(home, { VIBEOPS_MIGRATIONS_DIR: broken },
    `const c = await import("./src/db/client.ts"); console.log(JSON.stringify([c.embeddedDbError?.message, c.embeddedDbError?.backupPath])); process.exit(0);`);
  const [message, backup] = JSON.parse(failed.stdout.trim().split("\n").at(-1)!);
  expect(message).toMatch(/the upgrade failed: .*nothing_like_this/);
  expect(backup).toBe(join(home, ".vibeops", copies(home).sort().at(-1)!));
  expect(await count(dataDir)).toBe(journal.entries.length + 1);
  rmSync(home, { recursive: true, force: true });
});

test("the database works on another drive behind a link; a missing drive is named and gets no new database", { timeout: 180_000 }, () => {
  const home = mkdtempSync(join(tmpdir(), "vibeops-link-"));
  const drive = join(home, "drive"), link = join(home, ".vibeops", "data");
  mkdirSync(join(home, ".vibeops"));
  mkdirSync(join(drive, "data"), { recursive: true });
  symlinkSync(join(drive, "data"), link, "junction");
  const res = start(home);
  expect(res.status, res.stderr).toBe(0);
  expect(existsSync(join(drive, "data", "PG_VERSION"))).toBe(true);
  const copy = readdirSync(drive).find((f) => f.startsWith("data.good-"))!;
  expect(existsSync(join(drive, copy, "PG_VERSION"))).toBe(true);

  renameSync(drive, join(home, "away"));
  const gone = start(home, {}, `const c = await import("./src/db/client.ts"); console.log(c.embeddedDbError?.message); process.exit(0);`);
  expect(gone.stdout).toContain("which is not there");
  expect(existsSync(drive)).toBe(false);
  rmSync(home, { recursive: true, force: true });
});

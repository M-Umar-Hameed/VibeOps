import { expect, test } from "vitest";
import { readFileSync } from "node:fs";
import { sql } from "../src/db/client.js";
import * as schema from "../src/db/schema.js";
import { EMBEDDED } from "./helpers/embedded.js";

test.skipIf(EMBEDDED)("all core tables exist", async () => {
  const rows = await sql`
    select table_name from information_schema.tables
    where table_schema = 'public'`;
  const names = rows.map((r) => r.table_name);
  for (const t of ["projects", "actors", "tickets", "comments", "events"]) {
    expect(names).toContain(t);
  }
});

test.skipIf(EMBEDDED)("forge gap columns and tickets.source_key exist", async () => {
  const cols = async (table: string) =>
    (await sql`select column_name from information_schema.columns where table_schema = 'public' and table_name = ${table}`).map((r) => r.column_name);
  const runCols = await cols("forge_runs");
  for (const c of ["cause", "cause_detail", "work_base_sha", "base_branch", "stage_times", "resume_at", "limit_waits", "promote_on_pass", "allow_paths", "gate_only_paths", "gate_only_sha"]) {
    expect(runCols).toContain(c);
  }
  expect(await cols("tickets")).toContain("source_key");
  const idx = async (name: string) =>
    (await sql`select indexdef from pg_indexes where schemaname = 'public' and indexname = ${name}`)[0]?.indexdef as string | undefined;
  const srcIdx = await idx("tickets_source_key_uniq");
  expect(srcIdx).toMatch(/UNIQUE INDEX/);
  expect(srcIdx).toMatch(/\(project_id, source_key\)/);
});

test("schema does not export forgeQueue", () => {
  expect("forgeQueue" in schema).toBe(false);
});

test("migration 0030 drops the forge_queue table", () => {
  expect(readFileSync("drizzle/0030_drop_forge_queue.sql", "utf-8")).toMatch(/DROP TABLE IF EXISTS "forge_queue"/);
});

import { expect, test } from "vitest";
import { spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { readFileSync } from "node:fs";
import { sql } from "../src/db/client.js";
import { EMBEDDED } from "./helpers/embedded.js";

// A definitely-closed port: reserve an ephemeral one, then release it.
function closedPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const a = s.address();
      const p = a && typeof a === "object" ? a.port : 0;
      s.close(() => resolve(p));
    });
  });
}

test("runner fails fast with an actionable line when Postgres down and fallback disabled", async () => {
  const port = await closedPort();
  const env = { ...process.env };
  delete env.VIBEOPS_TEST_EMBEDDED;
  env.VIBEOPS_TEST_PROBE_PORT = String(port);
  const t0 = Date.now();
  const r = spawnSync("node", ["scripts/test-lane.mjs"], { env, encoding: "utf8" });
  const ms = Date.now() - t0;
  expect(r.status).not.toBe(0);
  expect(r.stderr).toMatch(/VIBEOPS_TEST_EMBEDDED=1/);
  expect(r.stderr).toMatch(/db:up/);
  expect(ms).toBeLessThan(5000);
});

test("the runner sends every temp dir the suite creates into one root it removes afterwards", () => {
  const lane = readFileSync(new URL("../scripts/test-lane.mjs", import.meta.url), "utf-8");
  expect(lane).toMatch(/TMPDIR: tmpRoot, TEMP: tmpRoot, TMP: tmpRoot/);
  expect(lane).toContain("rmSync(tmpRoot");
  expect(lane).not.toContain('mkdtempSync(join(tmpdir(), "vibeops-embedded-"))');
});

// Without the pinned project name a sandbox would start a rival stack that seizes host port 5433.
test("the shared test stack is pinned", () => {
  const compose = readFileSync("docker-compose.yml", "utf-8");
  expect(compose).toMatch(/^name: tickets$/m);
});

test.skipIf(EMBEDDED)("a test file begins with a database of its own, current and empty", async () => {
  expect(process.env.DATABASE_URL).toMatch(/\/vibeops_test_\d+_\d+\?/);
  const entries = JSON.parse(readFileSync("drizzle/meta/_journal.json", "utf-8")).entries.length;
  const [row] = await sql`SELECT current_database() AS name, (SELECT count(*)::int FROM drizzle.__drizzle_migrations) AS applied, (SELECT count(*)::int FROM actors) AS people`;
  expect(process.env.DATABASE_URL).toContain(row.name);
  expect(row.people).toBe(0);
  expect(row.applied).toBe(entries);
});

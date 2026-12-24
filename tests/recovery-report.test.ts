import { expect, test, vi } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

async function freshDb() {
  const { PGlite } = await import("@electric-sql/pglite");
  const { vector } = await import("@electric-sql/pglite/vector");
  const { drizzle } = await import("drizzle-orm/pglite");
  const { migrate } = await import("drizzle-orm/pglite/migrator");
  const client = new PGlite({ extensions: { vector } });
  await client.exec("CREATE EXTENSION IF NOT EXISTS vector");
  const d: any = drizzle(client as never, { schema: (await import("../src/db/schema.js")) });
  await migrate(d, { migrationsFolder: fileURLToPath(new URL("../drizzle", import.meta.url)) });
  return { d, client };
}

test("reportAndClearRecovery diffs live vs newest export, reports discard, clears marker", async () => {
  const home = mkdtempSync(join(tmpdir(), "vibeops-rec-"));
  process.env.VIBEOPS_HOME = home;
  try {
    const backups = join(home, ".vibeops", "backups");
    mkdirSync(backups, { recursive: true });
    // Export captured 3 tickets; live DB (post-reset) has 1 -> discard of 2.
    const dump = { projects: [], actors: [], tickets: [{}, {}, {}], notes: [], comments: [], events: [], settings: [] };
    writeFileSync(join(backups, "export-2026-08-12T00-00-00-000Z.json"), JSON.stringify(dump));

    const { d, client } = await freshDb();
    const { projects } = await import("../src/db/schema.js");
    const [p] = await d.insert(projects).values({ key: "inbox", name: "Inbox" }).returning();
    const { tickets } = await import("../src/db/schema.js");
    await d.insert(tickets).values({ projectId: p.id, title: "t1" });

    const { markRecoveryPending, reportAndClearRecovery, recoveryMarkerPath } = await import("../src/db/recovery.js");
    markRecoveryPending("test", "2026-08-12T00-00-00-000Z");
    const report = await reportAndClearRecovery(d);
    expect(report).toContain("tickets -2");
    expect(existsSync(recoveryMarkerPath())).toBe(false);

    // No marker -> no report on a normal boot.
    expect(await reportAndClearRecovery(d)).toBeNull();
    await client.close();
  } finally {
    delete process.env.VIBEOPS_HOME;
    rmSync(home, { recursive: true, force: true });
  }
});

test("failed open skips recovery-pending when disk is full and writes it when space is available", async () => {
  const saved = { home: process.env.VIBEOPS_HOME, url: process.env.DATABASE_URL, emb: process.env.VIBEOPS_TEST_EMBEDDED };
  const home = mkdtempSync(join(tmpdir(), "vibeops-rec-"));
  process.env.VIBEOPS_HOME = home;
  delete process.env.DATABASE_URL;
  process.env.VIBEOPS_TEST_EMBEDDED = "1";
  try {
    for (const full of [true, false]) {
      vi.resetModules();
      vi.doMock("../src/db/disk-full.js", () => ({ diskFull: () => full }));
      vi.doMock("../src/db/lifecycle.js", async () => {
        const actual = await vi.importActual<typeof import("../src/db/lifecycle.js")>("../src/db/lifecycle.js");
        return { ...actual, openEmbedded: async (dir: string) => { throw new actual.EmbeddedDbOpenError(dir, null, new Error("Aborted()")); } };
      });
      await import("../src/db/client.js");
      const { recoveryMarkerPath } = await import("../src/db/recovery.js");
      expect(existsSync(recoveryMarkerPath())).toBe(!full);
    }
  } finally {
    vi.doUnmock("../src/db/disk-full.js");
    vi.doUnmock("../src/db/lifecycle.js");
    vi.resetModules();
    for (const [k, v] of [["VIBEOPS_HOME", saved.home], ["DATABASE_URL", saved.url], ["VIBEOPS_TEST_EMBEDDED", saved.emb]] as const) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    rmSync(home, { recursive: true, force: true });
  }
});

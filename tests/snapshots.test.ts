import { expect, test } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, basename } from "node:path";
import { snapshotGood, latestGoodSnapshot } from "../src/db/snapshots.js";

test("snapshotGood copies, keeps last N, latestGoodSnapshot returns newest", async () => {
  const root = mkdtempSync(join(tmpdir(), "vibeops-snap-"));
  const dataDir = join(root, "data");
  mkdirSync(dataDir);
  writeFileSync(join(dataDir, "marker"), "x");

  const stamps = ["2026-01-01T00-00-00-000Z", "2026-01-02T00-00-00-000Z",
    "2026-01-03T00-00-00-000Z", "2026-01-04T00-00-00-000Z", "2026-01-05T00-00-00-000Z"];
  for (const ts of stamps) await snapshotGood(dataDir, ts, 3);

  const snaps = readdirSync(root).filter((f) => f.startsWith(`${basename(dataDir)}.good-`)).sort();
  expect(snaps.length).toBe(3);                              // kept last 3
  expect(snaps).toEqual([
    "data.good-2026-01-03T00-00-00-000Z",
    "data.good-2026-01-04T00-00-00-000Z",
    "data.good-2026-01-05T00-00-00-000Z",
  ]);
  expect(latestGoodSnapshot(dataDir)).toBe(join(root, "data.good-2026-01-05T00-00-00-000Z"));

  rmSync(root, { recursive: true, force: true });
});

test("latestGoodSnapshot returns null when none exist", () => {
  const root = mkdtempSync(join(tmpdir(), "vibeops-snap-none-"));
  expect(latestGoodSnapshot(join(root, "data"))).toBeNull();
  rmSync(root, { recursive: true, force: true });
});

// Master copies with the sync cpSync, which blocks the loop, so no timer fires.
test("the event loop keeps running while the snapshot is copied", async () => {
  const root = mkdtempSync(join(tmpdir(), "vibeops-snap-loop-"));
  const dataDir = join(root, "data");
  mkdirSync(dataDir);
  for (let i = 0; i < 300; i++) writeFileSync(join(dataDir, `f${i}`), Buffer.alloc(64 * 1024, i));

  let ticks = 0;
  const timer = setInterval(() => ticks++, 1);
  try {
    const path = await snapshotGood(dataDir, "2026-01-06T00-00-00-000Z", 3);
    expect(ticks).toBeGreaterThanOrEqual(3);
    expect(readdirSync(path).length).toBe(300);
  } finally {
    clearInterval(timer);
    rmSync(root, { recursive: true, force: true });
  }
});

test("an interrupted copy is never returned as the latest good snapshot", async () => {
  const root = mkdtempSync(join(tmpdir(), "vibeops-snap-interrupt-"));
  const dataDir = join(root, "data");
  mkdirSync(dataDir);
  writeFileSync(join(dataDir, "marker"), "x");
  const old = await snapshotGood(dataDir, "2026-01-01T00-00-00-000Z", 1);

  // A: copy writes a partial temp dir then fails. Nothing is renamed or pruned.
  const failingCp = async (_src: unknown, dst: unknown) => {
    mkdirSync(String(dst));
    writeFileSync(join(String(dst), "partial"), "x");
    throw new Error("disk went away");
  };
  await expect(snapshotGood(dataDir, "2026-01-02T00-00-00-000Z", 1, { cp: failingCp }))
    .rejects.toThrow("disk went away");
  expect(latestGoodSnapshot(dataDir)).toBe(old);
  expect(existsSync(old)).toBe(true);
  expect(existsSync(join(root, "data.goodtmp-2026-01-02T00-00-00-000Z"))).toBe(false);
  expect(existsSync(join(root, "data.good-2026-01-02T00-00-00-000Z"))).toBe(false);

  // B: a temp dir left by a crash is not a snapshot and is removed on the next copy.
  const planted = join(root, "data.goodtmp-2026-01-09T00-00-00-000Z");
  mkdirSync(planted);
  writeFileSync(join(planted, "partial"), "x");
  expect(latestGoodSnapshot(dataDir)).toBe(old);
  const fresh = await snapshotGood(dataDir, "2026-01-10T00-00-00-000Z", 1);
  expect(existsSync(planted)).toBe(false);
  expect(latestGoodSnapshot(dataDir)).toBe(fresh);

  rmSync(root, { recursive: true, force: true });
});

import { shouldSnapshot, SNAPSHOT_MAX_AGE_MS } from "../src/db/snapshots.js";
import { utimesSync } from "node:fs";

test("shouldSnapshot: unclean shutdown always takes", async () => {
  const root = mkdtempSync(join(tmpdir(), "vibeops-dec-unclean-"));
  const dataDir = join(root, "data");
  mkdirSync(dataDir);
  await snapshotGood(dataDir, "2026-01-01T00-00-00-000Z", 3); // fresh snapshot present
  const { take, reason } = shouldSnapshot(dataDir, false, Date.now());
  expect(take).toBe(true);
  expect(reason).toContain("unclean");
  rmSync(root, { recursive: true, force: true });
});

test("shouldSnapshot: clean + no snapshot takes", () => {
  const root = mkdtempSync(join(tmpdir(), "vibeops-dec-none-"));
  const dataDir = join(root, "data");
  mkdirSync(dataDir);
  expect(shouldSnapshot(dataDir, true, Date.now()).take).toBe(true);
  rmSync(root, { recursive: true, force: true });
});

test("shouldSnapshot: clean + fresh snapshot skips", async () => {
  const root = mkdtempSync(join(tmpdir(), "vibeops-dec-fresh-"));
  const dataDir = join(root, "data");
  mkdirSync(dataDir);
  await snapshotGood(dataDir, "2026-01-01T00-00-00-000Z", 3);
  expect(shouldSnapshot(dataDir, true, Date.now()).take).toBe(false);
  rmSync(root, { recursive: true, force: true });
});

// Mutation guard: a stale snapshot must refresh even on a clean shutdown. If the
// skip is made unconditional (age check ignored), take flips to false and this fails.
test("shouldSnapshot: clean + stale snapshot takes (age check)", async () => {
  const root = mkdtempSync(join(tmpdir(), "vibeops-dec-stale-"));
  const dataDir = join(root, "data");
  mkdirSync(dataDir);
  const snap = await snapshotGood(dataDir, "2026-01-01T00-00-00-000Z", 3);
  const old = new Date(Date.now() - SNAPSHOT_MAX_AGE_MS - 60_000);
  utimesSync(snap, old, old); // force mtime older than the max age
  const { take, reason } = shouldSnapshot(dataDir, true, Date.now());
  expect(take).toBe(true);
  expect(reason).toContain("stale");
  rmSync(root, { recursive: true, force: true });
});

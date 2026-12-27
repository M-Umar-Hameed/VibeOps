import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const fsFail = vi.hoisted(() => ({ writes: false }));
vi.mock("node:fs", async (orig) => {
  const real = await orig<typeof import("node:fs")>();
  return {
    ...real,
    writeFileSync: (...args: Parameters<typeof real.writeFileSync>) => {
      if (fsFail.writes) throw new Error("EACCES: permission denied");
      return real.writeFileSync(...args);
    },
  };
});

import { app } from "../src/api/app.js";
import { diskSpaceReader } from "../src/forge/sandbox.js";
import { marksFile } from "../src/browser/marks-run.js";
import { leftoversSize, sweepLeftovers, sweepMarks } from "../src/runtime/leftovers.js";
import { applyTempDir, checkTempDir, systemTempDir } from "../src/runtime/temp-dir.js";
import { newTestHome } from "../src/runtime/test-home.js";
import { createActor } from "../src/services/actors.js";
import { deleteSetting, getSetting } from "../src/services/settings.js";

const KEYS = ["TEMP", "TMP", "TMPDIR"] as const;
const GIB = 1024 ** 3;
const HOUR = 3_600_000;
const roomy = { freeBytes: 50 * GIB, totalBytes: 100 * GIB };

type Env = Record<string, string | undefined>;
const snapshot = (): Env => Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
function restore(env: Env): void {
  for (const k of KEYS) {
    if (env[k] === undefined) delete process.env[k];
    else process.env[k] = env[k];
  }
}
function expectTempAt(folder: string): void {
  for (const k of KEYS) expect(process.env[k], k).toBe(folder);
}

// A left-over folder of the exact name VibeOps makes, one byte of data, last written a day and a half ago.
function leftover(dir: string, name: string): string {
  const p = join(dir, name);
  mkdirSync(join(p, "data"), { recursive: true });
  writeFileSync(join(p, "data", "db"), "x");
  const t = new Date(Date.now() - 36 * HOUR);
  utimesSync(join(p, "data"), t, t);
  utimesSync(p, t, t);
  return p;
}

let base: string;
let original: Env;
let saved: Env;

beforeAll(() => {
  original = snapshot();
  base = mkdtempSync(join(tmpdir(), "temp-dir-test-"));
  for (const k of KEYS) process.env[k] = base;
  expect(systemTempDir()).toBe(base); // remembers base as the folder of the system
});
afterAll(() => {
  restore(original);
  rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});
beforeEach(() => {
  saved = snapshot();
  fsFail.writes = false;
  vi.spyOn(diskSpaceReader, "read").mockReturnValue(roomy);
});
afterEach(async () => {
  restore(saved);
  vi.restoreAllMocks();
  await deleteSetting("storage.tempDir");
});

describe("checkTempDir", () => {
  it("refuses a folder that is not a full path", () => {
    expect(checkTempDir("relative/folder")).toBe("the folder must be a full path");
    expect(checkTempDir("")).toBe("the folder must be a full path");
  });

  it.skipIf(process.platform !== "linux")("refuses a place where no folder can be made, and comes back", () => {
    expect(checkTempDir("/proc/vibeops-none/there")).toMatch(/^the folder cannot be made: ./);
  });

  it("refuses a folder that cannot be made, with the reason", () => {
    const file = join(base, "a-file");
    writeFileSync(file, "x");
    expect(checkTempDir(join(file, "sub"))).toMatch(/^the folder cannot be made: ./);
  });

  it("refuses a folder that cannot be written, with the reason", () => {
    fsFail.writes = true;
    expect(checkTempDir(join(base, "no-write"))).toMatch(/^the folder cannot be written: EACCES/);
  });

  it("refuses a drive with less than 2 GB free", () => {
    vi.spyOn(diskSpaceReader, "read").mockReturnValue({ freeBytes: GIB, totalBytes: 100 * GIB });
    expect(checkTempDir(join(base, "full-drive"))).toBe("less than 2 GB free on that drive");
  });

  it("refuses a drive whose free space cannot be read, and the start goes on with the folder of the system", () => {
    vi.spyOn(diskSpaceReader, "read").mockImplementation(() => { throw new Error("ENOSYS: function not implemented"); });
    expect(applyTempDir(join(base, "no-space-info"))).toBe("the free space of that drive cannot be read: ENOSYS: function not implemented");
    expectTempAt(base);
  });

  it("accepts a usable folder, making it when it is missing, and leaves no probe file behind", () => {
    const folder = join(base, "usable", "deeper");
    expect(checkTempDir(folder)).toBeNull();
    expect(existsSync(folder)).toBe(true);
    expect(readdirSync(folder)).toEqual([]);
    expect(readdirSync(join(base, "usable"))).toEqual(["deeper"]);
  });
});

describe("applyTempDir", () => {
  it("puts a usable folder into TEMP, TMP and TMPDIR, so os.tmpdir() and a new test home follow", async () => {
    const folder = join(base, "moved");
    expect(applyTempDir(folder)).toBeNull();
    expectTempAt(folder);
    expect(tmpdir()).toBe(folder);
    expect(dirname(newTestHome())).toBe(folder);
  });

  it("a refused folder puts the folder of the system back and returns the reason", () => {
    applyTempDir(join(base, "before"));
    expect(applyTempDir("relative/folder")).toBe("the folder must be a full path");
    expectTempAt(base);
  });

  it("empty puts the folder of the system back", () => {
    applyTempDir(join(base, "moved-again"));
    expect(applyTempDir(null)).toBeNull();
    expectTempAt(base);
    expect(systemTempDir()).toBe(base);
  });
});

describe("PATCH /settings/storage.tempDir", () => {
  it("saves a usable folder and applies it at once, refuses one with its text, and removes it on empty", async () => {
    const { apiKey } = await createActor({ name: `temp-dir-admin-${Date.now()}`, kind: "human", role: "admin" });
    const patch = (value: string) =>
      app.request("/settings/storage.tempDir", {
        method: "PATCH",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ value }),
      });
    const folder = join(base, "route");

    const saved1 = await patch(folder);
    expect(saved1.status).toBe(200);
    expect(await getSetting("storage.tempDir")).toBe(folder);
    expectTempAt(folder);

    const relative = await patch("relative/folder");
    expect(relative.status).toBe(400);
    expect(await relative.json()).toEqual({ error: "the folder must be a full path" });
    expect(await getSetting("storage.tempDir")).toBe(folder);
    expectTempAt(folder);

    vi.spyOn(diskSpaceReader, "read").mockReturnValue({ freeBytes: GIB, totalBytes: 100 * GIB });
    const full = await patch(join(base, "route-full"));
    expect(full.status).toBe(400);
    expect(await full.json()).toEqual({ error: "less than 2 GB free on that drive" });

    const removed = await patch("");
    expect(removed.status).toBe(200);
    expect(await getSetting("storage.tempDir")).toBeNull();
    expectTempAt(base);
  });
});

describe("left-over folders", () => {
  it("a picture in the folder of the system is still served after a move, and swept there too", async () => {
    const chat = "11111111-2222-4333-8444-555555555555", name = "marks-11111111-2222-4333-8444-666666666666.png";
    const file = join(base, "vibeops-marks", chat, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "png");
    const moved = join(base, "marks-moved");
    expect(applyTempDir(moved)).toBeNull();
    expect(marksFile(chat, name)).toBe(file);
    utimesSync(file, new Date(0), new Date(0));
    expect(await sweepMarks()).toBe(1);
    expect(marksFile(chat, name)).toBeNull();
  });


  it("the sweep finds an old one in the current folder and in the folder of the system", async () => {
    const moved = join(base, "sweep-moved");
    mkdirSync(moved);
    expect(applyTempDir(moved)).toBeNull();
    const inMoved = leftover(moved, "vibeops-check-home-aB3dE9");
    const inSystem = leftover(base, "vibeops-check-home-cD4eF0");
    expect(await leftoversSize()).toBe(2);

    const r = await sweepLeftovers({ pauseMs: 0 });

    expect(r.removed).toBe(2);
    expect(existsSync(inMoved)).toBe(false);
    expect(existsSync(inSystem)).toBe(false);
  });
});

// Last, because it loads the modules a second time; what runs after it would meet two databases.
describe("a server that got no TMPDIR", () => {
  it("when one of the three was not set before, empty takes it away again", async () => {
    delete process.env.TMPDIR;
    vi.resetModules();
    const sandbox = await import("../src/forge/sandbox.js");
    vi.spyOn(sandbox.diskSpaceReader, "read").mockReturnValue(roomy);
    const fresh = await import("../src/runtime/temp-dir.js");
    expect(fresh.applyTempDir(join(base, "fresh"))).toBeNull();
    expect(process.env.TMPDIR).toBe(join(base, "fresh"));
    expect(fresh.applyTempDir(null)).toBeNull();
    expect(process.env.TMPDIR).toBeUndefined();
    expect(process.env.TEMP).toBe(base);
  });
});

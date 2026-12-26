import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

const rmCalls = vi.hoisted(() => ({ fail: false, count: 0 }));
vi.mock("node:fs/promises", async (orig) => {
  const real = await orig<typeof import("node:fs/promises")>();
  return {
    ...real,
    rm: (p: string, o?: Parameters<typeof real.rm>[1]) => {
      rmCalls.count++;
      return rmCalls.fail ? Promise.reject(new Error("EBUSY: file held")) : real.rm(p, o);
    },
  };
});

import { sweepLeftovers, sweepMarks } from "../src/runtime/leftovers.js";
import { inUseTestHome, newTestHome, homeTemp } from "../src/runtime/test-home.js";
import { dropTestHome } from "../src/relay/invoke.js";
import { commandRisk } from "../src/relay/risk.js";
import { buildFileTools, resolveRunShell } from "../src/chat/file-tools.js";
import { turnEnv } from "../src/chat/agent.js";

const HOUR = 3_600_000;
let root: string;

// Writes the content first and sets the times last: writing into a folder moves its own time.
function home(name: string, ageHours: number, files: Record<string, string> = { "data/db": "x" }): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), body);
  }
  age(dir, ageHours);
  return dir;
}

function age(dir: string, hours: number): void {
  const t = new Date(Date.now() - hours * HOUR);
  for (const p of [join(dir, "data", "postmaster.pid"), join(dir, "data", "db"), join(dir, "data"), join(dir, ".vibeops"), dir]) {
    if (existsSync(p)) utimesSync(p, t, t);
  }
}

const sweep = (extra: Parameters<typeof sweepLeftovers>[0] = {}) => sweepLeftovers({ dir: root, pauseMs: 0, ...extra });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "leftovers-test-"));
  rmCalls.fail = false;
  rmCalls.count = 0;
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

describe("leftover test homes", () => {
  it("sweep removes only exact VibeOps home names older than a day", async () => {
    const goes = [`vibeops-worker-home-${randomUUID()}`, "vibeops-check-home-aB3dE9", "vibeops-test-home-0a1b2c"];
    const stays = [
      "vibeops-worker-home",
      "vibeops-worker-home-",
      `vibeops-worker-home-${randomUUID()}-old`,
      `old-vibeops-worker-home-${randomUUID()}`,
      `vibeops-worker-home-${randomUUID().toUpperCase()}`,
      "vibeops-worker-home-1234",
      "vibeops-check-home-abcde",
      "vibeops-check-home-abcdefg",
      "vibeops-check-home-ab_def",
      "vibeops-test-home",
      "vibeops-relay-0a1b2c",
      "vibeops-vault-0a1b2c",
      "something-else",
    ];
    for (const n of [...goes, ...stays]) home(n, 48);
    const plainFile = join(root, `vibeops-worker-home-${randomUUID()}`);
    writeFileSync(plainFile, "a file, not a folder");
    utimesSync(plainFile, new Date(0), new Date(0));

    const r = await sweep();

    expect(r.removed).toBe(3);
    for (const n of goes) expect(existsSync(join(root, n)), n).toBe(false);
    for (const n of stays) expect(existsSync(join(root, n)), n).toBe(true);
    expect(existsSync(plainFile)).toBe(true);
  });

  it("keeps a folder younger than a day and counts the newest of its own times", async () => {
    const young = home(`vibeops-worker-home-${randomUUID()}`, 23);
    const old = home(`vibeops-worker-home-${randomUUID()}`, 25);
    const freshPid = home("vibeops-check-home-pid001", 48, { "data/postmaster.pid": "0\n", ".vibeops/x": "y" });
    utimesSync(join(freshPid, "data", "postmaster.pid"), new Date(), new Date());
    const freshInner = home("vibeops-check-home-inn001", 48, { ".vibeops/x": "y" });
    utimesSync(join(freshInner, ".vibeops"), new Date(), new Date());

    const r = await sweep();

    expect(r.removed).toBe(1);
    expect(existsSync(young)).toBe(true);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(freshPid)).toBe(true);
    expect(existsSync(freshInner)).toBe(true);
  });

  it("keeps a folder whose postmaster.pid names a living process and removes one whose process ended", async () => {
    const dead = spawnSync(process.execPath, ["-e", ""]).pid!;
    const living = home("vibeops-test-home-live01", 48, { "data/postmaster.pid": `${process.pid}\n/data\n` });
    const gone = home("vibeops-test-home-dead01", 48, { "data/postmaster.pid": `${dead}\n/data\n` });
    const junk = home("vibeops-test-home-junk01", 48, { "data/postmaster.pid": "not a pid" });

    await sweep();

    expect(existsSync(living)).toBe(true);
    expect(existsSync(gone)).toBe(false);
    expect(existsSync(junk)).toBe(false);
  });

  it("keeps a folder a running stage or program still uses", async () => {
    const used = home(`vibeops-worker-home-${randomUUID()}`, 48);
    const unused = home(`vibeops-worker-home-${randomUUID()}`, 48);

    await sweep({ inUse: (p) => p === used });
    expect(existsSync(used)).toBe(true);
    expect(existsSync(unused)).toBe(false);

    const live = newTestHome();
    expect(inUseTestHome(live)).toBe(true);
    dropTestHome(live);
    expect(inUseTestHome(live)).toBe(false);
  });

  it("unlinks a link inside and never touches what it points to", async () => {
    const outside = mkdtempSync(join(tmpdir(), "leftovers-outside-"));
    writeFileSync(join(outside, "precious.txt"), "keep");
    const dir = home(`vibeops-worker-home-${randomUUID()}`, 48);
    symlinkSync(outside, join(dir, "data", "link"), "junction");
    age(dir, 48);
    try {
      const r = await sweep();
      expect(r.removed).toBe(1);
      expect(existsSync(dir)).toBe(false);
      expect(existsSync(join(outside, "precious.txt"))).toBe(true);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("removes at most 200 folders in one go", async () => {
    for (let i = 0; i < 205; i++) home(`vibeops-test-home-${String(i).padStart(6, "0")}`, 48, { "d": "x" });

    const first = await sweep();
    expect(first.removed).toBe(200);
    expect(readdirSync(root)).toHaveLength(5);

    const second = await sweep();
    expect(second.removed).toBe(5);
  });

  it("says one line with the number of folders and the megabytes", async () => {
    home("vibeops-check-home-aaa111", 48, { "data/big": "x".repeat(1024 * 1024) });
    home("vibeops-check-home-bbb222", 48, { "data/big": "x".repeat(1024 * 1024) });

    const r = await sweep();

    expect(r).toEqual({ removed: 2, bytes: 2 * 1024 * 1024 });
    expect(console.log).toHaveBeenCalledTimes(1);
    expect(console.log).toHaveBeenCalledWith("leftovers: removed 2 folders, 2.0 MB");
  });
});

describe("dropTestHome", () => {
  it("tries again after 1, 5, 30 and 120 seconds without holding up the process, then logs one line", async () => {
    vi.useFakeTimers();
    const unref: ReturnType<typeof vi.fn>[] = [];
    const real = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number) => {
      const t = real(fn, ms);
      const u = vi.fn(() => t);
      (t as unknown as { unref: unknown }).unref = u;
      unref.push(u);
      return t;
    }) as unknown as typeof setTimeout);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    rmCalls.fail = true; // a program of the ended tree still holds a file

    dropTestHome(join(root, "held"));
    await vi.advanceTimersByTimeAsync(0);
    expect(rmCalls.count).toBe(1);
    await vi.advanceTimersByTimeAsync(999);
    expect(rmCalls.count).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(rmCalls.count).toBe(2);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(rmCalls.count).toBe(3);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(rmCalls.count).toBe(4);
    expect(warn).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(rmCalls.count).toBe(5);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain("test home not removed");
    await vi.advanceTimersByTimeAsync(600_000);
    expect(rmCalls.count).toBe(5);
    expect(unref).toHaveLength(4);
    for (const u of unref) expect(u).toHaveBeenCalled();
  });

  it("stops trying once the folder could be removed", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const dir = join(root, "held-then-free");
    mkdirSync(dir);
    rmCalls.fail = true;
    dropTestHome(dir);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(rmCalls.count).toBe(2);
    rmCalls.fail = false;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(rmCalls.count).toBe(3);
    await vi.waitFor(() => expect(existsSync(dir)).toBe(false));
    await vi.advanceTimersByTimeAsync(600_000);
    expect(rmCalls.count).toBe(3);
  });
});

describe("one home for one turn", () => {
  it("hands one home to the three commands of a turn, makes no empty folder and leaves none after it", async () => {
    for (const k of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(k, root);
    const copy = mkdtempSync(join(root, "copy-"));
    const folders = () => readdirSync(root).filter((n) => n.startsWith("vibeops-worker-home-"));
    const turnHome = newTestHome();
    expect(folders()).toEqual([]); // a name only

    const run = buildFileTools({ allow: async () => ({ kind: "allow" }), copyDir: copy, home: turnHome }).find((t) => t.name === "run")!;
    const write = `node -e "const f=require('fs');const h=process.env.VIBEOPS_HOME;f.mkdirSync(h,{recursive:true});f.writeFileSync(h+'/'+process.pid,'x');console.log('home='+h)"`;
    const seen = new Set<string>();
    for (let i = 0; i < 3; i++) {
      const out = String(await run.run({ command: write }));
      seen.add(/home=(\S+)/.exec(out)?.[1] ?? out);
    }
    expect([...seen]).toEqual([turnHome]);
    expect(folders()).toHaveLength(1);

    dropTestHome(turnHome);
    await vi.waitFor(() => expect(folders()).toEqual([]));
  });

  it("names the same home for every env of the turn when it is handed one, a new one otherwise", () => {
    for (const k of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(k, root);
    const h = newTestHome();
    expect(turnEnv("/w", false, h).VIBEOPS_HOME).toBe(h);
    expect(turnEnv("/w", false, h).VIBEOPS_HOME).toBe(h);
    expect(turnEnv("/w", false).VIBEOPS_HOME).not.toBe(turnEnv("/w", false).VIBEOPS_HOME);
    expect(readdirSync(root)).toEqual([]);
  });

  it("a command writes to $TMPDIR and os.tmpdir(), deletes a folder there, and nothing is left after the turn", async () => {
    for (const k of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(k, root);
    const copy = mkdtempSync(join(root, "copy-tmp-"));
    const turnHome = newTestHome();
    const expectedTmp = homeTemp(turnHome);
    const allow = async (tool: string, input: unknown) => {
      const cmd = String((input as { command?: string }).command ?? "");
      const dialect = tool.trim().toLowerCase() === "powershell" ? "powershell" : "posix";
      const hit = commandRisk(cmd, copy, [], dialect, [expectedTmp]);
      return hit ? { kind: "refuse" as const, text: hit.reason } : { kind: "allow" as const };
    };
    const run = buildFileTools({ allow, copyDir: copy, home: turnHome }).find((t) => t.name === "run")!;
    const script = `node -e "const fs=require('fs'),os=require('os'),p=require('path');const d=p.join(os.tmpdir(),'sub');fs.mkdirSync(d,{recursive:true});fs.writeFileSync(p.join(d,'a'),'x');console.log(JSON.stringify({tmp:os.tmpdir(),tmpdir:process.env.TMPDIR,temp:process.env.TEMP,t:process.env.TMP}))"`;
    const out = String(await run.run({ command: script }));
    const jsonLine = out.split(/\r?\n/).find((l) => l.trim().startsWith("{")) ?? "";
    const parsed = JSON.parse(jsonLine) as { tmp: string; tmpdir: string; temp: string; t: string };
    expect(parsed.tmp).toBe(expectedTmp);
    expect(parsed.tmpdir).toBe(expectedTmp);
    expect(parsed.temp).toBe(expectedTmp);
    expect(parsed.t).toBe(expectedTmp);

    const delCmd = resolveRunShell().gateTool === "powershell"
      ? `Remove-Item -Recurse -Force "$env:TMPDIR\\sub"`
      : `rm -rf "$TMPDIR/sub"`;
    const delOut = String(await run.run({ command: delCmd }));
    expect(delOut).not.toContain("outside the workspace");
    expect(existsSync(join(expectedTmp, "sub"))).toBe(false);

    dropTestHome(turnHome);
    await vi.waitFor(() => expect(existsSync(turnHome)).toBe(false));
  });

  it("deleting in the real TEMP folder stays refused", async () => {
    for (const k of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(k, root);
    const copy = mkdtempSync(join(root, "copy-realtmp-"));
    const realSub = join(root, "keep-me");
    mkdirSync(realSub, { recursive: true });
    const turnHome = newTestHome();
    const own = [homeTemp(turnHome)];
    const hit = process.platform === "win32"
      ? commandRisk(`Remove-Item -Recurse -Force "${realSub}"`, copy, [], "powershell", own)
      : commandRisk(`rm -rf "${realSub}"`, copy, [], "posix", own);
    expect(hit).not.toBeNull();
    expect(existsSync(realSub)).toBe(true);
    dropTestHome(turnHome);
  });
});

describe("pictures of browser_marks", () => {
  it("go after a week, by their exact name only", async () => {
    const dir = mkdtempSync(join(tmpdir(), "marks-sweep-"));
    const put = (rel: string, days: number) => {
      mkdirSync(join(dir, rel, ".."), { recursive: true });
      writeFileSync(join(dir, rel), "x");
      const at = new Date(Date.now() - days * 24 * HOUR);
      utimesSync(join(dir, rel), at, at);
    };
    const chat = randomUUID(), old = `marks-${randomUUID()}.png`, young = `marks-${randomUUID()}.png`;
    put(join(chat, old), 8);
    put(join(chat, young), 6);
    put(join(chat, "holiday.png"), 90);
    expect(await sweepMarks(dir)).toBe(1);
    expect(readdirSync(join(dir, chat)).sort()).toEqual(["holiday.png", young].sort());
    expect(await sweepMarks(join(dir, "none"))).toBe(0);
    rmSync(dir, { recursive: true, force: true });
  });
});

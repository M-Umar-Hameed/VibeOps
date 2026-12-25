import { expect, test, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { resolveEmbeddedDataDir } from "../src/runtime/home.js";

test("embedded data dir resolves under VIBEOPS_HOME (throwaway), never real home", () => {
  const prev = process.env.VIBEOPS_HOME;
  const home = mkdtempSync(join(tmpdir(), "vibeops-home-"));
  process.env.VIBEOPS_HOME = home;
  try {
    expect(resolveEmbeddedDataDir()).toBe(join(home, ".vibeops", "data"));
  } finally {
    if (prev === undefined) delete process.env.VIBEOPS_HOME; else process.env.VIBEOPS_HOME = prev;
    rmSync(home, { recursive: true, force: true });
  }
});

test("a link at the place of the database folder leads to the real folder", () => {
  const prev = process.env.VIBEOPS_HOME;
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), "vibeops-home-")));
  process.env.VIBEOPS_HOME = home;
  try {
    mkdirSync(join(home, ".vibeops"));
    mkdirSync(join(home, "other-drive"));
    symlinkSync(join(home, "other-drive"), join(home, ".vibeops", "data"), "junction");
    expect(resolveEmbeddedDataDir()).toBe(join(home, "other-drive"));
  } finally {
    if (prev === undefined) delete process.env.VIBEOPS_HOME; else process.env.VIBEOPS_HOME = prev;
    rmSync(join(home, ".vibeops", "data"), { force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("embedded test mode without VIBEOPS_HOME fails loudly instead of using real home", () => {
  const prev = process.env.VIBEOPS_HOME;
  delete process.env.VIBEOPS_HOME;
  try {
    expect(() => resolveEmbeddedDataDir()).toThrow(/VIBEOPS_HOME/);
  } finally {
    if (prev !== undefined) process.env.VIBEOPS_HOME = prev;
  }
});

test("a VIBEOPS_HOME that is not a throwaway folder is replaced before a test can use it", async () => {
  const prev = process.env.VIBEOPS_HOME;
  const real = join(userInfo().homedir, "VibeOps");
  process.env.VIBEOPS_HOME = real;
  vi.resetModules();
  try {
    await import("./isolate-home.js");
    expect(process.env.VIBEOPS_HOME).toBe(process.env.HOME);
    expect(process.env.VIBEOPS_HOME).not.toBe(real);
  } finally {
    process.env.VIBEOPS_HOME = prev;
  }
});

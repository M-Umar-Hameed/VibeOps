import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { forgeIdentity, ensureSandbox, forgeCommit, sandboxPath } from "../src/forge/sandbox.js";
import { setOverride, clearOverride } from "../src/services/settings.js";
import { withSetting } from "./helpers/settings.js";

const TID = "11111111-2222-3333-4444-555555555555";
const NOREPLY = "367770548+vibeops-official@users.noreply.github.com";
const DEFAULT = ["-c", "user.name=VibeOps", "-c", `user.email=${NOREPLY}`];

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf-8" });
}

let workdir: string;
let sandboxRoot: string;

beforeEach(() => {
  workdir = mkdtempSync(join(tmpdir(), "forge-base-"));
  sandboxRoot = mkdtempSync(join(tmpdir(), "forge-sbx-"));
  process.env.VIBEOPS_SANDBOX_ROOT = sandboxRoot;
  git(workdir, "init", "-b", "main");
  git(workdir, "config", "user.email", "t@t");
  git(workdir, "config", "user.name", "t");
  git(workdir, "config", "core.autocrlf", "false");
  writeFileSync(join(workdir, "a.txt"), "hello\n");
  writeFileSync(join(workdir, ".gitignore"), "node_modules/\n");
  mkdirSync(join(workdir, "node_modules"));
  writeFileSync(join(workdir, "node_modules", "marker.txt"), "base-marker\n");
  git(workdir, "add", "-A");
  git(workdir, "commit", "-m", "base");
  // Unset the setting for every test without touching the shared database.
  setOverride("forge.commitIdentity", null);
});

afterEach(() => {
  clearOverride("forge.commitIdentity");
  delete process.env.VIBEOPS_SANDBOX_ROOT;
  rmSync(workdir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  rmSync(sandboxRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

describe("forge commit identity", () => {
  it("forgeIdentity defaults to the vibeops-official noreply address", async () => {
    expect(await forgeIdentity()).toEqual(DEFAULT);
  });

  it("forgeIdentity uses a valid forge.commitIdentity setting", async () => {
    const args = await withSetting("forge.commitIdentity", "Acme Bot <bot@acme.dev>", () => forgeIdentity());
    expect(args).toEqual(["-c", "user.name=Acme Bot", "-c", "user.email=bot@acme.dev"]);
  });

  it("forgeIdentity falls back on a malformed setting", async () => {
    for (const bad of ["no email here", "A <b>", ""]) {
      expect(await withSetting("forge.commitIdentity", bad, () => forgeIdentity())).toEqual(DEFAULT);
    }
  });

  it("forge commits carry the configured author", async () => {
    await ensureSandbox(workdir, TID);
    writeFileSync(join(sandboxPath(TID), "b.txt"), "new file\n");
    expect(await forgeCommit(TID, "t")).toBe(true);
    expect(git(sandboxPath(TID), "log", "-1", "--format=%ae").trim()).toBe(NOREPLY);
    expect(git(sandboxPath(TID), "log", "-1", "--format=%an").trim()).toBe("VibeOps");
  });
});

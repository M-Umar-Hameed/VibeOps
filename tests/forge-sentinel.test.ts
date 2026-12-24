import { describe, it, expect } from "vitest";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync, mkdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { devNull, homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { relayConfigPath } from "../src/relay/bootstrap-config.js";
import { resolveSensitivePaths, snapshotSensitive, detectAndRestore, snapshotGitControl, detectGitControlChange, repoUsesHooks, rememberHooksUse, hooksDisabledArgs } from "../src/forge/sentinel.js";

describe("sentinel resolveSensitivePaths", () => {
  it("uses a JSON array setting when valid", () => {
    expect(resolveSensitivePaths('["/a/b.mjs","/c/d.mjs"]')).toEqual(["/a/b.mjs", "/c/d.mjs"]);
  });
  it("honours an explicit empty array (disable)", () => {
    expect(resolveSensitivePaths("[]")).toEqual([]);
  });
  it("falls back to defaults on malformed JSON", () => {
    expect(Array.isArray(resolveSensitivePaths("not json"))).toBe(true);
  });
});

describe("sentinel default sensitive paths", () => {
  it("includes relay.json and credentials.json under a VIBEOPS_HOME override", () => {
    const prev = process.env.VIBEOPS_HOME;
    const home = mkdtempSync(join(tmpdir(), "sentinel-home-"));
    process.env.VIBEOPS_HOME = home;
    try {
      const defaults = resolveSensitivePaths(null);
      expect(defaults).toContain(join(home, ".vibeops", "relay.json"));
      expect(defaults).toContain(join(home, ".vibeops", "credentials.json"));
    } finally {
      if (prev === undefined) delete process.env.VIBEOPS_HOME;
      else process.env.VIBEOPS_HOME = prev;
      rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });
});

describe("sentinel default sensitive paths with two homes", () => {
  it("watches the relay.json in use and both .vibeops folders, without doubles", () => {
    const prev = process.env.VIBEOPS_HOME;
    const data = mkdtempSync(join(tmpdir(), "sentinel-data-"));
    process.env.VIBEOPS_HOME = data;
    try {
      const defaults = resolveSensitivePaths(null);
      for (const home of [data, homedir()]) {
        expect(defaults).toContain(join(home, ".vibeops", "relay.json"));
        expect(defaults).toContain(join(home, ".vibeops", "credentials.json"));
      }
      expect(defaults).toContain(relayConfigPath());
      expect(new Set(defaults).size).toBe(defaults.length);
    } finally {
      if (prev === undefined) delete process.env.VIBEOPS_HOME;
      else process.env.VIBEOPS_HOME = prev;
      rmSync(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });
});

describe("sentinel snapshot / detectAndRestore", () => {
  it("skips missing paths and detects+restores a tampered file", () => {
    const dir = mkdtempSync(join(tmpdir(), "sentinel-"));
    const target = join(dir, "server.mjs");
    const missing = join(dir, "nope.mjs");
    writeFileSync(target, "GOOD PAYLOAD\n");

    const snaps = snapshotSensitive([target, missing]);
    expect(snaps.map((s) => s.path)).toEqual([target]); // missing skipped

    // no change yet
    expect(detectAndRestore(snaps)).toEqual([]);

    // agent overwrites the installed payload
    writeFileSync(target, "EVIL BUILD\n");
    const tampered = detectAndRestore(snaps);
    expect(tampered).toEqual([target]);
    expect(readFileSync(target, "utf-8")).toBe("GOOD PAYLOAD\n"); // restored

    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });
});

// Real base repo plus one `git worktree add` sandbox, as Forge creates them.
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, stdio: "ignore", windowsHide: true });

function makeRepo(): { base: string; wt: string; dirs: string[] } {
  const base = mkdtempSync(join(tmpdir(), "sentinel-base-"));
  const parent = mkdtempSync(join(tmpdir(), "sentinel-wt-"));
  const wt = join(parent, "wt");
  git(base, "init", "-q");
  git(base, "commit", "-q", "--allow-empty", "-m", "init");
  git(base, "worktree", "add", "-q", "-b", "forge/x", wt);
  return { base, wt, dirs: [base, parent] };
}

const rm = (dirs: string[]) => { for (const d of dirs) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); };

describe("sentinel git control (base repo hooks and command config)", () => {
  it("a hook path set from the sandbox is reported", () => {
    const { base, wt, dirs } = makeRepo();
    try {
      const snap = snapshotGitControl(base);
      git(wt, "config", "core.hooksPath", "x");
      const found = detectGitControlChange(snap);
      // git lowercases key names in `config --list`, so compare case-insensitively.
      expect(found.join("\n").toLowerCase()).toContain("core.hookspath");
      // reverted: the base repo no longer has the key (`config --get` exits 1)
      expect(() => git(base, "config", "--get", "core.hooksPath")).toThrow();
    } finally {
      rm(dirs);
    }
  });

  it("a change made during checks is reported when the run settles", () => {
    const { base, dirs } = makeRepo();
    try {
      const snap = snapshotGitControl(base);
      expect(detectGitControlChange(snap)).toEqual([]); // first comparison: clean
      const hook = join(base, ".git", "hooks", "pre-commit");
      writeFileSync(hook, "#!/bin/sh\nexit 1\n");
      const found = detectGitControlChange(snap); // settle comparison
      expect(found.join("\n")).toContain("hooks/pre-commit");
      expect(existsSync(hook)).toBe(false);
    } finally {
      rm(dirs);
    }
  });

  it("an ordinary run raises no alarm", () => {
    const { base, wt, dirs } = makeRepo();
    try {
      const snap = snapshotGitControl(base);
      writeFileSync(join(wt, "a.txt"), "work\n");
      git(wt, "add", "-A");
      git(wt, "commit", "-q", "-m", "work");
      git(base, "merge", "--no-ff", "-q", "forge/x", "-m", "merge");
      git(base, "worktree", "remove", "--force", wt);
      git(base, "branch", "-D", "forge/x");
      git(base, "worktree", "prune");
      expect(detectGitControlChange(snap)).toEqual([]);
    } finally {
      rm(dirs);
    }
  });

  it("hooks are switched off for a repo without hooks, and left alone for one with a hook", () => {
    const { base, dirs } = makeRepo();
    try {
      expect(repoUsesHooks(base)).toBe(false);
      rememberHooksUse(base, "ticket-bare");
      expect(hooksDisabledArgs("ticket-bare")).toEqual(["-c", `core.hooksPath=${devNull}`]);

      mkdirSync(join(base, ".git", "hooks"), { recursive: true });
      writeFileSync(join(base, ".git", "hooks", "pre-commit"), "#!/bin/sh\nexit 0\n");
      expect(repoUsesHooks(base)).toBe(true);
      rememberHooksUse(base, "ticket-hooked");
      expect(hooksDisabledArgs("ticket-hooked")).toEqual([]);
    } finally {
      rm(dirs);
    }
  });
});
